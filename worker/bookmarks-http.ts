import { SessionStore } from './auth/sessions';
import { BookmarkStore } from './bookmarks';
import { readBoundedJson } from './http-boundary';
import { BOOKMARK_CAPACITY, isBookmarkChange, isBookmarkReference } from '../src/bookmarks/types';
const PATH = '/api/private/bookmarks';
const BODY_LIMIT = 1024;
const MAX_CHUNKS = 1024;
const headers = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Type': 'application/json; charset=utf-8',
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers });

/**
 * GET                       → the owner's list, newest first (`?offset=` pages it)
 * GET ?kind=&contentId=     → `{ saved }` for one article or work
 * PUT { kind, contentId, saved } → the stored state after the change
 * Only the owner reads or changes their bookmarks; nothing here is ever public.
 */
export function createBookmarkHandler(
  db: D1Database,
  origin: string,
  clock: () => number = Date.now,
) {
  const sessions = new SessionStore(db, origin, clock),
    store = new BookmarkStore(db, origin, clock);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (url.pathname !== PATH && !url.pathname.startsWith(PATH + '/')) return null;
    const unavailable = () => json({ error: 'bookmarks_unavailable' }, 404);
    try {
      if (new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin)
        return json({ error: 'bookmarks_unavailable' }, 503);
      if (url.origin !== origin || url.hash || url.pathname !== PATH) return unavailable();
      if (!['GET', 'PUT'].includes(request.method))
        return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
          status: 405,
          headers: { ...headers, Allow: 'GET, PUT' },
        });
      const keys = [...url.searchParams.keys()].join(',');
      const rawOffset = url.searchParams.get('offset');
      const one = {
        kind: url.searchParams.get('kind'),
        contentId: url.searchParams.get('contentId'),
      };
      if (
        url.search &&
        (request.method !== 'GET' ||
          !(
            (keys === 'offset' &&
              /^(?:0|[1-9][0-9]{0,2})$/.test(rawOffset ?? '') &&
              Number(rawOffset) <= BOOKMARK_CAPACITY) ||
            (keys === 'kind,contentId' && isBookmarkReference(one))
          ))
      )
        return unavailable();
      const authorized =
        request.method === 'GET'
          ? await sessions.authenticate(request)
          : await sessions.authorizeMutation(request);
      if (!authorized) return json({ error: 'authentication_required' }, 401);
      if (request.method === 'GET') {
        if (keys === 'kind,contentId') {
          const saved = await store.saved(request, one as never);
          return saved === null ? unavailable() : json({ saved });
        }
        const page = await store.list(request, Number(rawOffset ?? 0));
        return page ? json(page) : unavailable();
      }
      const body = await readBoundedJson(request, { bytes: BODY_LIMIT, chunks: MAX_CHUNKS });
      if (!body.ok) return json({ error: 'invalid_request' }, body.status);
      if (!isBookmarkChange(body.value)) return unavailable();
      const { kind, contentId, saved } = body.value;
      const result = await store.set(request, { kind, contentId }, saved);
      return result === null ? unavailable() : json({ saved: result });
    } catch {
      return unavailable();
    }
  };
}
