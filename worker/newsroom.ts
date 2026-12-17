import { canonicalOrigin, readBoundedJson } from './http-boundary';
import {
  AI_DAILY_PUBLICATIONS,
  aiContentProblems,
  aiFirstPublish,
  publicFieldTexts,
  aiPublicationFields,
  describeContentProblems,
  readAiDraftState,
  type AiActorGuard,
} from './ai-publishing';
import { hasVisibleCharacter } from '../src/project-input';
import { NEWSROOM_ACCOUNT_ID } from './auth/newsroom-scope';
import { NewsroomSessionStore } from './auth/newsroom-session';
import { OwnTurnStore, waitForRequest } from './own-ai-turns';
import { isChatId, ownTurnFields } from '../src/shared/writing-chat';
export { NEWSROOM_ACCOUNT_ID };

/**
 * Hub の AI 記者（オーナー決定 2026-12-09、DECISIONS）。運営の AI が人の操作なしで記事を書いて公開するための口。
 *
 * - 書き手は migration 0063 が作った1アカウント（hub-ai-newsroom、公開名「Hub の AI 記者」）だけ。学校 Google の
 *   ログインもセッションも使わない。どの文も account id をこの定数で縛るので、他人の下書き・記事には届かない。
 * - 鍵は運営の端末のキーチェーンにあり、Worker には SHA-256 だけを secret（NEWSROOM_KEY_SHA256）で置く。
 *   secret が無ければ口ごと閉じる（404）。
 * - できること：自分の下書きの一覧・読む・作る・直す・消す（未公開だけ）、初めての公開、公開中の記事を直す。
 *   公開停止・削除・通報・いいね・プロフィールの変更はできない。公開したものを消すのは運営の通報・停止の仕組みで行う。
 * - 公開は worker/ai-publishing.ts の共通の文：秘密らしき形などの検査、「AI が生成」の印、1日 {@link AI_DAILY_PUBLICATIONS} 本。
 * - 本文・タイトルはログに出さない。返すのは決めた形の JSON だけ。
 */
export const NEWSROOM_PROFILE_ID = 'hub-ai';
/** 未公開の下書きを溜めすぎない上限（作り捨てで D1 を埋めない）。 */
export const NEWSROOM_OPEN_DRAFTS = 30;
const PREFIX = '/api/newsroom/articles';
const SESSION_PATH = '/api/newsroom/session';
const BODY_LIMIT = 300 * 1024;
const MAX_CHUNKS = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export interface NewsroomBindings {
  NEWSROOM_KEY_SHA256?: string;
}
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Type': 'application/json; charset=utf-8',
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers });
const error = (status: number, code: string, message?: string) =>
  json(message ? { error: code, message } : { error: code }, status);

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
/** Bearer ksh_nr_<43 base64url>。比べるのは SHA-256 の16進で、長さをそろえて定数時間で比べる。 */
export async function newsroomKeyMatches(
  authorization: string | null,
  expectedHash: string | undefined,
): Promise<boolean> {
  if (!expectedHash || !/^[0-9a-f]{64}$/.test(expectedHash)) return false;
  if (!authorization || authorization.length > 200) return false;
  const match = /^Bearer (ksh_nr_[A-Za-z0-9_-]{43})$/.exec(authorization);
  if (!match) return false;
  const actual = new TextEncoder().encode(
    hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1]))),
  );
  const expected = new TextEncoder().encode(expectedHash);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(actual, expected);
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

const chars = (v: string) => Array.from(v).length;
const singleLine = (v: string) => !/[\r\n\u0000-\u0008\u000b-\u001f]/.test(v);
class Invalid extends Error {}
function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Invalid('JSON のオブジェクトを送ってください。');
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new Invalid('受け付けない項目があります：' + unknown.join(', '));
  return value as Record<string, unknown>;
}
function titleBody(v: Record<string, unknown>) {
  const { title, body } = v;
  if (
    typeof title !== 'string' ||
    !hasVisibleCharacter(title) ||
    chars(title) > 200 ||
    !singleLine(title) ||
    title.includes('\0')
  )
    throw new Invalid('title は見える文字を1つ以上含む、1〜200文字の1行にしてください。');
  if (
    typeof body !== 'string' ||
    !body.trim() ||
    body.includes('\0') ||
    new TextEncoder().encode(body).byteLength > 262144
  )
    throw new Invalid('body は空でない 256KB 以内の Markdown にしてください。');
  return { title, body };
}
function version(v: Record<string, unknown>) {
  const value = v.expectedVersion;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Invalid('expectedVersion に読んだ版（1以上の整数）を渡してください。');
  return value;
}

type DraftRow = {
  id: string;
  title: string;
  body?: string;
  version: number;
  updated_at_ms: number;
  content_id: string | null;
};

export class NewsroomStore {
  constructor(
    private readonly db: D1Database,
    private readonly origin: string,
    private readonly clock: () => number = Date.now,
  ) {}
  private now() {
    const n = this.clock();
    if (!Number.isSafeInteger(n) || n < 0 || n > 253402300799999) throw new Error('clock');
    return n;
  }
  /** この時刻に AI 記者のアカウントが active で、公開プロフィールにつながっていること。 */
  private guard(): AiActorGuard {
    return {
      sql: `EXISTS(SELECT 1 FROM private_accounts newsroom JOIN account_public_profiles newsroom_map ON newsroom_map.owner_account_id=newsroom.id WHERE newsroom.id=? AND newsroom.status='active' AND newsroom_map.public_profile_id=?)`,
      bindings: [NEWSROOM_ACCOUNT_ID, NEWSROOM_PROFILE_ID],
    };
  }
  private url(contentId: string | null) {
    return contentId ? `${this.origin}/articles/${contentId}` : null;
  }
  private view(r: DraftRow) {
    return {
      id: r.id,
      title: r.title,
      ...(r.body !== undefined ? { body: r.body } : {}),
      version: r.version,
      updatedAt: r.updated_at_ms,
      articleId: r.content_id,
      articleUrl: this.url(r.content_id),
    };
  }
  private published(alias: string) {
    return `(SELECT r.content_id FROM article_publications r WHERE r.draft_id=${alias}.id)`;
  }

  async list() {
    const now = this.now();
    const g = this.guard();
    const rows = await this.db
      .prepare(
        `SELECT d.id,d.title,d.version,d.updated_at_ms,${this.published('d')} content_id FROM private_article_drafts d WHERE d.owner_account_id=? AND ${g.sql} ORDER BY d.updated_at_ms DESC,d.id ASC LIMIT 50`,
      )
      .bind(NEWSROOM_ACCOUNT_ID, ...g.bindings)
      .all<DraftRow>();
    const today = await this.db
      .prepare(
        'SELECT count(*) n FROM ai_article_publications WHERE account_id=? AND published_at_ms>?',
      )
      .bind(NEWSROOM_ACCOUNT_ID, now - 24 * 60 * 60_000)
      .first<{ n: number }>();
    return {
      profileUrl: `${this.origin}/students/${NEWSROOM_PROFILE_ID}`,
      publishedLast24h: today?.n ?? 0,
      dailyLimit: AI_DAILY_PUBLICATIONS,
      drafts: rows.results.map((r) => this.view(r)),
    };
  }

  async read(id: string) {
    const g = this.guard();
    const row = await this.db
      .prepare(
        `SELECT d.id,d.title,d.body,d.version,d.updated_at_ms,${this.published('d')} content_id FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=? AND ${g.sql}`,
      )
      .bind(id, NEWSROOM_ACCOUNT_ID, ...g.bindings)
      .first<DraftRow>();
    return row ? this.view(row) : null;
  }

  async create(title: string, body: string) {
    const now = this.now();
    const g = this.guard();
    const id = crypto.randomUUID();
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO private_article_drafts(id,owner_account_id,title,body,version,updated_at_ms) SELECT ?,?,?,?,1,? WHERE ${g.sql} AND (SELECT count(*) FROM private_article_drafts d WHERE d.owner_account_id=? AND NOT EXISTS(SELECT 1 FROM article_publications r WHERE r.draft_id=d.id))<? RETURNING id,title,version,updated_at_ms,NULL AS content_id`,
        )
        .bind(
          id,
          NEWSROOM_ACCOUNT_ID,
          title,
          body,
          now,
          ...g.bindings,
          NEWSROOM_ACCOUNT_ID,
          NEWSROOM_OPEN_DRAFTS,
        ),
      // 下書きの段階から「AI が生成」。公開でも同じ印を書き直す（ai-publishing.ts）。
      this.db
        .prepare(
          `INSERT INTO article_ai_disclosures(draft_id,owner_account_id,level,updated_at_ms) SELECT id,owner_account_id,'generated',? FROM private_article_drafts WHERE id=? AND owner_account_id=?`,
        )
        .bind(now, id, NEWSROOM_ACCOUNT_ID),
    ]);
    const row = results[0].results[0] as DraftRow | undefined;
    return row ? this.view(row) : null;
  }

  /** 未公開の下書きだけ。公開中のものは revise で直す（公開中の本文と下書きをずらさない）。 */
  async update(id: string, title: string, body: string, expectedVersion: number) {
    const now = this.now();
    const g = this.guard();
    const row = await this.db
      .prepare(
        `UPDATE private_article_drafts SET title=?,body=?,version=version+1,updated_at_ms=? WHERE id=? AND owner_account_id=? AND version=? AND updated_at_ms<=? AND NOT EXISTS(SELECT 1 FROM article_publications r WHERE r.draft_id=private_article_drafts.id) AND ${g.sql} RETURNING id,title,version,updated_at_ms,NULL AS content_id`,
      )
      .bind(title, body, now, id, NEWSROOM_ACCOUNT_ID, expectedVersion, now, ...g.bindings)
      .first<DraftRow>();
    return row ? this.view(row) : null;
  }

  /** 未公開の下書きだけを消す（公開した記事は消さない。公開をやめるのは運営の停止で行う）。 */
  async remove(id: string, expectedVersion: number) {
    const g = this.guard();
    const row = await this.db
      .prepare(
        `DELETE FROM private_article_drafts WHERE id=? AND owner_account_id=? AND version=? AND NOT EXISTS(SELECT 1 FROM article_publications r WHERE r.draft_id=private_article_drafts.id) AND ${g.sql} RETURNING id`,
      )
      .bind(id, NEWSROOM_ACCOUNT_ID, expectedVersion, ...g.bindings)
      .first();
    return Boolean(row);
  }

  async publish(id: string, fields: NonNullable<ReturnType<typeof aiPublicationFields>>) {
    const now = this.now();
    const state = await readAiDraftState(this.db, NEWSROOM_ACCOUNT_ID, id, now);
    if (!state) return { status: 404, code: 'not_found' } as const;
    if (state.contentId) return { status: 409, code: 'already_published' } as const;
    if (state.version !== fields.expectedVersion)
      return { status: 409, code: 'version_conflict' } as const;
    if (state.today >= AI_DAILY_PUBLICATIONS) return { status: 429, code: 'daily_limit' } as const;
    const problems = aiContentProblems(state.title, state.body, publicFieldTexts(fields));
    if (problems.length)
      return {
        status: 422,
        code: 'content_problem',
        message: describeContentProblems(problems),
      } as const;
    const contentId = await aiFirstPublish(this.db, {
      accountId: NEWSROOM_ACCOUNT_ID,
      draftId: id,
      title: state.title,
      fields,
      now,
      guard: this.guard(),
      via: 'newsroom',
    });
    if (!contentId) return { status: 409, code: 'publication_unavailable' } as const;
    return { status: 201, value: { articleId: contentId, articleUrl: this.url(contentId) } };
  }

  /**
   * 公開中の記事のタイトル・本文を置き換え、次の改訂として公開したまま反映する（概要・タグは今の改訂から引き継ぐ）。
   * MCP の update_published_article と同じ形：停止中・通報の確認中は article_revision_guard が断り、batch ごと戻る。
   */
  async revise(id: string, title: string, body: string, expectedVersion: number) {
    const now = this.now();
    const problems = aiContentProblems(title, body);
    if (problems.length)
      return {
        status: 422,
        code: 'content_problem',
        message: describeContentProblems(problems),
      } as const;
    const g = this.guard();
    const state = await this.db
      .prepare(
        `SELECT d.version,r.content_id,cur.revision,cur.source_version,cur.media_ids_json FROM private_article_drafts d LEFT JOIN article_publications r ON r.draft_id=d.id AND r.owner_account_id=d.owner_account_id LEFT JOIN article_publication_revisions cur ON cur.content_id=r.content_id AND cur.revision=(SELECT MAX(revision) FROM article_publication_revisions WHERE content_id=r.content_id) WHERE d.id=? AND d.owner_account_id=? AND ${g.sql}`,
      )
      .bind(id, NEWSROOM_ACCOUNT_ID, ...g.bindings)
      .first<{
        version: number;
        content_id: string | null;
        revision: number | null;
        source_version: number | null;
        media_ids_json: string | null;
      }>();
    if (!state) return { status: 404, code: 'not_found' } as const;
    if (!state.content_id || state.revision === null)
      return { status: 409, code: 'not_published' } as const;
    if (state.version !== expectedVersion)
      return { status: 409, code: 'version_conflict' } as const;
    if (state.source_version !== state.version || state.revision >= 1000)
      return { status: 409, code: 'publication_unavailable' } as const;
    const media = (JSON.parse(state.media_ids_json ?? '[]') as string[]).filter((m) =>
      body.includes('/api/media/' + m),
    );
    try {
      const results = await this.db.batch([
        this.db
          .prepare(
            `UPDATE private_article_drafts SET title=?,body=?,version=version+1,updated_at_ms=? WHERE id=? AND owner_account_id=? AND version=? AND updated_at_ms<=? AND ${g.sql} RETURNING id`,
          )
          .bind(title, body, now, id, NEWSROOM_ACCOUNT_ID, expectedVersion, now, ...g.bindings),
        this.db
          .prepare(
            `INSERT INTO article_publication_revisions(content_id,revision,source_version,title,body,summary,tags_json,audience,prerequisite,outcome,minutes,media_ids_json,published_at_ms) SELECT r.content_id,cur.revision+1,d.version,d.title,d.body,cur.summary,cur.tags_json,cur.audience,cur.prerequisite,cur.outcome,cur.minutes,?,? FROM private_article_drafts d JOIN article_publications r ON r.draft_id=d.id AND r.owner_account_id=d.owner_account_id JOIN article_publication_revisions cur ON cur.content_id=r.content_id AND cur.revision=? WHERE d.id=? AND d.owner_account_id=? AND d.version=? AND cur.source_version=? RETURNING content_id`,
          )
          .bind(
            JSON.stringify(media),
            now,
            state.revision,
            id,
            NEWSROOM_ACCOUNT_ID,
            expectedVersion + 1,
            expectedVersion,
          ),
      ]);
      const published = results[1].results[0] as { content_id: string } | undefined;
      if (!results[0].results.length || !published)
        return { status: 409, code: 'version_conflict' } as const;
      return {
        status: 200,
        value: {
          articleId: published.content_id,
          articleUrl: this.url(published.content_id),
          version: expectedVersion + 1,
        },
      };
    } catch {
      // 停止中・通報の確認中など、改訂の守り（trigger）が断った。下書きの UPDATE も一緒に戻っている。
      return { status: 409, code: 'publication_unavailable' } as const;
    }
  }
}

/** AI 記者の鍵の口で会話・頼みに触れてよいか（AI 記者のアカウントが生きている）。 */
const NEWSROOM_GUARD = `EXISTS(SELECT 1 FROM private_accounts WHERE id='${NEWSROOM_ACCOUNT_ID}' AND status='active')`;

/** /api/newsroom/articles の口。鍵の secret が無い・違う・origin が正しくないときは、何も読まずに断る。 */
export function createNewsroomHandler(
  db: D1Database,
  origin: string,
  bindings: NewsroomBindings,
  clock: () => number = Date.now,
  /** 待ち受けの長さと見に行く間隔（テストで短くする）。 */
  wait?: { waitMs?: number; intervalMs?: number },
) {
  const store = new NewsroomStore(db, origin, clock);
  const turns = new OwnTurnStore(db);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const session = url.pathname === SESSION_PATH;
    if (!session && url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/')) return null;
    if (!canonicalOrigin(origin) || !/^[0-9a-f]{64}$/.test(bindings.NEWSROOM_KEY_SHA256 ?? ''))
      return error(404, 'not_found');
    if (
      !(await newsroomKeyMatches(
        request.headers.get('Authorization'),
        bindings.NEWSROOM_KEY_SHA256,
      ))
    )
      return error(401, 'unauthorized');
    if (url.search || url.hash) return error(404, 'not_found');
    if (session) return sessionResponse(request, db, clock);
    const rest = url.pathname.slice(PREFIX.length).split('/').filter(Boolean);
    const id = rest[0];
    const action = rest[1];
    if (rest.length > 2 || (id !== undefined && !UUID.test(id))) return error(404, 'not_found');
    if (
      action !== undefined &&
      action !== 'publish' &&
      action !== 'revise' &&
      action !== 'chat' &&
      action !== 'wait'
    )
      return error(404, 'not_found');
    const allowed =
      id === undefined ? ['GET', 'POST'] : action ? ['POST'] : ['GET', 'PUT', 'DELETE'];
    if (!allowed.includes(request.method)) {
      const response = error(405, 'method_not_allowed');
      response.headers.set('Allow', allowed.join(', '));
      return response;
    }
    try {
      if (request.method === 'GET')
        return id === undefined
          ? json(await store.list())
          : ((value) => (value ? json(value) : error(404, 'not_found')))(await store.read(id));
      const input = await readBoundedJson(request, { bytes: BODY_LIMIT, chunks: MAX_CHUNKS });
      if (!input.ok) return error(input.status, 'invalid_request');
      if (id === undefined) {
        const v = titleBody(object(input.value, ['title', 'body']));
        const draft = await store.create(v.title, v.body);
        return draft ? json(draft, 201) : error(409, 'draft_limit');
      }
      if (request.method === 'DELETE') {
        const v = object(input.value, ['expectedVersion']);
        return (await store.remove(id, version(v)))
          ? json({ deleted: true })
          : error(409, 'delete_unavailable');
      }
      if (request.method === 'PUT') {
        const v = object(input.value, ['title', 'body', 'expectedVersion']);
        const { title, body } = titleBody(v);
        const draft = await store.update(id, title, body, version(v));
        return draft ? json(draft) : error(409, 'version_conflict_or_published');
      }
      if (action === 'chat') {
        // AI と話して書く：運営の端末の AI が、AI 記者の下書きの会話に 1 往復と記事への提案を足す
        // （MCP の add_writing_turn と同じ文。本番で「つないだ AI の会話が開いている画面に出る」を確かめる口）。
        const v = object(input.value, [
          'agent',
          'requestId',
          'parentId',
          'prompt',
          'reply',
          'title',
          'tags',
          'sections',
        ]);
        // キャンバスの枝：どの節の続きか（省けばいちばん新しい節）。MCP の add_writing_turn の parent_id と同じ。
        let parentId: string | null = null;
        if (v.parentId !== undefined && v.parentId !== null) {
          if (!isChatId(v.parentId)) throw new Invalid('parentId は会話の節の id にしてください。');
          parentId = v.parentId;
        }
        // 画面から送られた頼みへの答え（MCP の add_writing_turn の request_id と同じ）。
        let requestId: string | null = null;
        if (v.requestId !== undefined && v.requestId !== null) {
          if (!isChatId(v.requestId))
            throw new Invalid('requestId は wait で受け取った頼みの id にしてください。');
          requestId = v.requestId;
        }
        let prompt = v.prompt;
        if (requestId) {
          const asked = await turns.request({
            accountId: NEWSROOM_ACCOUNT_ID,
            draftId: id,
            requestId,
            guardSql: NEWSROOM_GUARD,
            guardBinds: [],
          });
          if (asked === null || asked === 'not_found') return error(404, 'not_found');
          if (!asked.open) return error(409, 'request_closed');
          prompt = asked.prompt;
          parentId = asked.parentId;
        }
        const fields = ownTurnFields({ ...v, prompt });
        if (typeof fields === 'string') throw new Invalid(fields);
        const agent = v.agent ?? 'AI 記者の AI';
        if (
          typeof agent !== 'string' ||
          !hasVisibleCharacter(agent) ||
          chars(agent) > 40 ||
          !singleLine(agent)
        )
          throw new Invalid('agent は 1〜40 文字の 1 行にしてください。');
        const result = await turns.append({
          accountId: NEWSROOM_ACCOUNT_ID,
          draftId: id,
          guardSql: NEWSROOM_GUARD,
          guardBinds: [],
          agentName: agent.trim(),
          grantId: null,
          now: clock(),
          fields,
          parentId,
          requestId,
        });
        return result.ok
          ? json({ turn: { id: result.turn.id, createdAt: result.turn.createdAt } }, 201)
          : error(
              result.reason === 'not_found' ||
                result.reason === 'unauthorized' ||
                result.reason === 'parent_not_found'
                ? 404
                : 409,
              result.reason,
            );
      }
      if (action === 'wait') {
        // 書くセッションの待ち受け（MCP の wait_for_writing_request と同じ）：運営の端末の AI が、AI 記者の下書きに
        // 画面から送られた頼みを待つ。本番で「待ち受け中・切れている・再開」を AI 記者の下書きだけで確かめる口。
        const v = object(input.value, ['agent']);
        const agent = v.agent ?? 'AI 記者の AI';
        if (
          typeof agent !== 'string' ||
          !hasVisibleCharacter(agent) ||
          chars(agent) > 40 ||
          !singleLine(agent)
        )
          throw new Invalid('agent は 1〜40 文字の 1 行にしてください。');
        const waited = await waitForRequest(
          turns,
          {
            accountId: NEWSROOM_ACCOUNT_ID,
            draftId: id,
            guardSql: NEWSROOM_GUARD,
            guardBinds: () => [],
            grantId: null,
            agentName: agent.trim(),
          },
          clock,
          { ...wait, signal: request.signal },
        );
        if (!waited.ok)
          return error(
            waited.reason === 'busy' ? 409 : 404,
            waited.reason === 'busy' ? 'busy' : 'not_found',
          );
        return json({ request: waited.request });
      }
      if (action === 'revise') {
        const v = object(input.value, ['title', 'body', 'expectedVersion']);
        const { title, body } = titleBody(v);
        const result = await store.revise(id, title, body, version(v));
        return 'value' in result
          ? json(result.value, result.status)
          : error(result.status, result.code, 'message' in result ? result.message : undefined);
      }
      const v = object(input.value, [
        'expectedVersion',
        'summary',
        'tags',
        'audience',
        'prerequisite',
        'outcome',
        'minutes',
      ]);
      if (typeof v.summary !== 'string' || !v.summary.trim() || chars(v.summary) > 300)
        throw new Invalid('summary は1〜300文字にしてください。');
      const tags = v.tags ?? [];
      if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))
        throw new Invalid('tags は文字列の配列（5個まで、1個24文字まで）にしてください。');
      for (const key of ['audience', 'prerequisite', 'outcome'] as const)
        if (v[key] !== undefined && typeof v[key] !== 'string')
          throw new Invalid(key + ' は文字列にしてください。');
      const fields = aiPublicationFields({
        expectedVersion: version(v),
        summary: v.summary.trim(),
        tags: [...new Set((tags as string[]).map((t) => t.trim()))],
        audience: v.audience as string | undefined,
        prerequisite: v.prerequisite as string | undefined,
        outcome: v.outcome as string | undefined,
        minutes: v.minutes as number | undefined,
      });
      if (!fields)
        throw new Invalid(
          'summary（300文字まで）・tags（5個まで、1個24文字まで、空や重複なし）・audience 等（200文字まで）・minutes（1〜240）を確かめてください。',
        );
      const result = await store.publish(id, fields);
      return 'value' in result
        ? json(result.value, result.status)
        : error(result.status, result.code, 'message' in result ? result.message : undefined);
    } catch (e) {
      if (e instanceof Invalid) return error(400, 'invalid_request', e.message);
      return error(503, 'newsroom_unavailable');
    }
  };
}

/**
 * /api/newsroom/session：AI 記者のブラウザのセッション（worker/auth/newsroom-session.ts）。
 * POST は1時間のセッションを1つ作り、Cookie を Set-Cookie だけで返す（本文は期限だけ）。DELETE は生きているものを全部失効させる。
 * 本文を受け取らない。Cookie の値はログにも本文にも出さない。
 */
async function sessionResponse(request: Request, db: D1Database, clock: () => number) {
  if (request.method !== 'POST' && request.method !== 'DELETE') {
    const response = error(405, 'method_not_allowed');
    response.headers.set('Allow', 'POST, DELETE');
    return response;
  }
  const length = request.headers.get('Content-Length');
  // Workers は Content-Length: 0 の要求にも空でない stream を付けるので、長さの見出しと合わせて見る。
  if (
    (request.body !== null && length !== '0') ||
    (length !== null && length !== '0') ||
    request.headers.has('Transfer-Encoding')
  ) {
    void request.body?.cancel().catch(() => {});
    return error(400, 'invalid_request', '本文は送らないでください。');
  }
  void request.body?.cancel().catch(() => {});
  try {
    const store = new NewsroomSessionStore(db, clock);
    if (request.method === 'DELETE') return json({ revoked: await store.revokeAll() });
    const created = await store.create();
    if (!created) return error(409, 'session_limit');
    const response = json({ expiresAt: created.expiresAt }, 201);
    for (const cookie of created.setCookies) response.headers.append('Set-Cookie', cookie);
    response.headers.set('Vary', 'Authorization');
    return response;
  } catch {
    return error(503, 'newsroom_unavailable');
  }
}
