// Local-only, ephemeral HTTPS/browser fixture. No Wrangler config or persisted DB is used.
import { build as viteBuild } from 'vite';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { enrollmentWindow } from '../src/shared/enrollment.ts';
await viteBuild({
  configFile: resolve('vite.config.ts'),
  define: { __ACCOUNT_UI_RELEASE_ENABLED__: true, __AUTHORING_UI_RELEASE_ENABLED__: true },
  build: {
    outDir: resolve('.generation-preview'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        app: resolve('index.html'),
        generation: resolve('tests/generation-editor/index.html'),
      },
    },
  },
});
await build({
  entryPoints: ['tests/fixtures/session-browser-worker.ts'],
  outfile: '.worker/session-browser.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  loader: { '.sql': 'text', '.wasm': 'copy' },
});
await build({
  entryPoints: ['tests/helpers/google-fixtures.ts'],
  outfile: '.worker/browser-google.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
});
const { googleFixture } = await import('../.worker/browser-google.mjs');
const signer = await googleFixture();
// Mirror Static Assets headers instead of silently testing a less restrictive document.
// The wildcard rule comes first; the later path rules (writing-kit Content-Type) only touch files
// these journeys do not open. Fail if the wildcard block needs a parser update.
const headerLines = readFileSync('.generation-preview/_headers', 'utf8')
  .split(/\r?\n\r?\n/)[0]
  .trimEnd()
  .split(/\r?\n/);
if (headerLines.shift() !== '/*' || headerLines.some((line) => !/^  [^:\s]+: .+$/.test(line)))
  throw Error('Unsupported fixture asset header rules');
const assetHeaders = Object.fromEntries(
  headerLines.map((line) => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  }),
);
const tokens = new Map(),
  gates = new Map();
const gate = (tag) => {
  if (!gates.has(tag)) {
    let release;
    const promise = new Promise((r) => (release = r));
    gates.set(tag, { promise, release, entered: false });
  }
  return gates.get(tag);
};
let mf,
  initialized = false;
const control = async (r) => {
  const u = new URL(r.url),
    tag = u.searchParams.get('tag');
  if (u.pathname === '/__control/health')
    return new Response(initialized ? 'ready' : 'initializing', {
      status: initialized ? 200 : 503,
    });
  if (u.pathname === '/pause') {
    const g = gate(tag);
    g.entered = true;
    await g.promise;
    return new Response('released');
  }
  if (u.pathname === '/__control/ready') return Response.json({ entered: gate(tag).entered });
  if (u.pathname === '/__control/release') {
    gate(tag).release();
    return new Response('released');
  }
  if (u.pathname === '/__control/token') {
    // The fixture's iat is fixed at server start; a suite longer than its 600s lifetime
    // would otherwise sign already-expired tokens, so each token is issued at sign time.
    const issuedAt = Math.floor(Date.now() / 1000);
    tokens.set(
      u.searchParams.get('state'),
      await signer.sign({
        iat: issuedAt,
        exp: issuedAt + 600,
        sub: u.searchParams.get('actor'),
        email: u.searchParams.get('actor') + '@st.kobedenshi.ac.jp',
        nonce: u.searchParams.get('nonce'),
        // outside=1: a genuine personal Google account (no hd, non-school email domain).
        ...(u.searchParams.get('outside') === '1'
          ? { hd: undefined, email: u.searchParams.get('actor') + '@gmail.com' }
          : {}),
        // Google profile claims the app must never publish (C05 checks they stay off public pages).
        name: 'GOOGLE_NAME_CANARY',
        given_name: 'GOOGLE_GIVEN_CANARY',
        family_name: 'GOOGLE_FAMILY_CANARY',
        picture: 'https://lh3.googleusercontent.com/a/GOOGLE_PICTURE_CANARY',
      }),
    );
    return new Response('ready');
  }
  if (u.pathname === '/__control/media-object') {
    // Test-only: whether the private bucket holds bytes for one image id (no bytes are returned).
    const image = u.searchParams.get('id') ?? '';
    if (!/^[0-9a-f-]{36}$/.test(image)) return new Response('bad id', { status: 400 });
    const listed = await (await mf.getR2Bucket('MEDIA_BUCKET')).list({ prefix: `media/${image}/` });
    return Response.json({ objects: listed.objects.length });
  }
  if (u.pathname === '/__control/taste-ledger') {
    // Test-only: gives one fictional student a ledger, as their agent would over MCP (#243).
    const subject = u.searchParams.get('actor') ?? '';
    if (!/^fictional-[A-Za-z0-9-]{1,100}$/.test(subject))
      return new Response('bad actor', { status: 400 });
    const line = (kind, text) => ({ kind, text, basis: 'reviews', count: 3, date: '2026-11-23' });
    const lines = [
      line('writing', '結論を見出しの直後に書く'),
      line('writing', '手順は番号つきの箇条書きにする'),
      line('app', '設定はアイコンで足りる'),
    ];
    const done = await (
      await mf.getD1Database('DB')
    )
      .prepare(
        'INSERT INTO agent_taste_ledgers(account_id,version,lines_json,updated_at_ms) SELECT id,1,?,? FROM private_accounts WHERE google_subject=?',
      )
      .bind(JSON.stringify(lines), Date.now() - 1000, subject)
      .run();
    return new Response(done.meta.changes === 1 ? 'seeded' : 'no account', {
      status: done.meta.changes === 1 ? 200 : 404,
    });
  }
  if (u.pathname === '/__control/expire') {
    await (
      await mf.getD1Database('DB')
    )
      .prepare('UPDATE auth_browser_contexts SET expires_at_ms=created_at_ms+1')
      .run();
    return new Response('expired');
  }
  return new Response('unknown', { status: 404 });
};
mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: [
      { type: 'ESModule', path: '.worker/session-browser.js' },
      ...readdirSync('.worker')
        .filter((name) => name.endsWith('.wasm'))
        .map((name) => ({ type: 'CompiledWasm', path: '.worker/' + name })),
    ],
    compatibilityDate: '2026-11-03',
    host: '127.0.0.1',
    port: 8790,
    https: true,
    d1Databases: ['DB'],
    // Production binds a private R2 bucket for image bytes (#12); browser checks use the same shape.
    r2Buckets: ['MEDIA_BUCKET'],
    outboundService: async (r) => {
      const u = new URL(r.url);
      if (u.hostname === 'fixture-assets.invalid') {
        const path =
          u.pathname === '/lab/account'
            ? 'tests/generation-editor/index.html'
            : [
                  '/',
                  '/search',
                  '/signup',
                  '/login',
                  '/account',
                  '/history',
                  '/bookmarks',
                  '/drafts',
                  '/works',
                  '/works/new',
                  '/moderation',
                  '/guide',
                  '/about',
                  '/agents',
                ].includes(u.pathname) ||
                /^\/(?:(?:articles|projects)\/[A-Za-z0-9_-]{1,128}|students\/[A-Za-z0-9_-]{1,128}(?:\/(?:likes|works))?)$/.test(
                  u.pathname,
                )
              ? 'index.html'
              : u.pathname.slice(1);
        if (
          !/^(?:index\.html|tests\/generation-editor\/index\.html|assets\/[A-Za-z0-9_.-]+|llms\.txt|agent-kit\/ksh-article\/(?:SKILL\.md|scripts\/session_index\.py))$/.test(
            path,
          )
        )
          throw Error('Invalid fixture asset');
        return new Response(readFileSync('.generation-preview/' + path), {
          headers: {
            ...assetHeaders,
            'Content-Type': path.endsWith('.js')
              ? 'text/javascript'
              : path.endsWith('.css')
                ? 'text/css'
                : path.endsWith('.md')
                  ? 'text/markdown; charset=utf-8'
                  : /\.(?:txt|py)$/.test(path)
                    ? 'text/plain; charset=utf-8'
                    : 'text/html',
          },
        });
      }
      if (u.hostname === 'fixture-control.invalid') return control(r);
      if (r.url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json(signer.jwks);
      if (r.url === 'https://oauth2.googleapis.com/token') {
        const f = new URLSearchParams(await r.text());
        return Response.json({ id_token: tokens.get(f.get('code')) });
      }
      throw Error('Unexpected outbound request blocked: ' + u.origin);
    },
  }),
);
const db = await mf.getD1Database('DB');
for (const f of [
  '0001_discovery.sql',
  '0002_sample_content.sql',
  '0003_oauth_attempts.sql',
  '0004_private_sessions.sql',
  '0005_private_article_drafts.sql',
  '0006_article_reports.sql',
  '0007_article_publications.sql',
  '0008_article_likes.sql',
  '0009_standalone_projects.sql',
  '0010_project_reports.sql',
  '0011_publication_stops.sql',
  '0012_browser_session_order.sql',
  '0016_self_declared_enrollment.sql',
  '0017_self_registration.sql',
  '0018_article_moderation_decisions.sql',
  '0019_moderation_notifications.sql',
  '0020_private_images.sql',
  '0021_project_moderation.sql',
  '0022_article_revisions.sql',
  '0023_private_reading_history.sql',
  '0024_project_article_links.sql',
  '0025_project_technologies.sql',
  '0026_project_report_threshold.sql',
  '0027_profile_reports.sql',
  '0028_profile_avatars.sql',
  '0029_agent_connections.sql',
  '0030_editorial_reviews.sql',
  '0031_media_objects.sql',
  '0032_media_limits_raise.sql',
  '0033_taste_ledgers.sql',
  '0034_taste_shares.sql',
  '0035_media_object_audits.sql',
  '0036_project_snapshot_no_delete.sql',
  '0037_project_snapshot_ignore_draft_replace.sql',
  '0038_project_snapshot_columns_immutable.sql',
  '0039_media_bytes.sql',
  '0040_project_snapshot_rowid_immutable.sql',
  '0041_session_long_lifetime.sql',
  '0042_auth_command_context_skew.sql',
  '0043_project_stage.sql',
  '0044_editorial_draft_reviews.sql',
  '0045_media_payload_optional.sql',
  '0046_project_journal_links.sql',
  '0047_editorial_draft_marks.sql',
  '0048_agent_draft_projects.sql',
  '0049_protected_tables_no_replace.sql',
  '0050_media_payload_erasable.sql',
  '0051_agent_project_draft_origins.sql',
  '0052_profile_links.sql',
  '0053_card_images.sql',
  '0054_media_audit_retained.sql',
  '0055_private_bookmarks.sql',
  '0058_search_index.sql',
  '0059_comments.sql',
  '0060_ai_disclosures.sql',
  '0061_questions.sql',
  '0062_ai_assist_usage.sql',
  '0063_ai_publishing.sql',
  '0064_writing_chat_turns.sql',
  '0066_writing_chat_speaker.sql',
  '0067_writing_canvas_layout.sql',
  '0068_writing_chat_requests.sql',
]) {
  const sql = readFileSync('migrations/' + f, 'utf8');
  const parts = sql.includes('-- @statement')
    ? sql.split('-- @statement')
    : sql.replace(/^--.*$/gm, '').split(/;\s*(?:\n|$)/);
  for (const part of parts) if (part.replace(/^--.*$/gm, '').trim()) await db.prepare(part).run();
}
for (const actor of ['fictional-browser-a', 'fictional-browser-b'])
  await db
    .prepare('INSERT INTO private_accounts VALUES(?,?,?,?,?,?)')
    .bind(actor, actor, actor + '@st.kobedenshi.ac.jp', 'active', 0, Date.now())
    .run();
const fixtureNow = Date.now(),
  fixtureDate = new Date(fixtureNow + 9 * 3600000),
  fixtureYear = fixtureDate.getUTCFullYear() - (fixtureDate.getUTCMonth() < 3 ? 1 : 0),
  fixtureWindow = enrollmentWindow({
    admissionYear: fixtureYear - 1,
    graduationYear: fixtureYear + 1,
  });
for (const actor of ['fictional-browser-a', 'fictional-browser-b'])
  await db
    .prepare('INSERT INTO private_enrollment_periods VALUES(?,?,?,?,?,1,1,?)')
    .bind(
      actor,
      fixtureYear - 1,
      fixtureYear + 1,
      fixtureWindow.startsAtMs,
      fixtureWindow.endsAtMs,
      fixtureNow,
    )
    .run();
initialized = true;
await mf.ready;
console.log('Local HTTPS generation fixture ready');
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, async () => {
    await mf.dispose();
    process.exit(0);
  });
