import { SessionStore } from './auth/sessions';
import { liveSessionSql as live, liveSessionBindings as binds } from './auth/session-guard';
import {
  liveAuthorSessionSql as writer,
  liveAuthorSessionBindings as writerBinds,
} from './auth/student-participation';
import { canonicalOrigin, readBoundedJson } from './http-boundary';
import {
  WRITING_CHAT_PENDING,
  WRITING_CHAT_REQUESTS,
  WRITING_CHAT_TAKE_MS,
  WRITING_CHAT_WAIT_GRACE_MS,
  isChatId,
  parseOwnRequestInput,
  type OwnRequest,
  type OwnState,
} from '../src/shared/writing-chat';

type Proof = NonNullable<Awaited<ReturnType<SessionStore['storageAuthorization']>>>;
type StateRow = {
  agent_name: string | null;
  until_ms: number | null;
  grant_live: number | null;
  id: string | null;
  parent_id: string | null;
  prompt: string | null;
  created_at_ms: number | null;
  taken_at_ms: number | null;
};

/**
 * 自分の AI への頼みと、待ち受けの様子（DECISIONS 2026-12-17「自分の AI でも書くセッションを続ける」）。画面の側。
 * 読むのと取り下げるのは本人のセッションと下書きの所有、頼むのは会話を足すときと同じ（在籍中の本人、AI 記者）を同じ文で確かめる。
 * 自分の AI の側（受け取る・答える）は own-ai-turns.ts の OwnTurnStore（接続の鍵で確かめる）。
 */
export class WritingRequestStore {
  constructor(private readonly db: D1Database) {}
  /** 本人の下書きでなければ null。 */
  async state(p: Proof, draftId: string): Promise<OwnState | null> {
    const now = p.clock();
    const result = await this.db
      .prepare(
        `SELECT l.agent_name,l.until_ms,l.grant_live,r.id,r.parent_id,r.prompt,r.created_at_ms,r.taken_at_ms FROM (SELECT 1 WHERE ${live} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?)) authorized LEFT JOIN (SELECT x.agent_name,x.until_ms,(x.grant_id IS NULL OR EXISTS(SELECT 1 FROM agent_grants g WHERE g.id=x.grant_id AND g.account_id=x.owner_account_id AND g.revoked_at_ms IS NULL AND g.expires_at_ms>?)) AS grant_live FROM writing_chat_listeners x WHERE x.draft_id=? AND x.owner_account_id=?) l ON 1 LEFT JOIN (SELECT q.id,q.parent_id,q.prompt,q.created_at_ms,q.taken_at_ms FROM writing_chat_requests q WHERE q.draft_id=? AND q.owner_account_id=? AND q.turn_id IS NULL AND q.withdrawn_at_ms IS NULL ORDER BY q.created_at_ms ASC,q.rowid ASC LIMIT ${WRITING_CHAT_PENDING}) r ON 1`,
      )
      .bind(...binds(p), draftId, p.accountId, now, draftId, p.accountId, draftId, p.accountId)
      .all<StateRow>();
    const rows = result.results ?? [];
    if (!rows.length) return null;
    const requests: OwnRequest[] = rows
      .filter((r) => r.id !== null && r.prompt !== null && r.created_at_ms !== null)
      .map((r) => ({
        id: r.id!,
        parentId: r.parent_id,
        prompt: r.prompt!,
        createdAt: r.created_at_ms!,
        taken: r.taken_at_ms !== null && r.taken_at_ms > now - WRITING_CHAT_TAKE_MS,
      }));
    const head = rows[0];
    const agent =
      head.agent_name === null
        ? null
        : {
            name: Array.from(head.agent_name).slice(0, 40).join(''),
            waiting:
              Boolean(head.grant_live) &&
              ((head.until_ms ?? 0) + WRITING_CHAT_WAIT_GRACE_MS > now ||
                requests.some((r) => r.taken)),
          };
    return { agent, requests };
  }
  /** 頼みを 1 つ置く。答えを待つ頼みが既にある・本人の下書きでない・親が無いときは null。 */
  async create(
    p: Proof,
    draftId: string,
    input: { parentId: string | null; prompt: string },
  ): Promise<OwnRequest | null> {
    const id = crypto.randomUUID();
    const row = await this.db
      .prepare(
        `INSERT INTO writing_chat_requests(id,draft_id,owner_account_id,parent_id,prompt,created_at_ms) SELECT ?,?,?,?,?,? WHERE ${writer} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM writing_chat_turns t WHERE t.id=? AND t.draft_id=? AND t.owner_account_id=?)) AND (SELECT COUNT(*) FROM writing_chat_requests q WHERE q.draft_id=? AND q.turn_id IS NULL AND q.withdrawn_at_ms IS NULL)<${WRITING_CHAT_PENDING} AND (SELECT COUNT(*) FROM writing_chat_requests q WHERE q.draft_id=?)<${WRITING_CHAT_REQUESTS} RETURNING created_at_ms`,
      )
      .bind(
        id,
        draftId,
        p.accountId,
        input.parentId,
        input.prompt,
        p.clock(),
        ...writerBinds(p),
        draftId,
        p.accountId,
        input.parentId,
        input.parentId,
        draftId,
        p.accountId,
        draftId,
        draftId,
      )
      .first<{ created_at_ms: number }>();
    return row
      ? {
          id,
          parentId: input.parentId,
          prompt: input.prompt,
          createdAt: row.created_at_ms,
          taken: false,
        }
      : null;
  }
  /**
   * 答えを待っている頼みを取り下げる（本人が Hub の AI に頼み直すとき）。行は消さず、取り下げた時刻を入れる。
   * 取り下げた頼みの文と親を返す（画面がそのまま Hub の AI に送る）。もう答えがあれば null。
   */
  async withdraw(
    p: Proof,
    draftId: string,
    requestId: string,
  ): Promise<{ prompt: string; parentId: string | null } | null> {
    const row = await this.db
      .prepare(
        `UPDATE writing_chat_requests SET withdrawn_at_ms=? WHERE id=? AND draft_id=? AND owner_account_id=? AND turn_id IS NULL AND withdrawn_at_ms IS NULL AND ${live} RETURNING prompt,parent_id`,
      )
      .bind(p.clock(), requestId, draftId, p.accountId, ...binds(p))
      .first<{ prompt: string; parent_id: string | null }>();
    return row ? { prompt: row.prompt, parentId: row.parent_id } : null;
  }
}

const HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Type': 'application/json; charset=utf-8',
};
const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: HEADERS });
const error = (status: number, code: string) => reply({ error: code }, status);
const notAllowed = (allow: string) => {
  const response = error(405, 'method_not_allowed');
  response.headers.set('Allow', allow);
  return response;
};

/**
 * /api/private/writing-chat/{draftId}/own（GET：待ち受けの様子と答えを待つ頼み、POST：頼む）と
 * /api/private/writing-chat/{draftId}/own/{requestId}（DELETE：取り下げる）。会話の口（writing-chat.ts）から呼ぶ。
 */
export function createOwnRequestRoute(
  db: D1Database,
  origin: string,
  clock: () => number = Date.now,
) {
  const sessions = new SessionStore(db, origin, clock);
  const requests = new WritingRequestStore(db);
  return async function ownRoute(
    request: Request,
    url: URL,
    draftId: string,
    requestId: string | null,
  ) {
    if (!isChatId(draftId) || (requestId !== null && !isChatId(requestId)) || url.search)
      return error(404, 'not_found');
    if (requestId === null && request.method !== 'GET' && request.method !== 'POST')
      return notAllowed('GET, POST');
    if (requestId !== null && request.method !== 'DELETE') return notAllowed('DELETE');
    if (!canonicalOrigin(origin)) return error(503, 'chat_unavailable');
    try {
      const proof = await sessions.storageAuthorization(request);
      if (!proof) return error(401, 'authentication_required');
      if (request.method === 'GET') {
        const state = await requests.state(proof, draftId);
        return state ? reply(state) : error(404, 'not_found');
      }
      if (requestId !== null) {
        const withdrawn = await requests.withdraw(proof, draftId, requestId);
        return withdrawn ? reply(withdrawn) : error(404, 'not_found');
      }
      const body = await readBoundedJson(request, { bytes: 8 * 1024, chunks: 64 });
      if (!body.ok) return error(body.status, 'invalid_request');
      const input = parseOwnRequestInput(body.value);
      if (!input) return error(422, 'invalid_request');
      const made = await requests.create(proof, draftId, input);
      if (made) return reply({ request: made });
      // 断った理由：答えを待つ頼みがある（409）か、本人の下書き・節でない（404）。
      const state = await requests.state(proof, draftId);
      return state && state.requests.length ? error(409, 'busy') : error(404, 'not_found');
    } catch {
      return error(503, 'chat_unavailable');
    }
  };
}
