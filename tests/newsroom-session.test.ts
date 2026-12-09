import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { workerModules } from './helpers/worker-modules';
import { newsroomBrowserPath, NEWSROOM_LIVE_SESSIONS } from '../worker/auth/newsroom-scope';

// Hub の AI 記者のブラウザのセッション（worker/auth/newsroom-session.ts、DECISIONS 2026-12-09）。
// 鍵で1時間のセッションを作り、記事の下書きの口だけで使える。ほかの口には未ログインとして見える。
const ORIGIN = 'https://app.example.invalid';
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const KEY = 'ksh_nr_' + randomBytes(32).toString('base64url');
const KEY_HASH = createHash('sha256').update(KEY).digest('hex');
let mf: Miniflare;
type Http = {
  status: number;
  headers: Record<string, string>;
  setCookies?: string[];
  body: string;
} | null;

async function call<T>(input: Record<string, unknown>): Promise<T> {
  return (await (
    await mf.dispatchFetch('https://fixture.test', {
      method: 'POST',
      body: JSON.stringify({ now: NOW, ...input }),
    })
  ).json()) as T;
}
const db = () => mf.getD1Database('DB');
async function sessionCall(
  method: string,
  init: { key?: string | null; now?: number; keyHash?: string; body?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (init.key !== null) headers.Authorization = 'Bearer ' + (init.key ?? KEY);
  const r = await call<Http>({
    action: 'newsroom',
    url: ORIGIN + '/api/newsroom/session',
    method,
    headers,
    body: init.body,
    keyHash: init.keyHash ?? KEY_HASH,
    now: init.now ?? NOW,
  });
  return r!;
}
/** The two cookies a browser would store from the Set-Cookie lines. */
const cookieHeader = (setCookies: string[]) => setCookies.map((c) => c.split(';')[0]).join('; ');
async function browser(
  cookies: string,
  path: string,
  init: { method?: string; csrf?: string; body?: unknown; now?: number } = {},
) {
  const headers: Record<string, string> = { Cookie: cookies, Origin: ORIGIN };
  if (init.csrf) headers.Authorization = 'Bearer csrf.' + init.csrf;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await call<Http>({
    action: 'browser',
    url: ORIGIN + path,
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    now: init.now ?? NOW,
  });
  return { status: r?.status ?? 0, json: r?.body ? JSON.parse(r.body) : null };
}
async function login(now = NOW) {
  const r = await sessionCall('POST', { now });
  expect(r.status).toBe(201);
  const cookies = cookieHeader(r.setCookies!);
  const s = await browser(cookies, '/api/private/session', { now });
  expect(s.status).toBe(200);
  return { cookies, csrf: s.json.csrfToken as string };
}

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules('.worker/newsroom-session-test.js'),
      compatibilityDate: '2026-11-03',
      d1Databases: ['DB'],
    }),
  );
  const d = await mf.getD1Database('DB');
  for (const file of readdirSync('migrations')
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    const raw = readFileSync('migrations/' + file, 'utf8');
    const statements = (
      raw.includes('-- @statement') ? raw.split(/^-- @statement\s*$/m) : raw.split(/;\s*(?:\n|$)/)
    )
      .map((sql) => sql.replace(/^--.*$/gm, '').trim())
      .filter(Boolean);
    await d.batch(statements.map((sql) => d.prepare(sql)));
  }
});
afterAll(async () => {
  await mf?.dispose();
});

describe('POST /api/newsroom/session', () => {
  it('needs the newsroom key and the configured secret', async () => {
    expect((await sessionCall('POST', { key: null })).status).toBe(401);
    expect(
      (await sessionCall('POST', { key: 'ksh_nr_' + randomBytes(32).toString('base64url') }))
        .status,
    ).toBe(401);
    expect((await sessionCall('POST', { keyHash: '' })).status).toBe(404);
    expect((await sessionCall('GET')).status).toBe(405);
    expect((await sessionCall('POST', { body: '{}' })).status).toBe(400);
  });

  it('answers only with browser-session cookies and the one-hour expiry', async () => {
    const r = await sessionCall('POST');
    expect(r.status).toBe(201);
    expect(JSON.parse(r.body)).toEqual({ expiresAt: NOW + HOUR });
    expect(r.setCookies).toHaveLength(2);
    expect(r.setCookies!.map((c) => c.split('=')[0]).sort()).toEqual([
      '__Host-kobe-browser',
      '__Host-kobe-session',
    ]);
    for (const c of r.setCookies!) {
      expect(c).toMatch(/^[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
      expect(r.body).not.toContain(c.split(';')[0].split('=')[1]);
    }
    expect(r.headers['cache-control']).toBe('no-store');
    const row = await (
      await db()
    )
      .prepare(
        "SELECT account_id,expires_at_ms-created_at_ms span,attempt_hash FROM auth_sessions WHERE account_id='hub-ai-newsroom' ORDER BY created_at_ms DESC LIMIT 1",
      )
      .first();
    expect(row).toEqual({ account_id: 'hub-ai-newsroom', span: HOUR, attempt_hash: null });
    await sessionCall('DELETE');
  });
});

describe('the newsroom browser session', () => {
  it('writes and reads its own article drafts as the AI writer', async () => {
    const s = await login();
    const created = await browser(s.cookies, '/api/private/drafts', {
      method: 'POST',
      csrf: s.csrf,
      body: { title: 'AI 記者の下書き', body: '本文' },
    });
    expect(created.status).toBe(201);
    const owner = await (
      await db()
    )
      .prepare('SELECT owner_account_id FROM private_article_drafts WHERE id=?')
      .bind(created.json.id)
      .first<{ owner_account_id: string }>();
    expect(owner?.owner_account_id).toBe('hub-ai-newsroom');
    const updated = await browser(s.cookies, '/api/private/drafts/' + created.json.id, {
      method: 'PUT',
      csrf: s.csrf,
      body: { title: 'AI 記者の下書き', body: '直した本文', expectedVersion: 1 },
    });
    expect(updated.status).toBe(200);
    const deleted = await browser(s.cookies, '/api/private/drafts/' + created.json.id, {
      method: 'DELETE',
      csrf: s.csrf,
      body: { expectedVersion: 2 },
    });
    expect(deleted.status).toBe(200);
    await sessionCall('DELETE');
  });

  it('cannot change or delete a draft the AI writer already published, nor lower its 「AI が生成」 mark', async () => {
    const api = async (path: string, method: string, body?: unknown) => {
      const r = await call<Http>({
        action: 'newsroom',
        url: ORIGIN + '/api/newsroom/articles' + path,
        method,
        headers: {
          Authorization: 'Bearer ' + KEY,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        keyHash: KEY_HASH,
      });
      return { status: r!.status, json: r!.body ? JSON.parse(r!.body) : null };
    };
    const draft = await api('', 'POST', {
      title: '公開する AI 記者の記事',
      body: '公開の本文です。',
    });
    expect(draft.status).toBe(201);
    const published = await api('/' + draft.json.id + '/publish', 'POST', {
      expectedVersion: 1,
      summary: '概要',
      tags: ['ハブ'],
    });
    expect(published.status).toBe(201);
    const s = await login();
    const disclosure = await browser(
      s.cookies,
      '/api/private/ai-disclosures/articles/' + draft.json.id,
      {
        method: 'PUT',
        csrf: s.csrf,
        body: { level: 'none' },
      },
    );
    expect(disclosure.status).not.toBe(200);
    const removed = await browser(s.cookies, '/api/private/drafts/' + draft.json.id, {
      method: 'DELETE',
      csrf: s.csrf,
      body: { expectedVersion: 1 },
    });
    expect(removed.status).not.toBe(200);
    const changed = await browser(s.cookies, '/api/private/drafts/' + draft.json.id, {
      method: 'PUT',
      csrf: s.csrf,
      body: { title: '書き換え', body: '書き換え', expectedVersion: 1 },
    });
    expect(changed.status).not.toBe(200);
    const row = await (
      await db()
    )
      .prepare(
        'SELECT d.version,r.content_id,a.level FROM private_article_drafts d JOIN article_publications r ON r.draft_id=d.id LEFT JOIN article_ai_disclosures a ON a.draft_id=d.id WHERE d.id=?',
      )
      .bind(draft.json.id)
      .first();
    expect(row).toMatchObject({ version: 1, level: 'generated' });
    // 鍵の口の revise は今までどおり通る（下書きの版がずれていない）。
    expect(
      (
        await api('/' + draft.json.id + '/revise', 'POST', {
          title: '公開する AI 記者の記事',
          body: '直した公開の本文です。',
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    await sessionCall('DELETE');
  });

  it('is signed out everywhere outside article drafts', async () => {
    const s = await login();
    for (const [path, method, body] of [
      ['/api/private/enrollment', 'GET'],
      ['/api/private/enrollment', 'PUT', { admissionYear: 2025, graduationYear: 2027 }],
      ['/api/private/profile', 'PUT', { displayName: 'x' }],
      ['/api/private/profile', 'PATCH', { displayName: 'x' }],
      ['/api/private/bookmarks', 'GET'],
      ['/api/private/publications/00000000-0000-4000-8000-000000000001', 'POST', {}],
      ['/api/private/project-drafts', 'POST', { title: 't', body: 'b' }],
      ['/api/private/reading-history', 'GET'],
      ['/api/private/agent-connections', 'GET'],
      [
        '/api/private/media/articles/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002',
        'PUT',
      ],
      ['/api/private/card-images/articles/00000000-0000-4000-8000-000000000001', 'PUT', {}],
    ] as const) {
      const r = await browser(s.cookies, path, { method, csrf: s.csrf, body });
      expect([401, 403, 404, 405], `${method} ${path} → ${r.status}`).toContain(r.status);
    }
    // 在籍の登録が通っていないこと（記事以外の口を開く手段にならない）。
    const periods = await (
      await db()
    )
      .prepare(
        "SELECT count(*) n FROM private_enrollment_periods WHERE owner_account_id='hub-ai-newsroom'",
      )
      .first<{ n: number }>();
    expect(periods?.n).toBe(0);
    await sessionCall('DELETE');
  });

  it('ends after one hour and on DELETE', async () => {
    const s = await login();
    expect((await browser(s.cookies, '/api/private/session', { now: NOW + HOUR })).status).toBe(
      401,
    );
    const t = await login();
    const revoked = await sessionCall('DELETE');
    expect(JSON.parse(revoked.body).revoked).toBeGreaterThanOrEqual(1);
    expect((await browser(t.cookies, '/api/private/session')).status).toBe(401);
  });

  it(`keeps at most ${NEWSROOM_LIVE_SESSIONS} live sessions`, async () => {
    for (let i = 0; i < NEWSROOM_LIVE_SESSIONS; i++)
      expect((await sessionCall('POST')).status).toBe(201);
    expect((await sessionCall('POST')).status).toBe(409);
    await sessionCall('DELETE');
    expect((await sessionCall('POST')).status).toBe(201);
    await sessionCall('DELETE');
  });

  it('is refused while the AI writer account is suspended', async () => {
    const d = await db();
    await d
      .prepare("UPDATE private_accounts SET status='suspended' WHERE id='hub-ai-newsroom'")
      .run();
    expect((await sessionCall('POST')).status).toBe(409);
    await d.prepare("UPDATE private_accounts SET status='active' WHERE id='hub-ai-newsroom'").run();
  });
});

describe('newsroomBrowserPath', () => {
  it('opens article draft paths only', () => {
    for (const p of [
      '/api/private/session',
      '/api/private/drafts',
      '/api/private/drafts/x',
      '/api/private/writing-chat/x',
      '/api/private/ai-assist/x',
      '/api/private/media/articles/x/y',
      '/api/private/media/00000000-0000-4000-8000-000000000001',
      '/api/private/ai-disclosures/articles/x',
      '/api/link-preview',
    ])
      expect(newsroomBrowserPath(p), p).toBe(true);
    expect(newsroomBrowserPath('/api/private/profile', 'GET')).toBe(true);
    expect(newsroomBrowserPath('/api/private/profile', 'PUT')).toBe(false);
    for (const p of [
      '/api/private/media/articles/x/y',
      '/api/private/media/00000000-0000-4000-8000-000000000001',
      '/api/private/ai-disclosures/articles/x',
      '/api/private/card-images/articles/x',
    ])
      for (const m of ['PUT', 'POST', 'DELETE', 'PATCH'])
        expect(newsroomBrowserPath(p, m), m + ' ' + p).toBe(false);
    for (const p of [
      '/api/private/draftsx',
      '/api/private/drafts-other',
      '/api/private/media/projects/x/y',
      '/api/private/card-images/projects/x',
      '/api/private/publications/x',
      '/api/private/project-drafts',
      '/api/private/enrollment',
      '/api/private/profile-links',
      '/api/private/comments',
      '/api/private/agent-connections',
      '/api/agent/authorize',
    ])
      expect(newsroomBrowserPath(p), p).toBe(false);
  });
});
