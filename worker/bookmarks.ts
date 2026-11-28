import { SessionStore } from './auth/sessions';
import { targetCTE } from './reading-history';
import {
  liveSessionSql as live,
  liveSessionBindings as binds,
  type SessionStorageProof,
} from './auth/session-guard';
import {
  BOOKMARK_CAPACITY,
  BOOKMARK_PAGE,
  isBookmarkReference,
  type BookmarkPage,
  type BookmarkReference,
} from '../src/bookmarks/types';

/**
 * Owner-only "read later" (2026-11-29). Nothing here is public: no count, no list for others.
 * Every statement re-checks the live session in SQL, as reading history does, and only currently
 * public canonical targets can be saved or resolve to a title.
 */
export class BookmarkStore {
  private readonly sessions: SessionStore;
  constructor(
    private readonly db: D1Database,
    origin: string,
    clock: () => number = Date.now,
  ) {
    this.sessions = new SessionStore(db, origin, clock);
  }
  async saved(request: Request, ref: BookmarkReference): Promise<boolean | null> {
    if (request.method !== 'GET' || !isBookmarkReference(ref)) return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      return p ? await this.stored(p, ref) : null;
    } catch {
      return null;
    }
  }
  private async stored(p: SessionStorageProof, ref: BookmarkReference): Promise<boolean | null> {
    const row = await this.db
      .prepare(
        `SELECT EXISTS(SELECT 1 FROM private_bookmarks WHERE owner_account_id=? AND kind=? AND content_id=?) saved WHERE ${live}`,
      )
      .bind(p.accountId, ref.kind, ref.contentId, ...binds(p))
      .first<{ saved: number }>();
    return row ? row.saved === 1 : null;
  }
  /** Returns the stored state after the change, or null when the session cannot write. */
  async set(request: Request, ref: BookmarkReference, saved: boolean): Promise<boolean | null> {
    if (request.method !== 'PUT' || !isBookmarkReference(ref) || typeof saved !== 'boolean')
      return null;
    try {
      if (!(await this.sessions.authorizeMutation(request))) return null;
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      if (saved) {
        // Saving an existing bookmark keeps its first time; a full list or a target that is not
        // public stores nothing, and the caller then reads back `false`.
        const row = await this.db
          .prepare(
            `WITH requested(kind,content_id) AS (VALUES(?,?)), ${targetCTE}
            INSERT INTO private_bookmarks(owner_account_id,kind,content_id,created_at_ms)
            SELECT ?,v.kind,v.content_id,? FROM visible_targets v WHERE v.kind=? AND v.content_id=?
            AND ${live}
            AND (EXISTS(SELECT 1 FROM private_bookmarks WHERE owner_account_id=? AND kind=v.kind AND content_id=v.content_id)
              OR (SELECT count(*) FROM private_bookmarks WHERE owner_account_id=?)<${BOOKMARK_CAPACITY})
            ON CONFLICT(owner_account_id,kind,content_id) DO UPDATE SET created_at_ms=private_bookmarks.created_at_ms
            RETURNING 1 saved`,
          )
          .bind(
            ref.kind,
            ref.contentId,
            p.accountId,
            p.nowMs,
            ref.kind,
            ref.contentId,
            ...binds(p),
            p.accountId,
            p.accountId,
          )
          .first();
        return row ? true : await this.stored(p, ref);
      }
      await this.db.batch([
        this.db
          .prepare(
            `DELETE FROM private_bookmarks WHERE owner_account_id=? AND kind=? AND content_id=? AND ${live}`,
          )
          .bind(p.accountId, ref.kind, ref.contentId, ...binds(p)),
        // Fails the batch (and rolls the delete back) unless the session was still live.
        this.db
          .prepare(`SELECT CASE WHEN ${live} THEN 1 ELSE json('') END guarded`)
          .bind(...binds(p)),
      ]);
      return false;
    } catch {
      return null;
    }
  }
  async list(request: Request, offset: number): Promise<BookmarkPage | null> {
    if (
      request.method !== 'GET' ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > BOOKMARK_CAPACITY
    )
      return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p) return null;
      const rows = await this.db
        .prepare(
          `WITH page AS MATERIALIZED(SELECT b.kind,b.content_id,b.created_at_ms FROM private_bookmarks b
          WHERE b.owner_account_id=? ORDER BY b.created_at_ms DESC,b.kind,b.content_id LIMIT ${BOOKMARK_PAGE + 1} OFFSET ?),
          requested AS MATERIALIZED(SELECT kind,content_id FROM page), ${targetCTE},
          authorized AS MATERIALIZED(SELECT 1 ok WHERE ${live})
          SELECT auth.ok,page.kind,page.content_id,v.title FROM authorized auth LEFT JOIN page ON 1=1
          LEFT JOIN visible_targets v ON v.kind=page.kind AND v.content_id=page.content_id
          ORDER BY page.created_at_ms DESC,page.kind,page.content_id`,
        )
        .bind(p.accountId, offset, ...binds(p))
        .all<{
          ok: number;
          kind: BookmarkReference['kind'] | null;
          content_id: string | null;
          title: string | null;
        }>();
      if (!rows.results.length || rows.results[0].ok !== 1) return null;
      const entries = rows.results
        .filter((r) => r.kind !== null)
        .map((r) => ({ kind: r.kind!, contentId: r.content_id!, title: r.title }));
      if (
        entries.some(
          (r) =>
            !isBookmarkReference({ kind: r.kind, contentId: r.contentId }) ||
            (r.title !== null &&
              (typeof r.title !== 'string' ||
                Array.from(r.title).length > 200 ||
                r.title.includes('\0'))),
        )
      )
        return null;
      return {
        entries: entries.slice(0, BOOKMARK_PAGE),
        nextOffset: entries.length > BOOKMARK_PAGE ? offset + BOOKMARK_PAGE : null,
      };
    } catch {
      return null;
    }
  }
}
