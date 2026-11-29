import { SessionStore } from './auth/sessions';
import { liveSessionSql as live, liveSessionBindings as binds } from './auth/session-guard';
import {
  liveStudentSessionSql as writer,
  liveStudentSessionBindings as writerBinds,
} from './auth/student-participation';
import { canonicalOrigin, readBoundedJson } from './http-boundary';
import { mediaId } from '../src/shared/media';
import {
  isAiDisclosureLevel,
  isPublicAiDisclosure,
  validAiDisclosureChoice,
  type AiDisclosureChoice,
  type PublicAiDisclosure,
} from '../src/shared/ai-disclosure';

type Kind = 'articles' | 'projects';
const drafts = (kind: Kind) => (kind === 'articles' ? 'private_article_drafts' : 'project_drafts');
const choices = (kind: Kind) =>
  kind === 'articles' ? 'article_ai_disclosures' : 'project_ai_disclosures';
const origins = (kind: Kind) =>
  kind === 'articles' ? 'agent_draft_origins' : 'agent_project_draft_origins';
/** No row: a draft an AI agent made over MCP is 'generated', any other draft 'none'. */
const levelSql = (kind: Kind, draft: string, owner: string) =>
  `COALESCE((SELECT x.level FROM ${choices(kind)} x WHERE x.draft_id=${draft} AND x.owner_account_id=${owner}),CASE WHEN EXISTS(SELECT 1 FROM ${origins(kind)} o WHERE o.draft_id=${draft} AND o.account_id=${owner}) THEN 'generated' ELSE 'none' END)`;
/** Far above any one lookup (one page today); keeps every IN list bounded. */
export const AI_DISCLOSURE_LOOKUP_LIMIT = 40;
export type ChooseResult = 'ok' | 'unauthorized' | 'missing' | 'invalid' | 'not_enrolled';

/**
 * The 「AI による生成」 mark (#362, G17), a field of its own beside the tags. The owner picks one of
 * three levels on the draft; a published article or project shows the current pick at once (it can
 * be changed while it stays public), as the card picture does (#311). Only the level ever reaches a
 * public DTO; the row (draft id, account) stays private.
 */
export class AiDisclosureStore {
  private readonly sessions: SessionStore;
  constructor(
    private readonly db: D1Database,
    origin: string,
    clock: () => number = Date.now,
  ) {
    this.sessions = new SessionStore(db, origin, clock);
  }
  /** The owner's current level (the default when nothing was picked). Null when not the live owner's. */
  async read(request: Request, kind: Kind, draftId: string): Promise<AiDisclosureChoice | null> {
    if (request.method !== 'GET' || !mediaId(draftId)) return null;
    const p = await this.sessions.storageAuthorization(request);
    if (!p) return null;
    const row = await this.db
      .prepare(
        `SELECT ${levelSql(kind, 'd.id', 'd.owner_account_id')} level FROM ${drafts(kind)} d WHERE d.id=? AND d.owner_account_id=? AND ${live}`,
      )
      .bind(draftId, p.accountId, ...binds(p))
      .first<{ level: unknown }>();
    if (!row || !isAiDisclosureLevel(row.level)) return null;
    return { level: row.level };
  }
  /**
   * Sets the level. The draft and session (with CSRF) are checked before the body is read; the
   * write itself re-checks the enrolled student session in the same statement.
   */
  async choose(
    request: Request,
    kind: Kind,
    draftId: string,
    body: () => Promise<unknown>,
  ): Promise<ChooseResult> {
    if (request.method !== 'PUT' || !mediaId(draftId)) return 'missing';
    const p = await this.sessions.storageAuthorization(request);
    if (!p) return 'unauthorized';
    const owned = await this.db
      .prepare(`SELECT 1 FROM ${drafts(kind)} WHERE id=? AND owner_account_id=? AND ${live}`)
      .bind(draftId, p.accountId, ...binds(p))
      .first();
    if (!owned) return 'missing';
    const value = await body();
    if (!validAiDisclosureChoice(value)) return 'invalid';
    const written = await this.db
      .prepare(
        `INSERT INTO ${choices(kind)}(draft_id,owner_account_id,level,updated_at_ms) SELECT d.id,d.owner_account_id,?,? FROM ${drafts(kind)} d WHERE d.id=? AND d.owner_account_id=? AND ${writer} ON CONFLICT(draft_id) DO UPDATE SET level=excluded.level,updated_at_ms=excluded.updated_at_ms`,
      )
      .bind(value.level, p.nowMs, draftId, p.accountId, ...writerBinds(p))
      .run();
    return written.meta.changes === 1 ? 'ok' : 'not_enrolled';
  }
  /**
   * Public levels of published articles and projects the caller has already read through the
   * public bounds, keyed by their public id. 'none' is left out. Before migration 0060 reaches a
   * database (an older schema) nothing is found and the page shows no mark.
   */
  async readPublic(
    articleIds: string[],
    projectIds: string[],
  ): Promise<Map<string, PublicAiDisclosure>> {
    const found = new Map<string, PublicAiDisclosure>();
    const articles = [...new Set(articleIds.filter(mediaId))].slice(0, AI_DISCLOSURE_LOOKUP_LIMIT);
    const projects = [...new Set(projectIds.filter(mediaId))].slice(0, AI_DISCLOSURE_LOOKUP_LIMIT);
    if (!articles.length && !projects.length) return found;
    try {
      const [a, r] = await this.db.batch<{ id: string; level: unknown }>([
        this.db
          .prepare(
            `SELECT pub.content_id id,CASE WHEN pub.draft_id IS NULL OR pub.owner_account_id IS NULL THEN 'none' ELSE ${levelSql('articles', 'pub.draft_id', 'pub.owner_account_id')} END level FROM article_publications pub WHERE pub.content_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(articles)),
        this.db
          .prepare(
            `SELECT r.id,CASE WHEN r.draft_id IS NULL OR r.owner_account_id IS NULL THEN 'none' ELSE ${levelSql('projects', 'r.draft_id', 'r.owner_account_id')} END level FROM project_publications r WHERE r.id IN (SELECT value FROM json_each(?)) AND r.status='published'`,
          )
          .bind(JSON.stringify(projects)),
      ]);
      for (const row of [...a.results, ...r.results])
        if (mediaId(row.id) && isPublicAiDisclosure(row.level)) found.set(row.id, row.level);
    } catch {
      // The mark is supplementary: a failed read leaves the page without it, never fails the page.
    }
    return found;
  }
}

const PRIVATE_PATH = /^\/api\/private\/ai-disclosures\/(articles|projects)\/([0-9a-f-]{36})$/;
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

/** The owner's AI mark: GET reads it, PUT `{ level: 'none' | 'assisted' | 'generated' }` sets it. */
export function createAiDisclosureHandler(
  db: D1Database,
  origin: string,
  clock: () => number = Date.now,
) {
  const store = new AiDisclosureStore(db, origin, clock);
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/private/ai-disclosures')) return null;
    if (!canonicalOrigin(origin)) return json({ error: 'ai_disclosure_unavailable' }, 503);
    const match = PRIVATE_PATH.exec(url.pathname);
    if (!match || !mediaId(match[2]) || url.search || url.hash)
      return json({ error: 'ai_disclosure_unavailable' }, 404);
    if (request.method !== 'GET' && request.method !== 'PUT') {
      const response = json({ error: 'method_not_allowed' }, 405);
      response.headers.set('Allow', 'GET, PUT');
      return response;
    }
    const kind = match[1] as Kind;
    try {
      if (request.method === 'PUT') {
        let refused = 0;
        const result = await store.choose(request, kind, match[2], async () => {
          const body = await readBoundedJson(request, { bytes: 256, chunks: 64 });
          if (!body.ok) refused = body.status;
          return body.ok ? body.value : undefined;
        });
        if (result === 'unauthorized') return json({ error: 'authentication_required' }, 401);
        if (result === 'missing') return json({ error: 'ai_disclosure_unavailable' }, 404);
        if (result === 'invalid')
          return json(
            { error: 'invalid_request' },
            refused === 413 || refused === 415 ? refused : 400,
          );
        if (result === 'not_enrolled') return json({ error: 'not_enrolled' }, 403);
      }
      const value = await store.read(
        request.method === 'PUT' ? new Request(request.url, { headers: request.headers }) : request,
        kind,
        match[2],
      );
      return value ? json(value) : json({ error: 'ai_disclosure_unavailable' }, 404);
    } catch {
      return json({ error: 'ai_disclosure_unavailable' }, 503);
    }
  };
}
