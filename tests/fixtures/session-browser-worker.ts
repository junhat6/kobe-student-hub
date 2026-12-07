import productionApp from '../../worker/index';
import type { ServiceInfoBindings } from '../../worker/service-info';
import { createEnrollmentHandler } from '../../worker/enrollment-http';
import { createOrdinaryDraftHandler } from '../../worker/ordinary-drafts-http';
import { createPrivateProfileHandler } from '../../worker/profile-http';
import { createPrivateProjectHandler } from '../../worker/projects-http';
import { createPrivateOwnPublicationsHandler } from '../../worker/own-publications-http';
import { createOAuthHttpHandler } from '../../worker/auth/oauth-http';
import { SessionStore } from '../../worker/auth/sessions';
import { createAgentHandler } from '../../worker/agent/http';
import { AGENT_MCP_RELEASE_ENABLED } from '../../src/shared/agent-release';
import { fictionalAi } from './fictional-ai';
const origin = 'https://127.0.0.1:8790';
export default {
  async fetch(request: Request, env: { DB: D1Database; MEDIA_BUCKET?: R2Bucket }) {
    const u = new URL(request.url);
    if (u.pathname.startsWith('/__control/'))
      return fetch('https://fixture-control.invalid' + u.pathname + u.search, {
        method: request.method,
      });
    const result = await createOAuthHttpHandler(
      env.DB,
      {
        AUTH_ORIGIN: origin,
        GOOGLE_CLIENT_ID: 'fixture-web-client.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'synthetic-browser-only',
        OAUTH_COOKIE_KEY: 'FxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxc',
      },
      { enabled: true, authorizationJson: true, accountLanding: true },
    )(request);
    if (result) {
      const hold =
        (u.pathname === '/api/auth/callback' &&
          request.method === 'POST' &&
          request.headers.get('Origin') === origin) ||
        (u.pathname === '/api/auth/callback/complete' && request.method === 'GET')
          ? request.headers.get('X-Test-Callback-Hold')
          : null;
      if (hold && result.headers.has('Set-Cookie'))
        await fetch('https://fixture-control.invalid/pause?tag=' + encodeURIComponent(hold));
      return result;
    }
    if (u.pathname === '/fixture/private') {
      const s = await new SessionStore(env.DB, origin).inspect(request);
      return s.kind === 'authenticated'
        ? Response.json({ actor: s.actor.accountId, privateMarker: 'PRIVATE-' + s.actor.accountId })
        : Response.json({ error: 'authentication_required' }, { status: 401 });
    }
    // Test-only operator: a browser context names its fictional subject in a header, and the
    // fixture resolves that to the account id the production allowlist would contain.
    const operatorSubject = request.headers.get('X-Test-Operator-Subject');
    const operator = operatorSubject
      ? await env.DB.prepare('SELECT id FROM private_accounts WHERE google_subject=?')
          .bind(operatorSubject)
          .first<{ id: string }>()
      : null;
    const ordinaryDraft = await createOrdinaryDraftHandler(env.DB, origin, {
      enabled: true,
      // Same shape as production: new image bytes go to the private bucket (#12).
      mediaBucket: env.MEDIA_BUCKET,
      // AI writing help (DECISIONS 2026-12-07) answers with fixed fictional text in the fixture.
      aiAssist: { AI: fictionalAi },
      ...(operator ? { operatorIds: [operator.id] } : {}),
    })(request);
    if (ordinaryDraft) return ordinaryDraft;
    // Same gate as production: closed, these paths fall through to the generic 404 below.
    const agent = await createAgentHandler(env.DB, origin, {
      enabled: AGENT_MCP_RELEASE_ENABLED,
    })(request);
    if (agent) return agent;
    for (const handler of [
      createEnrollmentHandler,
      createPrivateProfileHandler,
      createPrivateProjectHandler,
      createPrivateOwnPublicationsHandler,
    ]) {
      const r = await handler(env.DB, origin)(request);
      if (r) return r;
    }
    if (u.pathname === '/api/service-info') {
      const bindings: Env & ServiceInfoBindings = {
        ...(env as Env),
        PUBLIC_CONTACT_URL: request.headers.get('X-Test-Public-Contact') ?? undefined,
      };
      return productionApp.fetch(request, bindings);
    }
    if (u.pathname === '/api/catalog' || u.pathname === '/api/health')
      return productionApp.fetch(request, env as Env);
    if (u.pathname.startsWith('/api/'))
      return Response.json({ error: 'unavailable' }, { status: 404 });
    if (
      [
        '/',
        '/search',
        '/signup',
        '/login',
        '/account',
        '/history',
        '/drafts',
        '/works',
        '/works/new',
        '/moderation',
        '/guide',
        '/about',
        '/lab/account',
        '/agents',
        '/llms.txt',
        '/agent-kit/ksh-article/SKILL.md',
        '/agent-kit/ksh-article/scripts/session_index.py',
      ].includes(u.pathname) ||
      /^\/(?:(?:articles|projects)\/[A-Za-z0-9_-]{1,128}|students\/[A-Za-z0-9_-]{1,128}(?:\/(?:likes|works))?)$/.test(
        u.pathname,
      ) ||
      u.pathname.startsWith('/assets/')
    )
      return fetch('https://fixture-assets.invalid' + u.pathname);
    // Mirror production's single-page-application fallback so unknown and malformed URLs
    // reach the app's own "not found" screen instead of a fixture-only page.
    return fetch('https://fixture-assets.invalid/');
  },
};
