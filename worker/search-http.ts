import { canonicalOrigin } from './http-boundary';
import { normalizeSearchQuery, searchPublic, type SearchBindings } from './search';

const PATH = '/api/search';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Type': 'application/json; charset=utf-8',
};
const json = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { ...headers, ...extra } });

/**
 * 匿名の公開検索 GET /api/search?q=...。受け付けるのは q だけ。返すのは公開 DTO のカードだけ。
 * 問い合わせ文はログ・計測に出さない（observability は query string を伏せる設定）。
 */
export async function handleSearch(
  request: Request,
  db: D1Database,
  origin: string,
  bindings: SearchBindings,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== PATH) return null;
  if (!canonicalOrigin(origin)) return json({ error: 'search_unavailable' }, 503);
  if (url.origin !== origin || url.hash) return json({ error: 'search_unavailable' }, 404);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  const keys = [...url.searchParams.keys()];
  const query = normalizeSearchQuery(url.searchParams.get('q'));
  if (keys.length !== 1 || keys[0] !== 'q' || query === null)
    return json({ error: 'invalid_query' }, 400);
  try {
    const result = await searchPublic(db, origin, bindings, query, { waitUntil });
    const body = JSON.stringify(result);
    if (new TextEncoder().encode(body).byteLength > 512 * 1024)
      return json({ error: 'search_unavailable' }, 503);
    return new Response(body, { headers });
  } catch {
    return json({ error: 'search_unavailable' }, 503);
  }
}
