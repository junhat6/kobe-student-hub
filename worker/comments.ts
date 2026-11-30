import {
  liveStudentSessionSql as writerLive,
  liveStudentSessionBindings as writerBindings,
} from './auth/student-participation';
import { liveSessionSql as live, liveSessionBindings as bindings } from './auth/session-guard';
import { SessionStore } from './auth/sessions';
import { publicArticleSqlBounds, publicProfileSqlBounds } from './publication';
import {
  COMMENT_MAX_CHARS,
  COMMENT_REPORT_REASONS,
  type CommentModerationCase,
  type CommentModerationStatus,
  type CommentNotice,
  type CommentReportReason,
  type CommentTargetKind,
  type PublicComment,
  type PublicCommentAuthor,
  type PublicComments,
  type ViewerComments,
} from '../src/comment-types';

// コメント（DECISIONS 2026-11-29「記事へのコメント」）。対象は種類＋ID で持ち、対象ごとの違い
// （公開か・書き手は誰か・題）は TARGETS の SQL 断片だけに置く。Q&A を足すときはここに1つ足す。
// 書く（投稿・通報）は在籍中の学生（student）、読む・消す・隠すは卒業後も本人ができる（base）。

const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const slug = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v);

/** 頻度の上限：10 分に 5 件、24 時間に 30 件（1アカウント、全対象の合計）。1つの対象には 200 件まで（一覧の上限と同じ。#367 の指摘2）。 */
export const COMMENT_BURST = { count: 5, windowMs: 10 * 60 * 1000 } as const;
export const COMMENT_DAILY = { count: 30, windowMs: 24 * 60 * 60 * 1000 } as const;
export const COMMENT_TARGET_LIMIT = 200;
/** 公開の一覧で返す上限（返信を含む）。 */
const LIST_LIMIT = 200;
const NOTICE_LIMIT = 20;
const QUEUE_LIMIT = 30;

/** 公開中の質問（別名 q）。worker/questions.ts の公開の読み取りと同じ条件（書き手の公開プロフィールつき）。 */
const publicQuestionBounds = `q.status='published' AND length(trim(q.title))>0 AND length(trim(q.body))>0 AND q.public_profile_id IS NOT NULL`;
interface Target {
  /** 公開中の対象（target_id・title・link_id＝画面で開く対象）。one なら `?` 1つで1件に絞る。中の別名は c・p・publication。 */
  publicSql(one: boolean): string;
  /** `?`（アカウント ID）が書き手の対象（target_id）。 */
  ownedSql: string;
  /** 公開かどうかを問わない題（運営画面用、target_id・title・link_id）。 */
  titleSql: string;
}
const TARGETS: Record<CommentTargetKind, Target> = {
  article: {
    publicSql: (one) =>
      `SELECT c.id target_id,SUBSTR(c.title,1,200) title,c.id link_id FROM content c JOIN article_publications publication ON publication.content_id=c.id AND publication.public_profile_id=c.author_id JOIN public_profiles p ON p.id=c.author_id WHERE ${one ? 'c.id=? AND ' : ''}${publicArticleSqlBounds}`,
    ownedSql: `SELECT content_id target_id FROM article_publications WHERE owner_account_id=?`,
    titleSql: `SELECT id target_id,SUBSTR(title,1,200) title,id link_id FROM content WHERE kind='article'`,
  },
  // Q&A（DECISIONS 2026-11-30）：公開中の質問と、公開中の質問についた公開中の回答。link_id は画面で開く質問。
  question: {
    publicSql: (one) =>
      `SELECT q.id target_id,SUBSTR(q.title,1,200) title,q.id link_id FROM questions q WHERE ${one ? 'q.id=? AND ' : ''}${publicQuestionBounds}`,
    ownedSql: `SELECT id target_id FROM questions WHERE owner_account_id=?`,
    titleSql: `SELECT id target_id,SUBSTR(title,1,200) title,id link_id FROM questions`,
  },
  answer: {
    publicSql: (one) =>
      `SELECT x.id target_id,SUBSTR(q.title,1,200) title,q.id link_id FROM answers x JOIN questions q ON q.id=x.question_id WHERE ${one ? 'x.id=? AND ' : ''}x.status='published' AND ${publicQuestionBounds}`,
    ownedSql: `SELECT id target_id FROM answers WHERE owner_account_id=?`,
    titleSql: `SELECT x.id target_id,SUBSTR(q.title,1,200) title,q.id link_id FROM answers x JOIN questions q ON q.id=x.question_id`,
  },
};
const KINDS = Object.keys(TARGETS) as CommentTargetKind[];
const target = (kind: unknown): Target | null =>
  typeof kind === 'string' && Object.hasOwn(TARGETS, kind)
    ? TARGETS[kind as CommentTargetKind]
    : null;
// D1 は式の深さを 100 までに制限する。公開範囲の長い条件は MATERIALIZED の CTE に置き、名前で参照する。
const union = (pick: (t: Target) => string) =>
  KINDS.map((k) => `SELECT '${k}' target_kind,* FROM (${pick(TARGETS[k])})`).join(' UNION ALL ');
const publicTargetsCte = `public_targets AS MATERIALIZED(${union((t) => t.publicSql(false))})`;
/** `?` を KINDS の数だけ取る（どれもアカウント ID）。 */
const ownedTargetsCte = `owned_targets AS MATERIALIZED(${union((t) => t.ownedSql)})`;
const titlesCte = `target_titles AS MATERIALIZED(${union((t) => t.titleSql)})`;

/** コメントした人の公開プロフィール（別名 cp）。作者カードと同じ範囲で、ID が身元の値でないもの。 */
export const commenterProfile = `${publicProfileSqlBounds.replaceAll('p.', 'cp.')} AND NOT EXISTS(SELECT 1 FROM private_accounts identity WHERE identity.id=cp.id OR identity.google_subject=cp.id)`;
export const commentersCte = `commenters AS MATERIALIZED(SELECT cp.id author_id,cp.display_name,cp.department,cp.year_label,cp.initials FROM public_profiles cp WHERE ${commenterProfile})`;
export const commenterColumns =
  'cp.author_id,cp.display_name,cp.department,cp.year_label,cp.initials';

/**
 * 本文：改行は LF にそろえ、前後の空白を落とす。タブと改行以外の制御文字、孤立したサロゲート、
 * 1000 字を超えるもの、空のものは受け取らない。Markdown や HTML としては扱わない（画面はテキストで出す）。
 */
export function commentBody(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > COMMENT_MAX_CHARS * 4) return null;
  const body = value.replace(/\r\n?/g, '\n').trim();
  if (
    !body ||
    Array.from(body).length > COMMENT_MAX_CHARS ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(
      body,
    ) ||
    new TextDecoder().decode(new TextEncoder().encode(body)) !== body ||
    new TextEncoder().encode(body).length > COMMENT_MAX_CHARS * 4
  )
    return null;
  return body;
}

function plainObject(v: unknown, keys: string[], optional: string[] = []) {
  if (!v || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return null;
  const own = Reflect.ownKeys(v);
  if (!keys.every((k) => own.includes(k))) return null;
  if (!own.every((k) => typeof k === 'string' && (keys.includes(k) || optional.includes(k))))
    return null;
  return v as Record<string, unknown>;
}

export type ListRow = {
  id: string;
  parent_id: string | null;
  body: string;
  status: string;
  created_at_ms: number;
  author_id: string | null;
  display_name: string | null;
  department: string | null;
  year_label: string | null;
  initials: string | null;
};
const chars = (v: unknown, n: number): v is string =>
  typeof v === 'string' && Array.from(v).length <= n && !v.includes('\0');
export function author(r: ListRow): PublicCommentAuthor | null {
  if (
    !slug(r.author_id) ||
    !chars(r.display_name, 80) ||
    !r.display_name.trim() ||
    !chars(r.department, 80) ||
    !chars(r.year_label, 32) ||
    !chars(r.initials, 8)
  )
    return null;
  return {
    id: r.author_id,
    name: r.display_name,
    department: r.department,
    year: r.year_label,
    initials: r.initials,
  };
}
const moment = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 253402300799999;

/**
 * 公開の形に組み立てる：表示中のコメントと、表示中の返信が残る消したコメント（本文・作者なし）。
 * 親が出ない返信は出さない（隠した親の下の返信も一緒に隠れる）。
 */
function assemble(rows: ListRow[]): PublicComment[] | null {
  const shown = new Map<string, PublicComment>();
  for (const r of rows) {
    if (!uuid(r.id) || !moment(r.created_at_ms)) return null;
    if (r.parent_id !== null && !uuid(r.parent_id)) return null;
    if (r.status !== 'visible') continue;
    const a = author(r);
    const body = commentBody(r.body);
    if (!a || body === null || body !== r.body) continue;
    shown.set(r.id, {
      id: r.id,
      parentId: r.parent_id,
      body,
      createdAt: r.created_at_ms,
      author: a,
    });
  }
  const repliedTo = new Set(
    [...shown.values()].flatMap((c) => (!c.deleted && c.parentId ? [c.parentId] : [])),
  );
  // スレッドの順：親を時刻順に並べ、それぞれの直後にその返信を時刻順に置く。
  const out: PublicComment[] = [];
  for (const r of rows) {
    if (r.parent_id !== null) continue;
    const c = shown.get(r.id);
    if (c) out.push(c);
    else if (r.status === 'deleted' && repliedTo.has(r.id))
      out.push({ id: r.id, parentId: null, deleted: true, createdAt: r.created_at_ms });
    else continue;
    for (const reply of rows) {
      const shownReply = reply.parent_id === r.id ? shown.get(reply.id) : undefined;
      if (shownReply) out.push(shownReply);
    }
  }
  return out;
}

export type PostResult =
  | { ok: true; comment: Extract<PublicComment, { deleted?: undefined }> }
  | { ok: false; reason: 'limited' | 'unavailable' };

/** コメントの投稿・返信・削除・書き手の非表示・通報・運営の判断と、書き手に届く印。 */
export class CommentStore {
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

  /** 誰でも読める一覧。対象が公開中でなければ null。 */
  async readPublic(kind: unknown, targetId: unknown): Promise<PublicComments | null> {
    const t = target(kind);
    if (!t || !uuid(targetId)) return null;
    try {
      const published = await this.db
        .prepare(`SELECT 1 ok FROM (${t.publicSql(true)})`)
        .bind(targetId)
        .first<{ ok: number }>();
      if (!published) return null;
      const rows = await this.db
        .prepare(
          `WITH ${commentersCte} SELECT cm.id,cm.parent_id,cm.body,cm.status,cm.created_at_ms,${commenterColumns} FROM comments cm LEFT JOIN commenters cp ON cp.author_id=cm.public_profile_id WHERE cm.target_kind=? AND cm.target_id=? AND cm.status IN ('visible','deleted') ORDER BY cm.created_at_ms ASC,cm.id ASC LIMIT ${LIST_LIMIT}`,
        )
        .bind(kind, targetId)
        .all<ListRow>();
      const comments = assemble(rows.results);
      return comments ? { comments } : null;
    } catch {
      return null;
    }
  }

  /** ログインした読み手の一覧：公開の一覧に、自分のもの・通報済み・書き手が隠したもの（書き手にだけ）を足す。 */
  async readViewer(
    request: Request,
    kind: unknown,
    targetId: unknown,
  ): Promise<ViewerComments | null> {
    const t = target(kind);
    if (request.method !== 'GET' || !t || !uuid(targetId)) return null;
    try {
      const base = await this.readPublic(kind, targetId);
      if (!base) return null;
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const owner = await this.db
        .prepare(
          `WITH owned AS MATERIALIZED(${t.ownedSql}) SELECT EXISTS(SELECT 1 FROM owned WHERE target_id=?) owner FROM (SELECT 1 WHERE ${live}) auth`,
        )
        .bind(p.accountId, targetId, ...bindings(p))
        .first<{ owner: number }>();
      if (!owner) return null;
      const rows = await this.db
        .prepare(
          `WITH ${commentersCte} SELECT cm.id,cm.parent_id,cm.body,cm.status,cm.created_at_ms,${commenterColumns},cm.author_account_id=? mine,EXISTS(SELECT 1 FROM comment_reports r WHERE r.comment_id=cm.id AND r.reporter_account_id=?) reported FROM comments cm LEFT JOIN commenters cp ON cp.author_id=cm.public_profile_id WHERE cm.target_kind=? AND cm.target_id=? AND cm.status IN ('visible','hidden_by_owner') AND ${live} ORDER BY cm.created_at_ms ASC,cm.id ASC LIMIT ${LIST_LIMIT}`,
        )
        .bind(p.accountId, p.accountId, kind, targetId, ...bindings(p))
        .all<ListRow & { mine: number; reported: number }>();
      const isOwner = owner.owner === 1;
      const hidden: ViewerComments['hidden'] = [];
      if (isOwner)
        for (const r of rows.results) {
          if (r.status !== 'hidden_by_owner') continue;
          const a = author(r);
          const body = commentBody(r.body);
          if (!uuid(r.id) || !moment(r.created_at_ms) || !a || body === null) continue;
          if (r.parent_id !== null && !uuid(r.parent_id)) continue;
          hidden.push({
            id: r.id,
            parentId: r.parent_id,
            body,
            createdAt: r.created_at_ms,
            author: a,
          });
        }
      const shown = new Set(base.comments.map((c) => c.id));
      return {
        ...base,
        mine: rows.results.filter((r) => r.mine === 1 && shown.has(r.id)).map((r) => r.id),
        reported: rows.results.filter((r) => r.reported === 1 && shown.has(r.id)).map((r) => r.id),
        owner: isOwner,
        hidden,
      };
    } catch {
      return null;
    }
  }

  /** 投稿と返信。公開プロフィールがあり在籍中の学生だけ。頻度の上限に当たれば limited。 */
  async post(
    request: Request,
    kind: unknown,
    targetId: unknown,
    input: unknown,
  ): Promise<PostResult> {
    const fail = { ok: false, reason: 'unavailable' } as const;
    const t = target(kind);
    const v = plainObject(input, ['body'], ['parentId']);
    if (request.method !== 'POST' || !t || !uuid(targetId) || !v) return fail;
    const body = commentBody(v.body);
    const parentId = v.parentId ?? null;
    if (body === null || (parentId !== null && !uuid(parentId))) return fail;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return fail;
      const id = crypto.randomUUID();
      const row = await this.db
        .prepare(
          `WITH target AS MATERIALIZED(${t.publicSql(true)}), commenter AS MATERIALIZED(SELECT m.owner_account_id,m.public_profile_id FROM account_public_profiles m JOIN public_profiles cp ON cp.id=m.public_profile_id WHERE m.owner_account_id=? AND ${commenterProfile})
    INSERT INTO comments(id,target_kind,target_id,parent_id,author_account_id,public_profile_id,body,status,created_at_ms,updated_at_ms) SELECT ?,?,target.target_id,?,commenter.owner_account_id,commenter.public_profile_id,?,'visible',?,? FROM target JOIN commenter WHERE ${writerLive}
    AND (? IS NULL OR EXISTS(SELECT 1 FROM comments parent WHERE parent.id=? AND parent.parent_id IS NULL AND parent.target_kind=? AND parent.target_id=target.target_id AND parent.status='visible'))
    AND (SELECT COUNT(*) FROM comments recent WHERE recent.author_account_id=commenter.owner_account_id AND recent.created_at_ms>?)<${COMMENT_BURST.count}
    AND (SELECT COUNT(*) FROM comments recent WHERE recent.author_account_id=commenter.owner_account_id AND recent.created_at_ms>?)<${COMMENT_DAILY.count}
    AND (SELECT COUNT(*) FROM comments existing WHERE existing.target_kind=? AND existing.target_id=target.target_id)<${COMMENT_TARGET_LIMIT}
    AND NOT EXISTS(SELECT 1 FROM comments future WHERE future.author_account_id=commenter.owner_account_id AND future.created_at_ms>?)
    RETURNING id,created_at_ms`,
        )
        .bind(
          targetId,
          p.accountId,
          id,
          kind,
          parentId,
          body,
          p.nowMs,
          p.nowMs,
          ...writerBindings(p),
          parentId,
          parentId,
          kind,
          p.nowMs - COMMENT_BURST.windowMs,
          p.nowMs - COMMENT_DAILY.windowMs,
          kind,
          p.nowMs,
        )
        .first<{ id: string; created_at_ms: number }>();
      if (row) {
        const profile = await this.db
          .prepare(
            `WITH ${commentersCte} SELECT ${commenterColumns} FROM comments cm JOIN commenters cp ON cp.author_id=cm.public_profile_id WHERE cm.id=? AND cm.author_account_id=? AND ${live}`,
          )
          .bind(row.id, p.accountId, ...bindings(p))
          .first<ListRow>();
        const a = profile ? author(profile) : null;
        if (!a || !uuid(row.id) || !moment(row.created_at_ms)) return fail;
        return {
          ok: true,
          comment: {
            id: row.id,
            parentId: parentId as string | null,
            body,
            createdAt: row.created_at_ms,
            author: a,
          },
        };
      }
      // 断られた理由のうち、本人が待てば直るもの（頻度）だけを分けて返す。
      const counts = await this.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM comments WHERE author_account_id=? AND created_at_ms>?) burst,(SELECT COUNT(*) FROM comments WHERE author_account_id=? AND created_at_ms>?) daily FROM (SELECT 1 WHERE ${live}) auth`,
        )
        .bind(
          p.accountId,
          p.nowMs - COMMENT_BURST.windowMs,
          p.accountId,
          p.nowMs - COMMENT_DAILY.windowMs,
          ...bindings(p),
        )
        .first<{ burst: number; daily: number }>();
      return counts && (counts.burst >= COMMENT_BURST.count || counts.daily >= COMMENT_DAILY.count)
        ? { ok: false, reason: 'limited' }
        : fail;
    } catch {
      return fail;
    }
  }

  /** 本人が消す。本文は空にし、返信が残るときだけ「削除されました」として出る。卒業後もできる。 */
  async remove(request: Request, commentId: unknown): Promise<{ deleted: true } | null> {
    if (request.method !== 'DELETE' || !uuid(commentId)) return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const row = await this.db
        .prepare(
          `UPDATE comments SET status='deleted',body='',updated_at_ms=MAX(updated_at_ms,?) WHERE id=? AND author_account_id=? AND status<>'deleted' AND ${live} RETURNING id`,
        )
        .bind(p.nowMs, commentId, p.accountId, ...bindings(p))
        .first();
      return row ? { deleted: true } : null;
    } catch {
      return null;
    }
  }

  /**
   * 対象の書き手が、表示中のコメントを隠す・隠したものを戻す。通報や運営で隠れたものには触れない。
   * updated_at_ms（通報を数え直す起点）は進めない：書き手が隠して戻すたびに通報の数が消えると、
   * 自動で隠れるのを避け続けられる（#367 の指摘1）。起点を進めるのは運営の判断だけ。
   */
  async setHidden(
    request: Request,
    commentId: unknown,
    input: unknown,
  ): Promise<{ hidden: boolean } | null> {
    const v = plainObject(input, ['hidden']);
    if (request.method !== 'PUT' || !uuid(commentId) || !v || typeof v.hidden !== 'boolean')
      return null;
    const hidden = v.hidden;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const row = await this.db
        .prepare(
          `UPDATE comments SET status=? WHERE id=? AND status=? AND EXISTS(SELECT 1 FROM (${union((t) => t.ownedSql)}) owned WHERE owned.target_kind=comments.target_kind AND owned.target_id=comments.target_id) AND ${live} RETURNING status`,
        )
        .bind(
          hidden ? 'hidden_by_owner' : 'visible',
          commentId,
          hidden ? 'visible' : 'hidden_by_owner',
          ...KINDS.map(() => p.accountId),
          ...bindings(p),
        )
        .first<{ status: string }>();
      return row ? { hidden } : null;
    } catch {
      return null;
    }
  }

  /** 通報：在籍中の学生が、他人の表示中のコメントを、決まった理由で1回。3 人そろうと自動で隠れる。 */
  async report(
    request: Request,
    commentId: unknown,
    input: unknown,
  ): Promise<{ received: true } | null> {
    const v = plainObject(input, ['reason']);
    if (
      request.method !== 'POST' ||
      !uuid(commentId) ||
      !v ||
      !(COMMENT_REPORT_REASONS as readonly unknown[]).includes(v.reason)
    )
      return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const row = await this.db
        .prepare(
          `WITH ${publicTargetsCte} INSERT INTO comment_reports(id,comment_id,reporter_account_id,reason,body,created_at_ms) SELECT ?,cm.id,?,?,cm.body,? FROM comments cm JOIN public_targets t ON t.target_kind=cm.target_kind AND t.target_id=cm.target_id WHERE cm.id=? AND cm.status='visible' AND cm.author_account_id<>? AND ${writerLive} AND NOT EXISTS(SELECT 1 FROM comment_reports future WHERE future.comment_id=cm.id AND future.created_at_ms>?) ON CONFLICT(comment_id,reporter_account_id) DO UPDATE SET id=comment_reports.id RETURNING id`,
        )
        .bind(
          crypto.randomUUID(),
          p.accountId,
          v.reason as CommentReportReason,
          p.nowMs,
          commentId,
          p.accountId,
          ...writerBindings(p),
          p.nowMs,
        )
        .first();
      return row ? { received: true } : null;
    } catch {
      return null;
    }
  }

  /** 書き手に届く印：自分の記事への他人のコメントと、自分のコメントへの他人の返信（新しい順に 20 件）。 */
  async notices(request: Request): Promise<CommentNotice[] | null> {
    if (request.method !== 'GET') return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const rows = await this.db
        .prepare(
          `WITH ${publicTargetsCte}, ${ownedTargetsCte}, ${commentersCte} SELECT cm.id,cm.target_kind,cm.target_id,cm.created_at_ms,t.title,t.link_id,cp.display_name,CASE WHEN parent.author_account_id=? THEN 'reply' ELSE 'comment' END kind FROM comments cm JOIN public_targets t ON t.target_kind=cm.target_kind AND t.target_id=cm.target_id JOIN commenters cp ON cp.author_id=cm.public_profile_id LEFT JOIN comments parent ON parent.id=cm.parent_id WHERE cm.status='visible' AND cm.author_account_id<>? AND (EXISTS(SELECT 1 FROM owned_targets o WHERE o.target_kind=cm.target_kind AND o.target_id=cm.target_id) OR parent.author_account_id=?) AND cm.created_at_ms<=? AND ${live} ORDER BY cm.created_at_ms DESC,cm.id ASC LIMIT ${NOTICE_LIMIT}`,
        )
        .bind(
          ...KINDS.map(() => p.accountId),
          p.accountId,
          p.accountId,
          p.accountId,
          p.nowMs,
          ...bindings(p),
        )
        .all<{
          id: string;
          target_kind: string;
          target_id: string;
          created_at_ms: number;
          title: string | null;
          link_id: string;
          display_name: string;
          kind: string;
        }>();
      const out: CommentNotice[] = [];
      for (const r of rows.results) {
        if (
          !uuid(r.id) ||
          !target(r.target_kind) ||
          !uuid(r.target_id) ||
          !uuid(r.link_id) ||
          !moment(r.created_at_ms) ||
          !chars(r.title, 200) ||
          !chars(r.display_name, 80) ||
          (r.kind !== 'comment' && r.kind !== 'reply')
        )
          return null;
        out.push({
          id: r.id,
          kind: r.kind,
          targetKind: r.target_kind as CommentTargetKind,
          targetId: r.target_id,
          linkId: r.link_id,
          title: r.title,
          authorName: r.display_name,
          createdAt: r.created_at_ms,
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  private async operator(request: Request) {
    if (!this.operators.length) return null;
    const p = await this.sessions.storageAuthorization(request);
    return p && this.operators.includes(p.accountId) ? p : null;
  }

  /** 運営：通報のあるコメント（新しい通報の順に 30 件）。本文は今の本文、消されていれば通報時の写し。 */
  async queue(request: Request): Promise<CommentModerationCase[] | null> {
    if (request.method !== 'GET') return null;
    try {
      const p = await this.operator(request);
      if (!p) return null;
      const rows = await this.db
        .prepare(
          `WITH ${titlesCte} SELECT cm.id,cm.target_kind,cm.target_id,tt.title,tt.link_id,CASE WHEN cm.status='deleted' THEN (SELECT r.body FROM comment_reports r WHERE r.comment_id=cm.id ORDER BY r.created_at_ms DESC LIMIT 1) ELSE cm.body END body,cm.status,(SELECT COUNT(*) FROM comment_reports r WHERE r.comment_id=cm.id) report_count,(SELECT json_group_object(reason,n) FROM (SELECT r.reason,COUNT(*) n FROM comment_reports r WHERE r.comment_id=cm.id GROUP BY r.reason)) reasons,(SELECT MAX(r.created_at_ms) FROM comment_reports r WHERE r.comment_id=cm.id) latest FROM comments cm LEFT JOIN target_titles tt ON tt.target_kind=cm.target_kind AND tt.target_id=cm.target_id WHERE EXISTS(SELECT 1 FROM comment_reports r WHERE r.comment_id=cm.id) AND ${live} ORDER BY latest DESC,cm.id ASC LIMIT ${QUEUE_LIMIT}`,
        )
        .bind(...bindings(p))
        .all<{
          id: string;
          target_kind: string;
          target_id: string;
          title: string | null;
          link_id: string | null;
          body: string | null;
          status: string;
          report_count: number;
          reasons: string;
          latest: number;
        }>();
      const statuses = [
        'visible',
        'deleted',
        'hidden_by_owner',
        'hidden_by_reports',
        'hidden_by_operator',
      ];
      const out: CommentModerationCase[] = [];
      for (const r of rows.results) {
        let reasons: unknown;
        try {
          reasons = JSON.parse(r.reasons);
        } catch {
          return null;
        }
        if (
          !uuid(r.id) ||
          !target(r.target_kind) ||
          !uuid(r.target_id) ||
          !chars(r.body ?? '', COMMENT_MAX_CHARS) ||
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
          return null;
        out.push({
          id: r.id,
          targetKind: r.target_kind as CommentTargetKind,
          targetId: r.target_id,
          linkId: uuid(r.link_id) ? r.link_id : r.target_id,
          title: typeof r.title === 'string' ? r.title.slice(0, 200) : '',
          body: r.body ?? '',
          status: r.status as CommentModerationCase['status'],
          reportCount: r.report_count,
          reasons: reasons as CommentModerationCase['reasons'],
          latestReportAt: r.latest,
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  /** 運営：隠す（hidden_by_operator）か、戻す（visible）。本人が消したものと書き手が隠したものには触れない。 */
  async decide(
    request: Request,
    commentId: unknown,
    input: unknown,
  ): Promise<{ status: CommentModerationStatus } | null> {
    const v = plainObject(input, ['action']);
    if (
      request.method !== 'POST' ||
      !uuid(commentId) ||
      !v ||
      (v.action !== 'hide' && v.action !== 'restore')
    )
      return null;
    const next: CommentModerationStatus = v.action === 'hide' ? 'hidden_by_operator' : 'visible';
    try {
      const p = await this.operator(request);
      if (!p) return null;
      const row = await this.db
        .prepare(
          `UPDATE comments SET status=?,updated_at_ms=MAX(updated_at_ms,?) WHERE id=? AND status IN ('visible','hidden_by_reports','hidden_by_operator') AND status<>? AND EXISTS(SELECT 1 FROM comment_reports r WHERE r.comment_id=comments.id) AND ${live} RETURNING status`,
        )
        .bind(next, p.nowMs, commentId, next, ...bindings(p))
        .first<{ status: string }>();
      return row ? { status: next } : null;
    } catch {
      return null;
    }
  }
}
