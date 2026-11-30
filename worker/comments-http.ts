import { SessionStore } from './auth/sessions';
import { CommentStore } from './comments';
import { canonicalOrigin, readBoundedJson } from './http-boundary';

// コメントの HTTP（DECISIONS 2026-11-29）。公開の読み取りは /api/comments、本人の操作は /api/private/comments、
// 書き手に届く印は /api/private/comment-notices、運営は /api/private/comment-moderation。
// /api/private/moderation は記事の通報の handler が先に受け持つので使わない。

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const KIND = '(article|question|answer)';
const publicList = new RegExp(`^/api/comments/${KIND}/(${UUID})$`);
const viewerList = new RegExp(`^/api/private/comments/${KIND}/(${UUID})$`);
const one = new RegExp(`^/api/private/comments/(${UUID})$`);
const hidden = new RegExp(`^/api/private/comments/(${UUID})/hidden$`);
const report = new RegExp(`^/api/private/comments/(${UUID})/report$`);
const NOTICES = '/api/private/comment-notices';
const QUEUE = '/api/private/comment-moderation';
const decision = new RegExp(`^/api/private/comment-moderation/(${UUID})$`);
const LIMIT = 16 * 1024;
const MAX_CHUNKS = 4096;

const privateHeaders = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Type': 'application/json; charset=utf-8',
};
const publicHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Type': 'application/json; charset=utf-8',
};
const json = (value: unknown, status = 200, headers: Record<string, string> = privateHeaders) =>
  new Response(JSON.stringify(value), { status, headers });
const error = (status: number, code: string, headers: Record<string, string> = privateHeaders) =>
  json({ error: code }, status, headers);
const notAllowed = (allowed: string[], headers: Record<string, string> = privateHeaders) => {
  const response = error(405, 'method_not_allowed', headers);
  response.headers.set('Allow', allowed.join(', '));
  return response;
};

export function createCommentHandler(
  db: D1Database,
  origin: string,
  operatorIds: readonly string[] = [],
  clock: () => number = Date.now,
) {
  const sessions = new SessionStore(db, origin, clock);
  const comments = new CommentStore(db, origin, operatorIds, clock);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const isPublic = path === '/api/comments' || path.startsWith('/api/comments/');
    const isPrivate =
      path === '/api/private/comments' ||
      path.startsWith('/api/private/comments/') ||
      path === NOTICES ||
      path === QUEUE ||
      path.startsWith(QUEUE + '/');
    if (!isPublic && !isPrivate) return null;
    const headers: Record<string, string> = isPublic ? publicHeaders : privateHeaders;
    const unavailable = () => error(404, 'comment_unavailable', headers);
    if (!canonicalOrigin(origin)) return error(503, 'comment_unavailable', headers);
    if (url.origin !== origin || url.search || url.hash) return unavailable();

    if (isPublic) {
      const m = publicList.exec(path);
      if (!m) return unavailable();
      if (request.method !== 'GET') return notAllowed(['GET'], headers);
      const result = await comments.readPublic(m[1], m[2]);
      return result ? json(result, 200, headers) : unavailable();
    }

    const list = viewerList.exec(path);
    const single = one.exec(path);
    const hide = hidden.exec(path);
    const flag = report.exec(path);
    const decide = decision.exec(path);
    const notices = path === NOTICES;
    const queue = path === QUEUE;
    const allowed = list
      ? ['GET', 'POST']
      : single
        ? ['DELETE']
        : hide
          ? ['PUT']
          : flag || decide
            ? ['POST']
            : notices || queue
              ? ['GET']
              : null;
    if (!allowed) return unavailable();
    if (!allowed.includes(request.method)) return notAllowed(allowed);
    try {
      const authorized =
        request.method === 'GET'
          ? await sessions.authenticate(request)
          : await sessions.authorizeMutation(request);
      if (!authorized) return error(401, 'authentication_required');
      if (request.method === 'GET') {
        const result = list
          ? await comments.readViewer(request, list[1], list[2])
          : notices
            ? await comments.notices(request)
            : await comments.queue(request);
        return result === null
          ? unavailable()
          : json(notices ? { notices: result } : queue ? { cases: result } : result);
      }
      if (single) {
        const result = await comments.remove(request, single[1]);
        return result ? json(result) : unavailable();
      }
      const body = await readBoundedJson(request, { bytes: LIMIT, chunks: MAX_CHUNKS });
      if (!body.ok) return error(body.status, 'invalid_request');
      if (list) {
        const result = await comments.post(request, list[1], list[2], body.value);
        if (result.ok) return json({ comment: result.comment }, 201);
        return result.reason === 'limited' ? error(409, 'comment_rate_limited') : unavailable();
      }
      const result = hide
        ? await comments.setHidden(request, hide[1], body.value)
        : flag
          ? await comments.report(request, flag[1], body.value)
          : await comments.decide(request, decide![1], body.value);
      return result ? json(result) : unavailable();
    } catch {
      return unavailable();
    }
  };
}
