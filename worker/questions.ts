import {
  liveStudentSessionSql as writerLive,
  liveStudentSessionBindings as writerBindings,
} from './auth/student-participation';
import { liveSessionSql as live, liveSessionBindings as bindings } from './auth/session-guard';
import { SessionStore } from './auth/sessions';
import type { SessionStorageProof } from './auth/session-guard';
import {
  author,
  commenterProfile,
  commentersCte,
  commenterColumns,
  type ListRow,
} from './comments';
import { COMMENT_REPORT_REASONS } from '../src/comment-types';
import { isAiDisclosureLevel, type AiDisclosureLevel } from '../src/shared/ai-disclosure';
import {
  QA_BODY_MAX,
  QUESTION_TITLE_MAX,
  qaTags,
  type OwnAnswerDraft,
  type OwnQa,
  type OwnQuestionDraft,
  type PublicAnswer,
  type PublicQuestion,
  type PublicQuestionCard,
  type QaAiLevel,
  type QaModerationCase,
  type QaNotice,
  type QaReportReason,
  type ViewerQuestion,
} from '../src/qa-types';

// Q&A（DECISIONS 2026-11-30「Q&A」）。学生同士の相談で、形は Apache Answer（Apache-2.0）に寄せる：
// 質問・回答・質問者が選ぶベストアンサー・回答への投票。コードは写さず、設計だけを借りる
// （1人1票で上と下は入れ替わる・自分の回答には投票できない・ベストアンサーは1つで選び直せる）。
// 質問と回答はどちらも下書きから始まり、初めての公開は本人の操作だけ（MCP は下書きしか作らない）。
// 書く（下書き・公開・回答・投票・通報）は在籍中の学生、読む・消す・ベストアンサーを選ぶは卒業後も本人ができる。

const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const slug = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v);
const moment = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 253402300799999;

/** 公開の頻度の上限（1アカウント）。質問は 10 分に 3 件・24 時間に 10 件、回答は 10 分に 5 件・24 時間に 30 件。 */
export const QUESTION_BURST = { count: 3, windowMs: 10 * 60 * 1000 } as const;
export const QUESTION_DAILY = { count: 10, windowMs: 24 * 60 * 60 * 1000 } as const;
export const ANSWER_BURST = { count: 5, windowMs: 10 * 60 * 1000 } as const;
export const ANSWER_DAILY = { count: 30, windowMs: 24 * 60 * 60 * 1000 } as const;
/** 書きかけ（下書き）の上限（1アカウント、質問・回答それぞれ）。 */
export const QA_DRAFT_LIMIT = 30;
/** MCP から作れる Q&A の下書き（1アカウント、24 時間、質問と回答の合計）。記事の下書きと同じ数。 */
export const QA_AGENT_DAILY = 10;
const LIST_LIMIT = 50;
const ANSWER_LIMIT = 100;
const NOTICE_LIMIT = 20;
const QUEUE_LIMIT = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 本文：記事と同じ安全な Markdown として画面が出す（raw HTML は無効）。改行は LF にそろえ、前後の空白を落とす。
 * タブと改行以外の制御文字・向きを変える文字・孤立したサロゲート・上限を超えるもの・空のものは受け取らない。
 */
export function qaText(value: unknown, max: number, oneLine = false): string | null {
  if (typeof value !== 'string' || value.length > max * 4) return null;
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (
    !text ||
    Array.from(text).length > max ||
    (oneLine && text.includes('\n')) ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(
      text,
    ) ||
    new TextDecoder().decode(new TextEncoder().encode(text)) !== text ||
    new TextEncoder().encode(text).length > max * 4
  )
    return null;
  return text;
}

function plainObject(v: unknown, keys: string[], optional: string[] = []) {
  if (!v || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return null;
  const own = Reflect.ownKeys(v);
  if (!keys.every((k) => own.includes(k))) return null;
  if (!own.every((k) => typeof k === 'string' && (keys.includes(k) || optional.includes(k))))
    return null;
  return v as Record<string, unknown>;
}
const version = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const publicAi = (v: unknown): QaAiLevel | undefined =>
  v === 'assisted' || v === 'generated' ? v : undefined;
function parseTags(json: unknown): string[] | null {
  if (typeof json !== 'string') return null;
  try {
    return qaTags(JSON.parse(json));
  } catch {
    return null;
  }
}

export interface QuestionFields {
  title: string;
  body: string;
  tags: string[];
  aiLevel: AiDisclosureLevel;
}
/** 質問の入力。下書きの本文は空でもよい（公開の時に要る）。 */
export function questionFields(input: unknown, extra: string[] = []): QuestionFields | null {
  const v = plainObject(input, ['title', 'body', 'tags'], ['aiLevel', ...extra]);
  if (!v) return null;
  const title = qaText(v.title, QUESTION_TITLE_MAX, true);
  const body = v.body === '' ? '' : qaText(v.body, QA_BODY_MAX);
  const tags = qaTags(v.tags);
  const aiLevel = v.aiLevel ?? 'none';
  if (title === null || body === null || tags === null || !isAiDisclosureLevel(aiLevel))
    return null;
  return { title, body, tags, aiLevel };
}
export interface AnswerFields {
  body: string;
  aiLevel: AiDisclosureLevel;
}
export function answerFields(input: unknown, extra: string[] = []): AnswerFields | null {
  const v = plainObject(input, ['body'], ['aiLevel', ...extra]);
  if (!v) return null;
  const body = qaText(v.body, QA_BODY_MAX);
  const aiLevel = v.aiLevel ?? 'none';
  if (body === null || !isAiDisclosureLevel(aiLevel)) return null;
  return { body, aiLevel };
}

type QuestionRow = {
  id: string;
  title: string;
  body: string;
  tags_json: string;
  ai_level: string;
  by_agent: number;
  status: string;
  version: number;
  updated_at_ms: number;
};
function ownQuestion(r: QuestionRow): OwnQuestionDraft | null {
  const tags = parseTags(r.tags_json);
  if (
    !uuid(r.id) ||
    typeof r.title !== 'string' ||
    typeof r.body !== 'string' ||
    !tags ||
    !isAiDisclosureLevel(r.ai_level) ||
    (r.status !== 'draft' && r.status !== 'published') ||
    !version(r.version) ||
    !moment(r.updated_at_ms)
  )
    return null;
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    tags,
    aiLevel: r.ai_level,
    byAgent: r.by_agent === 1,
    status: r.status,
    version: r.version,
    updatedAt: r.updated_at_ms,
  };
}
type AnswerRow = {
  id: string;
  question_id: string;
  question_title: string;
  body: string;
  ai_level: string;
  by_agent: number;
  status: string;
  version: number;
  updated_at_ms: number;
};
function ownAnswer(r: AnswerRow): OwnAnswerDraft | null {
  if (
    !uuid(r.id) ||
    !uuid(r.question_id) ||
    typeof r.question_title !== 'string' ||
    typeof r.body !== 'string' ||
    !isAiDisclosureLevel(r.ai_level) ||
    (r.status !== 'draft' && r.status !== 'published') ||
    !version(r.version) ||
    !moment(r.updated_at_ms)
  )
    return null;
  return {
    id: r.id,
    questionId: r.question_id,
    questionTitle: r.question_title,
    body: r.body,
    aiLevel: r.ai_level,
    byAgent: r.by_agent === 1,
    status: r.status,
    version: r.version,
    updatedAt: r.updated_at_ms,
  };
}
const QUESTION_COLUMNS = 'id,title,body,tags_json,ai_level,by_agent,status,version,updated_at_ms';
const ANSWER_COLUMNS =
  'x.id,x.question_id,q.title question_title,x.body,x.ai_level,x.by_agent,x.status,x.version,x.updated_at_ms';

export type WriteResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason:
        | 'unavailable'
        | 'limited'
        | 'version_conflict'
        | 'draft_limit'
        | 'profile_required'
        | 'already_answered'
        | 'empty_body';
    };
const unavailable = { ok: false, reason: 'unavailable' } as const;

/** 公開中の質問（別名 q）と、その書き手の公開プロフィール（cp、commenters の CTE）。 */
const publicQuestionSql = `q.status='published' AND length(trim(q.title))>0 AND length(trim(q.body))>0`;

export class QuestionStore {
  private readonly sessions: SessionStore;
  private readonly operators: readonly string[];
  constructor(
    private readonly db: D1Database,
    origin: string,
    operatorIds: readonly string[] = [],
    clock: () => number = Date.now,
  ) {
    this.sessions = new SessionStore(db, origin, clock);
    this.operators =
      Array.isArray(operatorIds) && operatorIds.length <= 10 && operatorIds.every(slug)
        ? Object.freeze([...operatorIds])
        : [];
  }

  // ---- 公開の読み取り ----

  /** 公開中の質問の一覧（新しい順に 50 件）。filter：unanswered＝回答なし、solved＝解決済み。tag はタグの完全一致。 */
  async listPublic(
    options: { filter?: unknown; tag?: unknown } = {},
  ): Promise<PublicQuestionCard[] | null> {
    const filter = options.filter ?? 'new';
    if (filter !== 'new' && filter !== 'unanswered' && filter !== 'solved') return null;
    let tag: string | null = null;
    if (options.tag !== undefined && options.tag !== '') {
      const t = qaTags([options.tag]);
      if (!t) return null;
      tag = t[0];
    }
    return this.cards(
      tag === null ? '' : ' AND EXISTS(SELECT 1 FROM json_each(q.tags_json) t WHERE t.value=?)',
      tag === null ? [] : [tag],
      filter === 'unanswered' ? 'answer_count=0' : filter === 'solved' ? 'solved=1' : '1',
      'published_at_ms DESC,id ASC',
    );
  }

  /** 検索の結果（id の順）を、いま公開中の質問のカードにする。公開中でないものは落とす。 */
  async readPublishedCards(ids: readonly string[]): Promise<PublicQuestionCard[]> {
    const wanted = [...new Set(ids.filter(uuid))].slice(0, LIST_LIMIT);
    if (!wanted.length) return [];
    const cards = await this.cards(
      ` AND q.id IN (${wanted.map(() => '?').join(',')})`,
      wanted,
      '1',
      'id ASC',
    );
    const byId = new Map((cards ?? []).map((c) => [c.id, c]));
    return wanted.flatMap((id) => byId.get(id) ?? []);
  }

  private async cards(
    where: string,
    values: unknown[],
    having: string,
    order: string,
  ): Promise<PublicQuestionCard[] | null> {
    try {
      const rows = await this.db
        .prepare(
          `WITH ${commentersCte}, cards AS (SELECT q.id,q.title,q.tags_json,q.ai_level,q.published_at_ms,${commenterColumns},(SELECT COUNT(*) FROM answers x JOIN commenters ap ON ap.author_id=x.public_profile_id WHERE x.question_id=q.id AND x.status='published') answer_count,EXISTS(SELECT 1 FROM answers x JOIN commenters ap ON ap.author_id=x.public_profile_id WHERE x.id=q.accepted_answer_id AND x.question_id=q.id AND x.status='published') solved FROM questions q JOIN commenters cp ON cp.author_id=q.public_profile_id WHERE ${publicQuestionSql}${where}) SELECT * FROM cards WHERE ${having} ORDER BY ${order} LIMIT ${LIST_LIMIT}`,
        )
        .bind(...values)
        .all<
          ListRow & {
            title: string;
            tags_json: string;
            ai_level: string;
            published_at_ms: number;
            answer_count: number;
            solved: number;
          }
        >();
      const out: PublicQuestionCard[] = [];
      for (const r of rows.results) {
        const a = author(r);
        const tags = parseTags(r.tags_json);
        const title = qaText(r.title, QUESTION_TITLE_MAX, true);
        if (
          !uuid(r.id) ||
          !a ||
          !tags ||
          title === null ||
          !moment(r.published_at_ms) ||
          !Number.isSafeInteger(r.answer_count)
        )
          continue;
        const ai = publicAi(r.ai_level);
        out.push({
          id: r.id,
          title,
          tags,
          answerCount: r.answer_count,
          solved: r.solved === 1,
          publishedAt: r.published_at_ms,
          author: a,
          ...(ai ? { ai } : {}),
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  /** 公開中の質問1件と、公開中の回答（ベストアンサーが先、あとは票の多い順、同じなら古い順）。 */
  async readPublic(questionId: unknown): Promise<PublicQuestion | null> {
    if (!uuid(questionId)) return null;
    try {
      const [questions, answers] = await this.db.batch<
        ListRow & {
          title: string;
          tags_json: string;
          ai_level: string;
          published_at_ms: number;
          updated_at_ms: number;
          accepted_answer_id: string | null;
          score: number;
        }
      >([
        this.db
          .prepare(
            `WITH ${commentersCte} SELECT q.id,q.title,q.body,q.tags_json,q.ai_level,q.published_at_ms,q.updated_at_ms,q.accepted_answer_id,${commenterColumns} FROM questions q JOIN commenters cp ON cp.author_id=q.public_profile_id WHERE q.id=? AND ${publicQuestionSql}`,
          )
          .bind(questionId),
        this.db
          .prepare(
            `WITH ${commentersCte} SELECT x.id,x.body,x.ai_level,x.published_at_ms,x.updated_at_ms,NULL accepted_answer_id,COALESCE((SELECT SUM(v.value) FROM answer_votes v WHERE v.answer_id=x.id),0) score,${commenterColumns} FROM answers x JOIN commenters cp ON cp.author_id=x.public_profile_id WHERE x.question_id=? AND x.status='published' ORDER BY x.published_at_ms ASC,x.id ASC LIMIT ${ANSWER_LIMIT}`,
          )
          .bind(questionId),
      ]);
      const q = questions.results[0];
      if (!q) return null;
      const a = author(q);
      const tags = parseTags(q.tags_json);
      const title = qaText(q.title, QUESTION_TITLE_MAX, true);
      const body = qaText(q.body, QA_BODY_MAX);
      if (
        !a ||
        !tags ||
        title === null ||
        body === null ||
        !moment(q.published_at_ms) ||
        !moment(q.updated_at_ms)
      )
        return null;
      const list: PublicAnswer[] = [];
      for (const r of answers.results) {
        const who = author(r);
        const text = qaText(r.body, QA_BODY_MAX);
        if (
          !uuid(r.id) ||
          !who ||
          text === null ||
          !moment(r.published_at_ms) ||
          !moment(r.updated_at_ms) ||
          !Number.isSafeInteger(r.score)
        )
          continue;
        const ai = publicAi(r.ai_level);
        list.push({
          id: r.id,
          body: text,
          score: r.score,
          accepted: r.id === q.accepted_answer_id,
          publishedAt: r.published_at_ms,
          updatedAt: r.updated_at_ms,
          author: who,
          ...(ai ? { ai } : {}),
        });
      }
      list.sort(
        (x, y) =>
          Number(y.accepted) - Number(x.accepted) ||
          y.score - x.score ||
          x.publishedAt - y.publishedAt,
      );
      const accepted = list.find((x) => x.accepted)?.id ?? null;
      const ai = publicAi(q.ai_level);
      return {
        id: q.id,
        title,
        body,
        tags,
        publishedAt: q.published_at_ms,
        updatedAt: q.updated_at_ms,
        author: a,
        ...(ai ? { ai } : {}),
        acceptedAnswerId: accepted,
        answers: list,
      };
    } catch {
      return null;
    }
  }

  /** ログインした読み手に足すもの。質問が公開中でなければ null。 */
  async readViewer(request: Request, questionId: unknown): Promise<ViewerQuestion | null> {
    if (request.method !== 'GET' || !uuid(questionId)) return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const [owner, mine, votes, reports] = await this.db.batch<Record<string, unknown>>([
        this.db
          .prepare(
            `SELECT q.owner_account_id=? owner FROM questions q WHERE q.id=? AND ${publicQuestionSql} AND ${live}`,
          )
          .bind(p.accountId, questionId, ...bindings(p)),
        this.db
          .prepare(
            `SELECT ${ANSWER_COLUMNS} FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.question_id=? AND x.owner_account_id=? AND x.status IN ('draft','published') AND ${live}`,
          )
          .bind(questionId, p.accountId, ...bindings(p)),
        this.db
          .prepare(
            `SELECT v.answer_id,v.value FROM answer_votes v JOIN answers x ON x.id=v.answer_id WHERE x.question_id=? AND v.voter_account_id=? AND x.status='published' AND ${live} LIMIT ${ANSWER_LIMIT}`,
          )
          .bind(questionId, p.accountId, ...bindings(p)),
        this.db
          .prepare(
            `SELECT r.target_kind,r.target_id FROM qa_reports r WHERE r.reporter_account_id=? AND ((r.target_kind='question' AND r.target_id=?) OR (r.target_kind='answer' AND r.target_id IN (SELECT id FROM answers WHERE question_id=?))) AND ${live} LIMIT ${ANSWER_LIMIT + 1}`,
          )
          .bind(p.accountId, questionId, questionId, ...bindings(p)),
      ]);
      const o = owner.results[0];
      if (!o) return null;
      const own = (mine.results as AnswerRow[]).map(ownAnswer);
      const published = own.find((x) => x?.status === 'published') ?? null;
      const draft = own.find((x) => x?.status === 'draft') ?? null;
      const voteMap: Record<string, 1 | -1> = {};
      for (const v of votes.results as { answer_id: string; value: number }[])
        if (uuid(v.answer_id) && (v.value === 1 || v.value === -1)) voteMap[v.answer_id] = v.value;
      const rs = reports.results as { target_kind: string; target_id: string }[];
      return {
        owner: o.owner === 1,
        myAnswerId: published?.id ?? null,
        myDraft: draft,
        votes: voteMap,
        reported: {
          question: rs.some((r) => r.target_kind === 'question'),
          answers: rs
            .filter((r) => r.target_kind === 'answer' && uuid(r.target_id))
            .map((r) => r.target_id),
        },
      };
    } catch {
      return null;
    }
  }

  // ---- 本人の書きかけと公開中 ----

  async own(request: Request): Promise<OwnQa | null> {
    if (request.method !== 'GET') return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const [qs, as] = await this.db.batch<Record<string, unknown>>([
        this.db
          .prepare(
            `SELECT ${QUESTION_COLUMNS} FROM questions WHERE owner_account_id=? AND status IN ('draft','published') AND ${live} ORDER BY updated_at_ms DESC,id ASC LIMIT ${LIST_LIMIT}`,
          )
          .bind(p.accountId, ...bindings(p)),
        this.db
          .prepare(
            `SELECT ${ANSWER_COLUMNS} FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.owner_account_id=? AND x.status IN ('draft','published') AND ${live} ORDER BY x.updated_at_ms DESC,x.id ASC LIMIT ${LIST_LIMIT}`,
          )
          .bind(p.accountId, ...bindings(p)),
      ]);
      const questions = (qs.results as QuestionRow[]).map(ownQuestion);
      const answers = (as.results as AnswerRow[]).map(ownAnswer);
      if (questions.some((x) => !x) || answers.some((x) => !x)) return null;
      return {
        questions: questions as OwnQuestionDraft[],
        answers: answers as OwnAnswerDraft[],
      };
    } catch {
      return null;
    }
  }

  async readOwnQuestion(request: Request, id: unknown): Promise<OwnQuestionDraft | null> {
    if (request.method !== 'GET' || !uuid(id)) return null;
    const p = await this.sessions.storageAuthorization(request);
    if (!p) return null;
    const row = await this.db
      .prepare(
        `SELECT ${QUESTION_COLUMNS} FROM questions WHERE id=? AND owner_account_id=? AND status IN ('draft','published') AND ${live}`,
      )
      .bind(id, p.accountId, ...bindings(p))
      .first<QuestionRow>();
    return row ? ownQuestion(row) : null;
  }

  /** 質問の下書きを作る（公開しない）。在籍中の学生だけ。書きかけは 30 件まで。 */
  async createQuestion(request: Request, input: unknown): Promise<WriteResult<OwnQuestionDraft>> {
    const f = questionFields(input);
    if (!f) return unavailable;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return unavailable;
      const row = await this.db
        .prepare(
          `INSERT INTO questions(id,owner_account_id,title,body,tags_json,ai_level,by_agent,status,version,created_at_ms,updated_at_ms,status_changed_at_ms) SELECT ?,?,?,?,?,?,0,'draft',1,?,?,? WHERE ${writerLive}
           AND (SELECT COUNT(*) FROM questions d WHERE d.owner_account_id=? AND d.status='draft')<${QA_DRAFT_LIMIT}
           RETURNING ${QUESTION_COLUMNS}`,
        )
        .bind(
          crypto.randomUUID(),
          p.accountId,
          f.title,
          f.body,
          JSON.stringify(f.tags),
          f.aiLevel,
          p.nowMs,
          p.nowMs,
          p.nowMs,
          ...writerBindings(p),
          p.accountId,
        )
        .first<QuestionRow>();
      const draft = row ? ownQuestion(row) : null;
      if (draft) return { ok: true, value: draft };
      const full = await this.db
        .prepare(
          `SELECT COUNT(*) n FROM questions WHERE owner_account_id=? AND status='draft' AND ${writerLive}`,
        )
        .bind(p.accountId, ...writerBindings(p))
        .first<{ n: number }>();
      return full && full.n >= QA_DRAFT_LIMIT ? { ok: false, reason: 'draft_limit' } : unavailable;
    } catch {
      return unavailable;
    }
  }

  /** 本人の質問を直す（下書きも公開中も。公開中なら公開したまま）。版が違えば version_conflict。 */
  async updateQuestion(
    request: Request,
    id: unknown,
    input: unknown,
  ): Promise<WriteResult<OwnQuestionDraft>> {
    const f = questionFields(input, ['expectedVersion']);
    const expectedVersion = (input as Record<string, unknown> | null)?.expectedVersion;
    if (!f || !uuid(id) || !version(expectedVersion)) return unavailable;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return unavailable;
      const row = await this.db
        .prepare(
          `UPDATE questions SET title=?,body=?,tags_json=?,ai_level=?,version=version+1,updated_at_ms=MAX(updated_at_ms,?) WHERE id=? AND owner_account_id=? AND version=? AND status IN ('draft','published') AND (status='draft' OR length(?)>0) AND ${writerLive} RETURNING ${QUESTION_COLUMNS}`,
        )
        .bind(
          f.title,
          f.body,
          JSON.stringify(f.tags),
          f.aiLevel,
          p.nowMs,
          id,
          p.accountId,
          expectedVersion,
          f.body,
          ...writerBindings(p),
        )
        .first<QuestionRow>();
      const draft = row ? ownQuestion(row) : null;
      if (draft) return { ok: true, value: draft };
      const current = await this.db
        .prepare(
          `SELECT version,status FROM questions WHERE id=? AND owner_account_id=? AND status IN ('draft','published') AND ${live}`,
        )
        .bind(id, p.accountId, ...bindings(p))
        .first<{ version: number; status: string }>();
      if (current && current.version !== expectedVersion)
        return { ok: false, reason: 'version_conflict' };
      if (current && current.status === 'published' && !f.body)
        return { ok: false, reason: 'empty_body' };
      return unavailable;
    } catch {
      return unavailable;
    }
  }

  /** 初めての公開（本人の操作だけ）。公開プロフィールが要る。頻度の上限に当たれば limited。 */
  async publishQuestion(
    request: Request,
    id: unknown,
    input: unknown,
  ): Promise<WriteResult<{ id: string }>> {
    const v = plainObject(input, ['expectedVersion', 'confirmPublic']);
    if (!uuid(id) || !v || !version(v.expectedVersion) || v.confirmPublic !== true)
      return unavailable;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return unavailable;
      const row = await this.db
        .prepare(
          `WITH writer AS MATERIALIZED(SELECT m.public_profile_id FROM account_public_profiles m JOIN public_profiles cp ON cp.id=m.public_profile_id WHERE m.owner_account_id=? AND ${commenterProfile})
           UPDATE questions SET status='published',public_profile_id=(SELECT public_profile_id FROM writer),published_at_ms=?,updated_at_ms=MAX(updated_at_ms,?),status_changed_at_ms=? WHERE id=? AND owner_account_id=? AND status='draft' AND version=? AND length(trim(body))>0 AND EXISTS(SELECT 1 FROM writer) AND ${writerLive}
           AND (SELECT COUNT(*) FROM questions r WHERE r.owner_account_id=? AND r.published_at_ms>?)<${QUESTION_BURST.count}
           AND (SELECT COUNT(*) FROM questions r WHERE r.owner_account_id=? AND r.published_at_ms>?)<${QUESTION_DAILY.count}
           RETURNING id`,
        )
        .bind(
          p.accountId,
          p.nowMs,
          p.nowMs,
          p.nowMs,
          id,
          p.accountId,
          v.expectedVersion,
          ...writerBindings(p),
          p.accountId,
          p.nowMs - QUESTION_BURST.windowMs,
          p.accountId,
          p.nowMs - QUESTION_DAILY.windowMs,
        )
        .first<{ id: string }>();
      if (row && uuid(row.id)) return { ok: true, value: { id: row.id } };
      return this.publishFailure(p, 'questions', id, v.expectedVersion as number);
    } catch {
      return unavailable;
    }
  }

  private async publishFailure(
    p: SessionStorageProof,
    table: 'questions' | 'answers',
    id: string,
    expected: number,
  ): Promise<WriteResult<never>> {
    const [burst, daily] =
      table === 'questions' ? [QUESTION_BURST, QUESTION_DAILY] : [ANSWER_BURST, ANSWER_DAILY];
    const state = await this.db
      .prepare(
        `SELECT (SELECT version FROM ${table} WHERE id=? AND owner_account_id=? AND status='draft') version,
         (SELECT length(trim(body)) FROM ${table} WHERE id=? AND owner_account_id=? AND status='draft') body_length,
         EXISTS(SELECT 1 FROM account_public_profiles m JOIN public_profiles cp ON cp.id=m.public_profile_id WHERE m.owner_account_id=? AND ${commenterProfile}) profile,
         (SELECT COUNT(*) FROM ${table} r WHERE r.owner_account_id=? AND r.published_at_ms>?) burst,
         (SELECT COUNT(*) FROM ${table} r WHERE r.owner_account_id=? AND r.published_at_ms>?) daily
         FROM (SELECT 1) WHERE ${writerLive}`,
      )
      .bind(
        id,
        p.accountId,
        id,
        p.accountId,
        p.accountId,
        p.accountId,
        p.nowMs - burst.windowMs,
        p.accountId,
        p.nowMs - daily.windowMs,
        ...writerBindings(p),
      )
      .first<{
        version: number | null;
        body_length: number | null;
        profile: number;
        burst: number;
        daily: number;
      }>();
    if (!state || state.version === null) return unavailable;
    if (state.version !== expected) return { ok: false, reason: 'version_conflict' };
    if (!state.body_length) return { ok: false, reason: 'empty_body' };
    if (!state.profile) return { ok: false, reason: 'profile_required' };
    if (state.burst >= burst.count || state.daily >= daily.count)
      return { ok: false, reason: 'limited' };
    return unavailable;
  }

  /**
   * 本人が消す。下書きは行ごと消し、公開したことのあるものは本文を空にして deleted にする（戻らない）。
   * 質問を消すと、ついていた回答も公開の読み取りから外れる（質問が公開中でなくなるため）。卒業後もできる。
   */
  async removeQuestion(request: Request, id: unknown): Promise<boolean> {
    if (request.method !== 'DELETE' || !uuid(id)) return false;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return false;
      const [drafted, published] = await this.db.batch([
        this.db
          .prepare(
            `DELETE FROM questions WHERE id=? AND owner_account_id=? AND status='draft' AND ${live} RETURNING id`,
          )
          .bind(id, p.accountId, ...bindings(p)),
        this.db
          .prepare(
            `UPDATE questions SET status='deleted',title='',body='',tags_json='[]',accepted_answer_id=NULL,accepted_at_ms=NULL,updated_at_ms=MAX(updated_at_ms,?),status_changed_at_ms=MAX(status_changed_at_ms,?) WHERE id=? AND owner_account_id=? AND status IN ('published','hidden_by_reports','hidden_by_operator') AND ${live} RETURNING id`,
          )
          .bind(p.nowMs, p.nowMs, id, p.accountId, ...bindings(p)),
      ]);
      return drafted.results.length + published.results.length > 0;
    } catch {
      return false;
    }
  }

  // ---- 回答 ----

  /** 公開中の質問に、回答の下書きを作る（1つの質問に1人1つ）。 */
  async createAnswer(
    request: Request,
    questionId: unknown,
    input: unknown,
  ): Promise<WriteResult<OwnAnswerDraft>> {
    const f = answerFields(input);
    if (!f || !uuid(questionId)) return unavailable;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return unavailable;
      const id = crypto.randomUUID();
      const inserted = await this.db
        .prepare(
          `INSERT INTO answers(id,question_id,owner_account_id,body,ai_level,by_agent,status,version,created_at_ms,updated_at_ms,status_changed_at_ms) SELECT ?,q.id,?,?,?,0,'draft',1,?,?,? FROM questions q WHERE q.id=? AND ${publicQuestionSql} AND ${writerLive}
           AND NOT EXISTS(SELECT 1 FROM answers e WHERE e.question_id=q.id AND e.owner_account_id=? AND e.status<>'deleted')
           AND (SELECT COUNT(*) FROM answers d WHERE d.owner_account_id=? AND d.status='draft')<${QA_DRAFT_LIMIT}
           RETURNING id`,
        )
        .bind(
          id,
          p.accountId,
          f.body,
          f.aiLevel,
          p.nowMs,
          p.nowMs,
          p.nowMs,
          questionId,
          ...writerBindings(p),
          p.accountId,
          p.accountId,
        )
        .first<{ id: string }>();
      if (inserted) {
        const row = await this.db
          .prepare(
            `SELECT ${ANSWER_COLUMNS} FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.id=? AND x.owner_account_id=? AND ${live}`,
          )
          .bind(inserted.id, p.accountId, ...bindings(p))
          .first<AnswerRow>();
        const draft = row ? ownAnswer(row) : null;
        return draft ? { ok: true, value: draft } : unavailable;
      }
      const state = await this.db
        .prepare(
          `SELECT EXISTS(SELECT 1 FROM questions q WHERE q.id=? AND ${publicQuestionSql}) open,EXISTS(SELECT 1 FROM answers e WHERE e.question_id=? AND e.owner_account_id=? AND e.status<>'deleted') answered FROM (SELECT 1) WHERE ${writerLive}`,
        )
        .bind(questionId, questionId, p.accountId, ...writerBindings(p))
        .first<{ open: number; answered: number }>();
      if (!state?.open) return unavailable;
      if (state.answered) return { ok: false, reason: 'already_answered' };
      return { ok: false, reason: 'draft_limit' };
    } catch {
      return unavailable;
    }
  }

  async updateAnswer(
    request: Request,
    id: unknown,
    input: unknown,
  ): Promise<WriteResult<OwnAnswerDraft>> {
    const f = answerFields(input, ['expectedVersion']);
    const expectedVersion = (input as Record<string, unknown> | null)?.expectedVersion;
    if (!f || !uuid(id) || !version(expectedVersion)) return unavailable;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return unavailable;
      const updated = await this.db
        .prepare(
          `UPDATE answers SET body=?,ai_level=?,version=version+1,updated_at_ms=MAX(updated_at_ms,?) WHERE id=? AND owner_account_id=? AND version=? AND status IN ('draft','published') AND ${writerLive} RETURNING id`,
        )
        .bind(f.body, f.aiLevel, p.nowMs, id, p.accountId, expectedVersion, ...writerBindings(p))
        .first<{ id: string }>();
      const row = await this.db
        .prepare(
          `SELECT ${ANSWER_COLUMNS} FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.id=? AND x.owner_account_id=? AND x.status IN ('draft','published') AND ${live}`,
        )
        .bind(id, p.accountId, ...bindings(p))
        .first<AnswerRow>();
      if (updated) {
        const draft = row ? ownAnswer(row) : null;
        return draft ? { ok: true, value: draft } : unavailable;
      }
      if (row && row.version !== expectedVersion) return { ok: false, reason: 'version_conflict' };
      return unavailable;
    } catch {
      return unavailable;
    }
  }

  async publishAnswer(
    request: Request,
    id: unknown,
    input: unknown,
  ): Promise<WriteResult<{ id: string; questionId: string }>> {
    const v = plainObject(input, ['expectedVersion', 'confirmPublic']);
    if (!uuid(id) || !v || !version(v.expectedVersion) || v.confirmPublic !== true)
      return unavailable;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return unavailable;
      const row = await this.db
        .prepare(
          `WITH writer AS MATERIALIZED(SELECT m.public_profile_id FROM account_public_profiles m JOIN public_profiles cp ON cp.id=m.public_profile_id WHERE m.owner_account_id=? AND ${commenterProfile})
           UPDATE answers SET status='published',public_profile_id=(SELECT public_profile_id FROM writer),published_at_ms=?,updated_at_ms=MAX(updated_at_ms,?),status_changed_at_ms=? WHERE id=? AND owner_account_id=? AND status='draft' AND version=? AND EXISTS(SELECT 1 FROM writer) AND EXISTS(SELECT 1 FROM questions q WHERE q.id=answers.question_id AND ${publicQuestionSql}) AND ${writerLive}
           AND (SELECT COUNT(*) FROM answers r WHERE r.owner_account_id=? AND r.published_at_ms>?)<${ANSWER_BURST.count}
           AND (SELECT COUNT(*) FROM answers r WHERE r.owner_account_id=? AND r.published_at_ms>?)<${ANSWER_DAILY.count}
           RETURNING id,question_id`,
        )
        .bind(
          p.accountId,
          p.nowMs,
          p.nowMs,
          p.nowMs,
          id,
          p.accountId,
          v.expectedVersion,
          ...writerBindings(p),
          p.accountId,
          p.nowMs - ANSWER_BURST.windowMs,
          p.accountId,
          p.nowMs - ANSWER_DAILY.windowMs,
        )
        .first<{ id: string; question_id: string }>();
      if (row && uuid(row.id) && uuid(row.question_id))
        return { ok: true, value: { id: row.id, questionId: row.question_id } };
      return this.publishFailure(p, 'answers', id, v.expectedVersion as number);
    } catch {
      return unavailable;
    }
  }

  async removeAnswer(request: Request, id: unknown): Promise<boolean> {
    if (request.method !== 'DELETE' || !uuid(id)) return false;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return false;
      const [drafted, published] = await this.db.batch([
        this.db
          .prepare(
            `DELETE FROM answers WHERE id=? AND owner_account_id=? AND status='draft' AND ${live} RETURNING id`,
          )
          .bind(id, p.accountId, ...bindings(p)),
        this.db
          .prepare(
            `UPDATE answers SET status='deleted',body='',updated_at_ms=MAX(updated_at_ms,?),status_changed_at_ms=MAX(status_changed_at_ms,?) WHERE id=? AND owner_account_id=? AND status IN ('published','hidden_by_reports','hidden_by_operator') AND ${live} RETURNING id`,
          )
          .bind(p.nowMs, p.nowMs, id, p.accountId, ...bindings(p)),
      ]);
      return drafted.results.length + published.results.length > 0;
    } catch {
      return false;
    }
  }

  /** 回答への投票：1（上）・-1（下）・0（取り消し）。在籍中の学生が、他人の公開中の回答に1票。 */
  async vote(
    request: Request,
    answerId: unknown,
    input: unknown,
  ): Promise<{ score: number; mine: 1 | -1 | 0 } | null> {
    const v = plainObject(input, ['value']);
    if (!uuid(answerId) || !v || (v.value !== 1 && v.value !== -1 && v.value !== 0)) return null;
    const value = v.value as 1 | -1 | 0;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const target = `EXISTS(SELECT 1 FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.id=? AND x.status='published' AND x.owner_account_id<>? AND ${publicQuestionSql})`;
      const changed =
        value === 0
          ? await this.db
              .prepare(
                `DELETE FROM answer_votes WHERE answer_id=? AND voter_account_id=? AND ${live} RETURNING answer_id`,
              )
              .bind(answerId, p.accountId, ...bindings(p))
              .first()
          : await this.db
              .prepare(
                `INSERT INTO answer_votes(answer_id,voter_account_id,value,updated_at_ms) SELECT ?,?,?,? WHERE ${target} AND ${writerLive} ON CONFLICT(answer_id,voter_account_id) DO UPDATE SET value=excluded.value,updated_at_ms=MAX(answer_votes.updated_at_ms,excluded.updated_at_ms) RETURNING answer_id`,
              )
              .bind(
                answerId,
                p.accountId,
                value,
                p.nowMs,
                answerId,
                p.accountId,
                ...writerBindings(p),
              )
              .first();
      // 取り消しは片付けなので卒業後もでき、もともと票が無くても成功として返す（同じ結果になるため）。
      // 投票は参加なので、対象（公開中の他人の回答）と在籍の確かめに通ったときだけ。
      if (!changed && value !== 0) return null;
      // 点数は、公開中の回答のものだけを返す（取り消しの後も同じ）。
      const score = await this.db
        .prepare(
          `SELECT COALESCE((SELECT SUM(v.value) FROM answer_votes v WHERE v.answer_id=x.id),0) score FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.id=? AND x.status='published' AND ${publicQuestionSql} AND ${live}`,
        )
        .bind(answerId, ...bindings(p))
        .first<{ score: number }>();
      // 隠れた・消えた回答の票を取り消したときは、点数を出さずに取り消しが通ったことだけを返す（#379 の指摘 1）。
      if (!score && value === 0 && changed) return { score: 0, mine: 0 };
      return score && Number.isSafeInteger(score.score)
        ? { score: score.score, mine: value }
        : null;
    } catch {
      return null;
    }
  }

  /** 質問者がベストアンサーを選ぶ・選び直す・外す（answerId: null）。卒業後もできる。 */
  async accept(
    request: Request,
    questionId: unknown,
    input: unknown,
  ): Promise<{ acceptedAnswerId: string | null } | null> {
    const v = plainObject(input, ['answerId']);
    if (!uuid(questionId) || !v || (v.answerId !== null && !uuid(v.answerId))) return null;
    const answerId = v.answerId as string | null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const row = await this.db
        .prepare(
          `UPDATE questions SET accepted_answer_id=?,accepted_at_ms=CASE WHEN ? IS NULL THEN NULL ELSE ? END WHERE id=? AND owner_account_id=? AND ${publicQuestionSql.replaceAll('q.', 'questions.')} AND (? IS NULL OR EXISTS(SELECT 1 FROM answers x WHERE x.id=? AND x.question_id=questions.id AND x.status='published')) AND ${live} RETURNING accepted_answer_id`,
        )
        .bind(
          answerId,
          answerId,
          p.nowMs,
          questionId,
          p.accountId,
          answerId,
          answerId,
          ...bindings(p),
        )
        .first<{ accepted_answer_id: string | null }>();
      return row ? { acceptedAnswerId: row.accepted_answer_id } : null;
    } catch {
      return null;
    }
  }

  /** 通報：在籍中の学生が、他人の公開中の質問・回答を、決まった理由で1回。3 人そろうと自動で隠れる。 */
  async report(
    request: Request,
    kind: unknown,
    id: unknown,
    input: unknown,
  ): Promise<{ received: true } | null> {
    const v = plainObject(input, ['reason']);
    if (
      (kind !== 'question' && kind !== 'answer') ||
      !uuid(id) ||
      !v ||
      !(COMMENT_REPORT_REASONS as readonly unknown[]).includes(v.reason)
    )
      return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const source =
        kind === 'question'
          ? `SELECT q.id target_id,q.title||char(10)||q.body body FROM questions q WHERE q.id=? AND ${publicQuestionSql} AND q.owner_account_id<>?`
          : `SELECT x.id target_id,x.body body FROM answers x JOIN questions q ON q.id=x.question_id WHERE x.id=? AND x.status='published' AND ${publicQuestionSql} AND x.owner_account_id<>?`;
      const row = await this.db
        .prepare(
          `INSERT INTO qa_reports(id,target_kind,target_id,reporter_account_id,reason,body,created_at_ms) SELECT ?,?,s.target_id,?,?,s.body,? FROM (${source}) s WHERE ${writerLive} ON CONFLICT(target_kind,target_id,reporter_account_id) DO UPDATE SET id=qa_reports.id RETURNING id`,
        )
        .bind(
          crypto.randomUUID(),
          kind,
          p.accountId,
          v.reason as QaReportReason,
          p.nowMs,
          id,
          p.accountId,
          ...writerBindings(p),
        )
        .first();
      return row ? { received: true } : null;
    } catch {
      return null;
    }
  }

  /** ベルの印：自分の質問への他人の回答と、自分の回答がベストアンサーに選ばれたこと（新しい順に 20 件）。 */
  async notices(request: Request): Promise<QaNotice[] | null> {
    if (request.method !== 'GET') return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const rows = await this.db
        .prepare(
          `WITH ${commentersCte} SELECT * FROM (
            SELECT 'answer' kind,x.id answer_id,q.id question_id,q.title,cp.display_name,x.published_at_ms at FROM answers x JOIN questions q ON q.id=x.question_id JOIN commenters cp ON cp.author_id=x.public_profile_id WHERE q.owner_account_id=? AND x.owner_account_id<>? AND x.status='published' AND ${publicQuestionSql}
            UNION ALL
            SELECT 'accepted' kind,x.id answer_id,q.id question_id,q.title,cp.display_name,q.accepted_at_ms at FROM questions q JOIN answers x ON x.id=q.accepted_answer_id AND x.question_id=q.id JOIN commenters cp ON cp.author_id=q.public_profile_id WHERE x.owner_account_id=? AND q.owner_account_id<>? AND x.status='published' AND q.accepted_at_ms IS NOT NULL AND ${publicQuestionSql}
          ) n WHERE n.at<=? AND EXISTS(SELECT 1 FROM (SELECT 1) WHERE ${live}) ORDER BY n.at DESC,n.answer_id ASC LIMIT ${NOTICE_LIMIT}`,
        )
        .bind(p.accountId, p.accountId, p.accountId, p.accountId, p.nowMs, ...bindings(p))
        .all<{
          kind: string;
          answer_id: string;
          question_id: string;
          title: string;
          display_name: string;
          at: number;
        }>();
      const out: QaNotice[] = [];
      for (const r of rows.results) {
        if (
          (r.kind !== 'answer' && r.kind !== 'accepted') ||
          !uuid(r.answer_id) ||
          !uuid(r.question_id) ||
          typeof r.title !== 'string' ||
          typeof r.display_name !== 'string' ||
          !moment(r.at)
        )
          return null;
        out.push({
          id: r.kind + ':' + r.answer_id,
          kind: r.kind,
          questionId: r.question_id,
          answerId: r.answer_id,
          title: r.title.slice(0, 200),
          authorName: r.display_name.slice(0, 80),
          createdAt: r.at,
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  // ---- 運営 ----

  private async operator(request: Request) {
    if (!this.operators.length) return null;
    const p = await this.sessions.storageAuthorization(request);
    return p && this.operators.includes(p.accountId) ? p : null;
  }

  /** 運営：通報のある質問・回答（新しい通報の順に 30 件）。本文は今の本文、消されていれば通報時の写し。 */
  async queue(request: Request): Promise<QaModerationCase[] | null> {
    if (request.method !== 'GET') return null;
    try {
      const p = await this.operator(request);
      if (!p) return null;
      const rows = await this.db
        .prepare(
          `WITH targets AS (SELECT r.target_kind,r.target_id,COUNT(*) report_count,MAX(r.created_at_ms) latest,(SELECT json_group_object(reason,n) FROM (SELECT r2.reason,COUNT(*) n FROM qa_reports r2 WHERE r2.target_kind=r.target_kind AND r2.target_id=r.target_id GROUP BY r2.reason)) reasons,(SELECT r3.body FROM qa_reports r3 WHERE r3.target_kind=r.target_kind AND r3.target_id=r.target_id ORDER BY r3.created_at_ms DESC LIMIT 1) snapshot FROM qa_reports r GROUP BY r.target_kind,r.target_id)
           SELECT t.*,COALESCE(q.id,x.question_id) question_id,COALESCE(q.title,qx.title,'') title,CASE WHEN t.target_kind='question' THEN q.status ELSE x.status END status,CASE WHEN t.target_kind='question' THEN q.title||char(10)||q.body ELSE x.body END body
           FROM targets t LEFT JOIN questions q ON t.target_kind='question' AND q.id=t.target_id LEFT JOIN answers x ON t.target_kind='answer' AND x.id=t.target_id LEFT JOIN questions qx ON qx.id=x.question_id
           WHERE EXISTS(SELECT 1 FROM (SELECT 1) WHERE ${live}) ORDER BY t.latest DESC,t.target_id ASC LIMIT ${QUEUE_LIMIT}`,
        )
        .bind(...bindings(p))
        .all<{
          target_kind: string;
          target_id: string;
          question_id: string | null;
          title: string;
          status: string | null;
          body: string | null;
          snapshot: string | null;
          report_count: number;
          reasons: string;
          latest: number;
        }>();
      const statuses = ['published', 'hidden_by_reports', 'hidden_by_operator', 'deleted', 'draft'];
      const out: QaModerationCase[] = [];
      for (const r of rows.results) {
        let reasons: unknown;
        try {
          reasons = JSON.parse(r.reasons);
        } catch {
          return null;
        }
        if (
          (r.target_kind !== 'question' && r.target_kind !== 'answer') ||
          !uuid(r.target_id) ||
          !uuid(r.question_id) ||
          !r.status ||
          !statuses.includes(r.status) ||
          !Number.isSafeInteger(r.report_count) ||
          !moment(r.latest) ||
          !reasons ||
          typeof reasons !== 'object' ||
          !Object.entries(reasons).every(
            ([k, n]) =>
              (COMMENT_REPORT_REASONS as readonly string[]).includes(k) && Number.isSafeInteger(n),
          )
        )
          continue;
        out.push({
          kind: r.target_kind,
          id: r.target_id,
          questionId: r.question_id,
          title: (r.title ?? '').slice(0, 200),
          body: (r.status === 'deleted' ? (r.snapshot ?? '') : (r.body ?? '')).slice(
            0,
            QA_BODY_MAX + 200,
          ),
          status: r.status as QaModerationCase['status'],
          reportCount: r.report_count,
          reasons: reasons as QaModerationCase['reasons'],
          latestReportAt: r.latest,
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  /** 運営：隠す（hidden_by_operator）か、戻す（published）。通報のあるものだけ。本人が消したものには触れない。 */
  async decide(
    request: Request,
    kind: unknown,
    id: unknown,
    input: unknown,
  ): Promise<{ status: 'published' | 'hidden_by_operator' } | null> {
    const v = plainObject(input, ['action']);
    if (
      (kind !== 'question' && kind !== 'answer') ||
      !uuid(id) ||
      !v ||
      (v.action !== 'hide' && v.action !== 'restore')
    )
      return null;
    const next = v.action === 'hide' ? 'hidden_by_operator' : 'published';
    const table = kind === 'question' ? 'questions' : 'answers';
    try {
      const p = await this.operator(request);
      if (!p) return null;
      const row = await this.db
        .prepare(
          `UPDATE ${table} SET status=?,status_changed_at_ms=MAX(status_changed_at_ms,?) WHERE id=? AND status IN ('published','hidden_by_reports','hidden_by_operator') AND status<>? AND EXISTS(SELECT 1 FROM qa_reports r WHERE r.target_kind=? AND r.target_id=${table}.id) AND ${live} RETURNING status`,
        )
        .bind(next, p.nowMs, id, next, kind, ...bindings(p))
        .first<{ status: string }>();
      return row ? { status: next } : null;
    } catch {
      return null;
    }
  }
}
