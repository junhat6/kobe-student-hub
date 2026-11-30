import { SessionStore } from './auth/sessions';
import { QuestionStore, type WriteResult } from './questions';
import { canonicalOrigin, readBoundedJson } from './http-boundary';

// Q&A の HTTP（DECISIONS 2026-11-30「Q&A」）。公開の読み取りは /api/questions、本人の操作は /api/private/questions・
// /api/private/answers・/api/private/qa、通報は /api/private/qa-reports、ベルの印は /api/private/qa-notices、
// 運営は /api/private/qa-moderation。書く操作はどれも CSRF の証明（authorizeMutation）を先に通す。

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC_LIST = '/api/questions';
const publicOne = new RegExp(`^/api/questions/(${UUID})$`);
const OWN = '/api/private/qa';
const QUESTIONS = '/api/private/questions';
const question = new RegExp(`^/api/private/questions/(${UUID})$`);
const viewer = new RegExp(`^/api/private/questions/(${UUID})/viewer$`);
const questionPublish = new RegExp(`^/api/private/questions/(${UUID})/publish$`);
const accepted = new RegExp(`^/api/private/questions/(${UUID})/accepted$`);
const answers = new RegExp(`^/api/private/questions/(${UUID})/answers$`);
const answer = new RegExp(`^/api/private/answers/(${UUID})$`);
const answerPublish = new RegExp(`^/api/private/answers/(${UUID})/publish$`);
const vote = new RegExp(`^/api/private/answers/(${UUID})/vote$`);
const report = new RegExp(`^/api/private/qa-reports/(question|answer)/(${UUID})$`);
const NOTICES = '/api/private/qa-notices';
const QUEUE = '/api/private/qa-moderation';
const decision = new RegExp(`^/api/private/qa-moderation/(question|answer)/(${UUID})$`);
const LIMIT = 64 * 1024;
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
/** 書く操作の失敗：待てば・直せば通るものだけを 409 で分け、ほかは 404 にそろえる（在るかどうかを漏らさない）。 */
function failure(result: Extract<WriteResult<unknown>, { ok: false }>) {
  switch (result.reason) {
    case 'limited':
      return error(409, 'qa_rate_limited');
    case 'version_conflict':
      return error(409, 'version_conflict');
    case 'draft_limit':
      return error(409, 'qa_draft_limit');
    case 'profile_required':
      return error(409, 'public_profile_required');
    case 'already_answered':
      return error(409, 'already_answered');
    case 'empty_body':
      return error(409, 'qa_body_required');
    default:
      return error(404, 'qa_unavailable');
  }
}

export function isQaPath(path: string) {
  return (
    path === PUBLIC_LIST ||
    path.startsWith(PUBLIC_LIST + '/') ||
    path === OWN ||
    path === QUESTIONS ||
    path.startsWith(QUESTIONS + '/') ||
    path.startsWith('/api/private/answers/') ||
    path.startsWith('/api/private/qa-')
  );
}

export function createQuestionHandler(
  db: D1Database,
  origin: string,
  operatorIds: readonly string[] = [],
  clock: () => number = Date.now,
) {
  const sessions = new SessionStore(db, origin, clock);
  const store = new QuestionStore(db, origin, operatorIds, clock);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!isQaPath(path)) return null;
    const isPublic = path === PUBLIC_LIST || path.startsWith(PUBLIC_LIST + '/');
    const headers = isPublic ? publicHeaders : privateHeaders;
    const missing = () => error(404, 'qa_unavailable', headers);
    if (!canonicalOrigin(origin)) return error(503, 'qa_unavailable', headers);
    if (url.origin !== origin || url.hash) return missing();

    if (isPublic) {
      if (request.method !== 'GET') return notAllowed(['GET'], headers);
      if (path === PUBLIC_LIST) {
        const keys = [...url.searchParams.keys()];
        if (keys.some((k) => k !== 'filter' && k !== 'tag') || new Set(keys).size !== keys.length)
          return error(400, 'invalid_query', headers);
        const list = await store.listPublic({
          filter: url.searchParams.get('filter') ?? undefined,
          tag: url.searchParams.get('tag') ?? undefined,
        });
        return list
          ? json({ questions: list }, 200, headers)
          : error(400, 'invalid_query', headers);
      }
      const m = publicOne.exec(path);
      if (!m || url.search) return missing();
      const value = await store.readPublic(m[1]);
      return value ? json(value, 200, headers) : missing();
    }

    if (url.search) return missing();
    const routes: [RegExp | string, string[]][] = [
      [OWN, ['GET']],
      [QUESTIONS, ['POST']],
      [question, ['GET', 'PUT', 'DELETE']],
      [viewer, ['GET']],
      [questionPublish, ['POST']],
      [accepted, ['PUT']],
      [answers, ['POST']],
      [answer, ['PUT', 'DELETE']],
      [answerPublish, ['POST']],
      [vote, ['PUT']],
      [report, ['POST']],
      [NOTICES, ['GET']],
      [QUEUE, ['GET']],
      [decision, ['POST']],
    ];
    let match: RegExpExecArray | null = null;
    let route: RegExp | string | null = null;
    let allowed: string[] = [];
    for (const [pattern, methods] of routes) {
      const m =
        typeof pattern === 'string' ? (path === pattern ? [path] : null) : pattern.exec(path);
      if (m) {
        match = m as RegExpExecArray;
        route = pattern;
        allowed = methods;
        break;
      }
    }
    if (!route || !match) return missing();
    if (!allowed.includes(request.method)) return notAllowed(allowed);
    try {
      const authorized =
        request.method === 'GET'
          ? await sessions.authenticate(request)
          : await sessions.authorizeMutation(request);
      if (!authorized) return error(401, 'authentication_required');
      if (request.method === 'GET') {
        const value =
          route === OWN
            ? await store.own(request)
            : route === question
              ? await store.readOwnQuestion(request, match[1])
              : route === viewer
                ? await store.readViewer(request, match[1])
                : route === NOTICES
                  ? await store.notices(request)
                  : await store.queue(request);
        if (value === null) return missing();
        return json(
          route === NOTICES ? { notices: value } : route === QUEUE ? { cases: value } : value,
        );
      }
      if (request.method === 'DELETE') {
        const done =
          route === question
            ? await store.removeQuestion(request, match[1])
            : await store.removeAnswer(request, match[1]);
        return done ? json({ deleted: true }) : missing();
      }
      const body = await readBoundedJson(request, { bytes: LIMIT, chunks: MAX_CHUNKS });
      if (!body.ok) return error(body.status, 'invalid_request');
      const input = body.value;
      if (route === QUESTIONS || route === question) {
        const result =
          route === QUESTIONS
            ? await store.createQuestion(request, input)
            : await store.updateQuestion(request, match[1], input);
        return result.ok
          ? json({ question: result.value }, route === QUESTIONS ? 201 : 200)
          : failure(result);
      }
      if (route === answers || route === answer) {
        const result =
          route === answers
            ? await store.createAnswer(request, match[1], input)
            : await store.updateAnswer(request, match[1], input);
        return result.ok
          ? json({ answer: result.value }, route === answers ? 201 : 200)
          : failure(result);
      }
      if (route === questionPublish || route === answerPublish) {
        const result =
          route === questionPublish
            ? await store.publishQuestion(request, match[1], input)
            : await store.publishAnswer(request, match[1], input);
        return result.ok ? json(result.value) : failure(result);
      }
      const value =
        route === accepted
          ? await store.accept(request, match[1], input)
          : route === vote
            ? await store.vote(request, match[1], input)
            : route === report
              ? await store.report(request, match[1], match[2], input)
              : await store.decide(request, match[1], match[2], input);
      return value ? json(value) : missing();
    } catch {
      return missing();
    }
  };
}
