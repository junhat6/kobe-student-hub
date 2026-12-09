import { callbackReceiverCsp } from './auth/callback-receiver';
import { AUTH_MAINTENANCE_CRON, runProductionAuthMaintenance } from './auth/production-maintenance';
import { createOrdinaryDraftHandler } from './ordinary-drafts-http';
import {
  dispatchModerationEmails,
  moderationEmailOptions,
  type ModerationEmailBindings,
} from './moderation-email';
import { warmMediaCodec } from './media';
import { auditMediaObjectsIfDue, maintainMediaObjects, mediaBucket } from './media-objects';
import { createEnrollmentHandler } from './enrollment-http';
import { parseModerationOperators, type ModerationBindings } from './moderation-http';
import { createOAuthHttpHandler, type OAuthBindings } from './auth/oauth-http';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { Catalog, Entry, Profile } from '../src/types';
import { publicServiceInfo, type ServiceInfoBindings } from './service-info';
import { handleUsage, type UsageBindings } from './usage-http';
import { indexablePage } from './indexable-pages';
import { siteFile } from './site-files';
import { createLinkPreviewHandler, pruneLinkPreviews } from './link-preview';
import { signedInGate } from './link-preview-gate';
import { drainSearchVectors, syncSearchVectors } from './search-index';
import type { SearchBindings } from './search';
import type { AiAssistBindings } from './ai-assist';
import { pruneAiAssistUsage } from './ai-assist-usage';
import { cleanupAgentConnections, createAgentHandler } from './agent/http';
import { createNewsroomHandler, type NewsroomBindings } from './newsroom';
import {
  AGENT_MCP_RELEASE_ENABLED,
  TASTE_LEDGER_RELEASE_ENABLED,
} from '../src/shared/agent-release';
// Ordinary account access and authoring have separate source release stages.
const OAUTH_HTTP_RELEASE_ENABLED = true;
const ORDINARY_DRAFT_HTTP_RELEASE_ENABLED = true;
// Pure module/codec setup belongs to isolate startup, not the first image request.
if (OAUTH_HTTP_RELEASE_ENABLED && ORDINARY_DRAFT_HTTP_RELEASE_ENABLED) await warmMediaCodec();
const app = new Hono<{ Bindings: Env }>();
function waitUntilOf(c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } }) {
  try {
    const ctx = c.executionCtx;
    return (promise: Promise<unknown>) => ctx.waitUntil(promise);
  } catch {
    return undefined;
  }
}
// This outer layer runs after global secureHeaders, keeping the receiver's narrower policy.
app.use('*', async (c, next) => {
  await next();
  const path = new URL(c.req.url).pathname;
  if (
    OAUTH_HTTP_RELEASE_ENABLED &&
    c.res.status === 200 &&
    (path === '/api/auth/callback' || path === '/api/auth/callback/receive.js')
  )
    c.header('Content-Security-Policy', callbackReceiverCsp);
});
app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
      // Official embeds only, path-limited (src/shared/embed.ts embedFrameUrl).
      frameSrc: [
        'https://www.youtube-nocookie.com',
        'https://www.google.com/maps/embed',
        'https://www.instagram.com/p/',
      ],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
    },
    referrerPolicy: 'no-referrer',
  }),
);
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  await next();
});
// Retired paths must reach the Worker before the static SPA fallback, even if stale files remain.
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (
    path === '/api/auth/draft-trial' ||
    path.startsWith('/api/auth/draft-trial/') ||
    path === '/api/auth/pilot' ||
    path === '/api/auth/pilot.js' ||
    path.startsWith('/api/auth/pilot/') ||
    path === '/trial-assets' ||
    path.startsWith('/trial-assets/')
  )
    return c.text('Not found', 404, {
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
    });
  await next();
});
// Usage measurement (docs/loop/GROWTH.md): no cookies, sessions or D1; one row to Analytics Engine.
app.use('/api/usage', async (c, next) => {
  const response = await handleUsage(c.req.raw, (c.env as Env & UsageBindings).USAGE);
  if (response) return response;
  await next();
});
// 公開・改稿・停止・運営の判断などの書き込みの後に、意味検索の索引の印を消化する（あれば）。
// 印は D1 の trigger が同じ文で付けるので、どの書き込み経路でも漏れない。ここは早く反映するための近道で、
// 取りこぼしても 15 分ごとの cron が消化する。
app.use('*', async (c, next) => {
  await next();
  const path = new URL(c.req.url).pathname;
  if (
    c.req.method !== 'GET' &&
    c.req.method !== 'HEAD' &&
    c.res.status < 400 &&
    (path.startsWith('/api/private/') ||
      path.startsWith('/api/newsroom/') ||
      path === '/api/mcp' ||
      path === '/mcp')
  ) {
    const wait = waitUntilOf(c);
    wait?.(syncSearchVectors(c.env.DB, c.env as Env & SearchBindings).catch(() => {}));
  }
});
// Agent metadata lives under /.well-known, so this runs before the /api/* composition.
app.use('*', async (c, next) => {
  if (!(OAUTH_HTTP_RELEASE_ENABLED && ORDINARY_DRAFT_HTTP_RELEASE_ENABLED)) return next();
  const response = await createAgentHandler(
    c.env.DB,
    (c.env as Env & OAuthBindings).AUTH_ORIGIN ?? '',
    {
      enabled: AGENT_MCP_RELEASE_ENABLED,
      tasteEnabled: TASTE_LEDGER_RELEASE_ENABLED,
      search: c.env as Env & SearchBindings,
    },
  )(c.req.raw);
  if (response) return response;
  await next();
});
// Hub の AI 記者（worker/newsroom.ts）：運営の鍵だけで、AI 記者の1アカウントの記事を書く・公開する。
app.use('/api/newsroom/*', async (c, next) => {
  const response = await createNewsroomHandler(
    c.env.DB,
    (c.env as Env & OAuthBindings).AUTH_ORIGIN ?? '',
    c.env as Env & NewsroomBindings,
  )(c.req.raw);
  if (response) return response;
  await next();
});
app.use('/api/*', async (c, next) => {
  {
    const response = await createOAuthHttpHandler(c.env.DB, c.env as Env & OAuthBindings, {
      enabled: OAUTH_HTTP_RELEASE_ENABLED,
      authorizationJson: true,
      accountLanding: true,
    })(c.req.raw);
    if (response) return response;
  }
  if (OAUTH_HTTP_RELEASE_ENABLED) {
    const origin = (c.env as Env & OAuthBindings).AUTH_ORIGIN ?? '';
    const response = await createEnrollmentHandler(c.env.DB, origin)(c.req.raw);
    if (response) return response;
    const authoring = await createOrdinaryDraftHandler(c.env.DB, origin, {
      enabled: ORDINARY_DRAFT_HTTP_RELEASE_ENABLED,
      operatorIds: parseModerationOperators(c.env as Env & ModerationBindings),
      mediaBucket: mediaBucket(c.env),
      // 記事・作品の検索（/api/search）。意味検索の binding と、時間切れ後も続ける waitUntil。
      search: c.env as Env & SearchBindings,
      aiAssist: c.env as Env & AiAssistBindings,
      waitUntil: waitUntilOf(c),
    })(c.req.raw);
    if (authoring) return authoring;
  }
  await next();
});
app.get('/api/service-info', (c) => c.json(publicServiceInfo(c.env as Env & ServiceInfoBindings)));
app.get('/api/health', (c) =>
  c.json({
    status: 'ok',
    stage: 'development-preview',
    writesEnabled: OAUTH_HTTP_RELEASE_ENABLED && ORDINARY_DRAFT_HTTP_RELEASE_ENABLED,
  }),
);
app.get('/api/catalog', async (c) => {
  // Explicit public projection: no identity, emails, drafts, history, or report data.
  const rows = await c.env.DB.prepare(
    "SELECT id, kind, title, summary, body, tags_json, author_id, audience, prerequisite, outcome, updated_at, minutes, related_ids_json FROM content WHERE status = 'published' AND is_sample = 1 ORDER BY updated_at DESC LIMIT 100",
  ).all<ContentRow>();
  const authors = await c.env.DB.prepare(
    "SELECT id, display_name, department, year_label, bio, initials FROM public_profiles WHERE is_sample = 1 AND id IN (SELECT author_id FROM content WHERE status = 'published' AND is_sample = 1)",
  ).all<ProfileRow>();
  const entries: Entry[] = rows.results.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    summary: r.summary,
    body: r.body,
    tags: JSON.parse(r.tags_json),
    authorId: r.author_id,
    audience: r.audience,
    prerequisite: r.prerequisite,
    outcome: r.outcome,
    updatedAt: r.updated_at,
    minutes: r.minutes,
    relatedIds: JSON.parse(r.related_ids_json),
  }));
  const profiles: Profile[] = authors.results.map((r) => ({
    id: r.id,
    name: r.display_name,
    department: r.department,
    year: r.year_label,
    bio: r.bio,
    initials: r.initials,
  }));
  return c.json({ mode: 'sample', entries, profiles } satisfies Catalog);
});
// No user-generated writes until authentication, privacy and moderation pass their gates.
app.all('/api/*', (c) => c.json({ error: 'この操作は利用できません。' }, 405));
app.onError((_err, c) =>
  c.json({ error: '読み込みに失敗しました。時間をおいて再度お試しください。' }, 503),
);
interface ContentRow {
  id: string;
  kind: 'article' | 'project';
  title: string;
  summary: string;
  body: string;
  tags_json: string;
  author_id: string;
  audience: string;
  prerequisite: string;
  outcome: string;
  updated_at: string;
  minutes: number;
  related_ids_json: string;
}
interface ProfileRow {
  id: string;
  display_name: string;
  department: string;
  year_label: string;
  bio: string;
  initials: string;
}
// Hono's onError handles Error instances; bindings can reject with any JavaScript value.
// Keep that value opaque, including cross-realm Errors, and never hand it to a logger.
export default {
  async scheduled(event, env, ctx) {
    if (OAUTH_HTTP_RELEASE_ENABLED && event.cron === AUTH_MAINTENANCE_CRON)
      ctx.waitUntil(
        runProductionAuthMaintenance(env.DB, (env as Env & OAuthBindings).AUTH_ORIGIN ?? ''),
      );
    // Email dispatch keeps its own authoring/operator/binding conditions.
    if (!OAUTH_HTTP_RELEASE_ENABLED || !ORDINARY_DRAFT_HTTP_RELEASE_ENABLED) return;
    if (AGENT_MCP_RELEASE_ENABLED && event.cron === AUTH_MAINTENANCE_CRON)
      ctx.waitUntil(cleanupAgentConnections(env.DB).catch(() => {}));
    // 意味検索の索引の印を消化する（既存の公開分の初回の埋め込みもここで進む）。
    if (event.cron === AUTH_MAINTENANCE_CRON)
      ctx.waitUntil(drainSearchVectors(env.DB, env as Env & SearchBindings).catch(() => {}));
    if (event.cron === AUTH_MAINTENANCE_CRON)
      ctx.waitUntil(pruneLinkPreviews(env.DB).catch(() => {}));
    if (event.cron === AUTH_MAINTENANCE_CRON)
      ctx.waitUntil(pruneAiAssistUsage(env.DB).catch(() => {}));
    // The audit runs after the backfill so it counts what this run copied (#249).
    if (event.cron === AUTH_MAINTENANCE_CRON && mediaBucket(env))
      ctx.waitUntil(
        maintainMediaObjects(env.DB, mediaBucket(env))
          .catch(() => {})
          .then(() => auditMediaObjectsIfDue(env.DB, mediaBucket(env))),
      );
    if (!parseModerationOperators(env as Env & ModerationBindings).length) return;
    const options = moderationEmailOptions(
      env as Env & ModerationEmailBindings,
      (env as Env & OAuthBindings).AUTH_ORIGIN ?? '',
    );
    if (options) ctx.waitUntil(dispatchModerationEmails(env.DB, options));
  },
  async fetch(request: Request, env: Env, ctx?: ExecutionContext) {
    try {
      // G03: listed public pages bypass Hono so they keep the static pages' security headers.
      const page = await indexablePage(request, env as Env & OAuthBindings);
      if (page) return page;
      // G05: robots.txt and sitemap.xml name the canonical origin, so the worker writes them.
      const file = await siteFile(request, env as Env & OAuthBindings);
      if (file) return file;
      // Link cards (DECISIONS 2026-11-29): own security headers, image copies served same-origin.
      const origin = (env as Env & OAuthBindings).AUTH_ORIGIN ?? '';
      const preview = await createLinkPreviewHandler(env.DB, origin, {
        signedIn: signedInGate(env.DB, origin),
      })(request);
      if (preview) return preview;
      return await app.fetch(request, env, ctx);
    } catch {
      return new Response(
        JSON.stringify({ error: '読み込みに失敗しました。時間をおいて再度お試しください。' }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'Cache-Control': 'private, no-store',
            Vary: 'Cookie',
            'Content-Security-Policy':
              "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src https://www.youtube-nocookie.com https://www.google.com/maps/embed https://www.instagram.com/p/; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Origin-Agent-Cluster': '?1',
            'Referrer-Policy': 'no-referrer',
            'Strict-Transport-Security': 'max-age=15552000; includeSubDomains',
            'X-Content-Type-Options': 'nosniff',
            'X-DNS-Prefetch-Control': 'off',
            'X-Download-Options': 'noopen',
            'X-Frame-Options': 'SAMEORIGIN',
            'X-Permitted-Cross-Domain-Policies': 'none',
            'X-XSS-Protection': '0',
            'X-Robots-Tag': 'noindex, nofollow',
          },
        },
      );
    }
  },
} satisfies ExportedHandler<Env>;
