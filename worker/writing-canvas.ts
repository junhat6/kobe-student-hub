import { SessionStore } from './auth/sessions';
import { liveSessionSql as live, liveSessionBindings as binds } from './auth/session-guard';
import {
  liveAuthorSessionSql as writer,
  liveAuthorSessionBindings as writerBinds,
} from './auth/student-participation';
import { canonicalOrigin, readBoundedJson } from './http-boundary';
import {
  WRITING_CANVAS_BODY_BYTES,
  isChatId,
  parseCanvasPositions,
  type CanvasPositions,
} from '../src/shared/writing-chat';

type Proof = NonNullable<Awaited<ReturnType<SessionStore['storageAuthorization']>>>;

/**
 * キャンバスで本人が動かしたカードの位置（DECISIONS 2026-12-10）。下書きごとに 1 行。
 * 読むのは本人のセッションと下書きの所有、書くのは会話を足すときと同じ（在籍中の本人、AI 記者）を同じ文で確かめる。
 */
export class WritingCanvasStore {
  constructor(private readonly db: D1Database) {}
  /** 本人の下書きでなければ null。まだ動かしていなければ空のオブジェクト。 */
  async get(p: Proof, draftId: string): Promise<CanvasPositions | null> {
    const row = await this.db
      .prepare(
        `SELECT l.positions FROM (SELECT 1 WHERE ${live} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?)) authorized LEFT JOIN writing_canvas_layouts l ON l.draft_id=? AND l.owner_account_id=?`,
      )
      .bind(...binds(p), draftId, p.accountId, draftId, p.accountId)
      .all<{ positions: string | null }>();
    const found = row.results?.[0];
    if (!found) return null;
    if (found.positions === null) return {};
    try {
      return parseCanvasPositions(JSON.parse(found.positions)) ?? {};
    } catch {
      return {};
    }
  }
  /** 位置を丸ごと置き換える。在籍中の本人の下書きのときだけ。 */
  async put(p: Proof, draftId: string, positions: CanvasPositions): Promise<boolean> {
    const row = await this.db
      .prepare(
        `INSERT INTO writing_canvas_layouts(draft_id,owner_account_id,positions,updated_at_ms) SELECT ?,?,?,? WHERE ${writer} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?) ON CONFLICT(draft_id) DO UPDATE SET positions=excluded.positions,updated_at_ms=excluded.updated_at_ms WHERE writing_canvas_layouts.owner_account_id=excluded.owner_account_id RETURNING draft_id`,
      )
      .bind(
        draftId,
        p.accountId,
        JSON.stringify(positions),
        p.clock(),
        ...writerBinds(p),
        draftId,
        p.accountId,
      )
      .first<{ draft_id: string }>();
    return row !== null;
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

/** /api/private/writing-chat/{draftId}/layout（GET・PUT）。会話の口（writing-chat.ts）から呼ぶ。 */
export function createWritingCanvasRoute(
  db: D1Database,
  origin: string,
  clock: () => number = Date.now,
) {
  const sessions = new SessionStore(db, origin, clock);
  const layouts = new WritingCanvasStore(db);
  return async function layoutRoute(request: Request, url: URL, draftId: string) {
    if (!isChatId(draftId) || url.search) return error(404, 'not_found');
    if (request.method !== 'GET' && request.method !== 'PUT') {
      const response = error(405, 'method_not_allowed');
      response.headers.set('Allow', 'GET, PUT');
      return response;
    }
    if (!canonicalOrigin(origin)) return error(503, 'chat_unavailable');
    try {
      const proof = await sessions.storageAuthorization(request);
      if (!proof) return error(401, 'authentication_required');
      if (request.method === 'GET') {
        const positions = await layouts.get(proof, draftId);
        return positions ? reply({ positions }) : error(404, 'not_found');
      }
      const body = await readBoundedJson(request, {
        bytes: WRITING_CANVAS_BODY_BYTES,
        chunks: 256,
      });
      if (!body.ok) return error(body.status, 'invalid_request');
      const value = body.value as Record<string, unknown> | null;
      const positions =
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).length === 1
          ? parseCanvasPositions(value.positions)
          : null;
      if (!positions) return error(422, 'invalid_request');
      return (await layouts.put(proof, draftId, positions))
        ? reply({ positions })
        : error(404, 'not_found');
    } catch {
      return error(503, 'chat_unavailable');
    }
  };
}
