import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readdirSync } from 'node:fs';
import { applyFixtureMigrations } from './helpers/migrations';
import type { BookmarkPage } from '../src/bookmarks/types';
// The reading-history fixture mounts the whole ordinary handler, bookmarks included.
const ORIGIN = 'https://app.example.invalid',
  NOW = 1800000000000,
  PATH = '/api/private/bookmarks';
let mf: Miniflare;
let users: { setCookie: string; contextCookie: string; csrfToken: string }[];
const headers = (n = 0) => ({
  Cookie: [users[n].setCookie, users[n].contextCookie].map((x) => x.split(';')[0]).join('; '),
  Origin: ORIGIN,
  Authorization: 'Bearer csrf.' + users[n].csrfToken,
  'Content-Type': 'application/json',
});
const request = (
  method = 'GET',
  value?: unknown,
  n = 0,
  extra: Record<string, string> = {},
  suffix = '',
) =>
  mf.dispatchFetch(ORIGIN + PATH + suffix, {
    method,
    headers: { ...headers(n), ...extra },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
const save = (contentId = 'learning-notes', kind = 'article', saved = true, n = 0, extra = {}) =>
  request('PUT', { kind, contentId, saved }, n, extra);
const state = async (contentId = 'learning-notes', kind = 'article', n = 0) => {
  const r = await request('GET', undefined, n, {}, `?kind=${kind}&contentId=${contentId}`);
  return r.status === 200 ? ((await r.json()) as { saved: boolean }).saved : r.status;
};
const list = async (n = 0, suffix = '') =>
  (await (await request('GET', undefined, n, {}, suffix)).json()) as BookmarkPage;
async function count(n = 0) {
  return (await (
    await mf.getD1Database('DB')
  )
    .prepare('SELECT count(*) n FROM private_bookmarks WHERE owner_account_id=?')
    .bind('history-account-' + n)
    .first<{ n: number }>())!.n;
}
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [
        { type: 'ESModule', path: '.worker/reading-history-test.js' },
        ...readdirSync('.worker')
          .filter((n) => n.endsWith('.wasm'))
          .map((n) => ({ type: 'CompiledWasm' as const, path: '.worker/' + n })),
      ],
      compatibilityDate: '2026-11-03',
      d1Databases: ['DB'],
    }),
  );
  const db = await mf.getD1Database('DB');
  await applyFixtureMigrations(db);
  for (let n = 0; n < 3; n++)
    await db
      .prepare(
        "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES(?,?,?,'active',?)",
      )
      .bind(
        'history-account-' + n,
        'history-subject-' + n,
        'fictional-' + n + '@st.kobedenshi.ac.jp',
        NOW,
      )
      .run();
  users = [];
  for (let n = 0; n < 3; n++)
    users.push(
      (await (
        await mf.dispatchFetch(ORIGIN + '/fixture/session', {
          headers: { 'X-Test-Who': String(n) },
        })
      ).json()) as (typeof users)[number],
    );
});
afterAll(async () => {
  await mf?.dispose();
});
describe('owner-only bookmarks', () => {
  it('requires a session, CSRF, exact bodies and queries, and the ordinary release gate', async () => {
    expect((await request('GET', undefined, 0, { Cookie: '' })).status).toBe(401);
    expect((await save('learning-notes', 'article', true, 0, { Authorization: '' })).status).toBe(
      401,
    );
    expect(
      (await save('learning-notes', 'article', true, 0, { Origin: 'https://evil.invalid' })).status,
    ).toBe(401);
    expect(
      (
        await request('PUT', {
          kind: 'article',
          contentId: 'learning-notes',
          saved: true,
          ownerAccountId: 'history-account-1',
        })
      ).status,
    ).toBe(404);
    expect((await request('PUT', { kind: 'article', contentId: 'learning-notes' })).status).toBe(
      404,
    );
    expect((await request('DELETE', {})).status).toBe(405);
    for (const suffix of [
      '?offset=-1',
      '?offset=501',
      '?offset=01',
      '?owner=history-account-1',
      '?contentId=learning-notes&kind=article',
      '?kind=comment&contentId=learning-notes',
      '?kind=article&contentId=learning-notes&offset=0',
    ])
      expect((await request('GET', undefined, 0, {}, suffix)).status).toBe(404);
    expect((await request('PUT', { kind: 'article', contentId: 'x'.repeat(1100) })).status).toBe(
      413,
    );
    expect(
      (await save('learning-notes', 'article', true, 0, { 'X-Test-Disabled': 'true' })).status,
    ).toBe(418);
    expect(await count()).toBe(0);
  });
  it('saves only public targets, idempotently, and returns explicit private DTOs', async () => {
    expect(await state()).toBe(false);
    expect(await (await save('not-a-public-target')).json()).toEqual({ saved: false });
    expect(await (await save('learning-notes', 'project')).json()).toEqual({ saved: false });
    for (let i = 0; i < 2; i++) expect(await (await save()).json()).toEqual({ saved: true });
    expect(await (await save('tiny-notes', 'project')).json()).toEqual({ saved: true });
    expect(await state()).toBe(true);
    expect(await state('tiny-notes', 'project')).toBe(true);
    expect(await count()).toBe(2);
    const response = await request();
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Vary')).toBe('Cookie');
    const page = (await response.json()) as BookmarkPage;
    expect(Object.keys(page).sort()).toEqual(['entries', 'nextOffset']);
    expect(page.nextOffset).toBeNull();
    expect(page.entries.map((e) => Object.keys(e).sort())).toEqual([
      ['contentId', 'kind', 'title'],
      ['contentId', 'kind', 'title'],
    ]);
    expect(page.entries.map((e) => e.kind).sort()).toEqual(['article', 'project']);
    expect(page.entries.every((e) => typeof e.title === 'string')).toBe(true);
    const db = await mf.getD1Database('DB');
    expect(
      (await db.prepare('PRAGMA table_info(private_bookmarks)').all<{ name: string }>()).results
        .map((r) => r.name)
        .sort(),
    ).toEqual(['content_id', 'created_at_ms', 'kind', 'owner_account_id']);
  });
  it("never shows or changes one account's bookmarks for another", async () => {
    expect((await list(1)).entries).toEqual([]);
    expect(await state('learning-notes', 'article', 1)).toBe(false);
    expect(await (await save('learning-notes', 'article', false, 1)).json()).toEqual({
      saved: false,
    });
    expect(await count(0)).toBe(2);
    expect(await count(1)).toBe(0);
  });
  it('removes in place, and shows a target that stopped being public without its title', async () => {
    const db = await mf.getD1Database('DB');
    await db.prepare("UPDATE content SET status='hidden' WHERE id='learning-notes'").run();
    const hidden = await list();
    expect(hidden.entries.find((e) => e.contentId === 'learning-notes')?.title).toBeNull();
    expect(await (await save('learning-notes')).json()).toEqual({ saved: true });
    await db.prepare("UPDATE content SET status='published' WHERE id='learning-notes'").run();
    expect(await (await save('learning-notes', 'article', false)).json()).toEqual({ saved: false });
    expect(await (await save('learning-notes', 'article', false)).json()).toEqual({ saved: false });
    expect(await state()).toBe(false);
    expect(await count()).toBe(1);
  });
  it('stops a suspended account from reading or writing', async () => {
    const db = await mf.getD1Database('DB');
    await db
      .prepare("UPDATE private_accounts SET status='suspended' WHERE id='history-account-2'")
      .run();
    expect([401, 404]).toContain((await request('GET', undefined, 2)).status);
    expect([401, 404]).toContain((await save('learning-notes', 'article', true, 2)).status);
    expect(await count(2)).toBe(0);
  });
  it('keeps 500 bookmarks, pages them by 30 and refuses a new one at capacity', async () => {
    const db = await mf.getD1Database('DB');
    await db.prepare('DELETE FROM private_bookmarks').run();
    await db
      .prepare(
        `WITH RECURSIVE seq(n) AS(VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<499)
      INSERT INTO private_bookmarks SELECT ?,'article','old-'||n,?+n FROM seq`,
      )
      .bind('history-account-0', NOW - 1000)
      .run();
    expect(await (await save()).json()).toEqual({ saved: false });
    expect(await count()).toBe(500);
    const first = await list();
    expect(first.entries).toHaveLength(30);
    expect(first.entries[0].contentId).toBe('old-499');
    expect(first.nextOffset).toBe(30);
    expect((await list(0, '?offset=480')).nextOffset).toBeNull();
    expect((await list(0, '?offset=480')).entries).toHaveLength(20);
    // Removing one frees the slot.
    expect(await (await save('old-0', 'article', false)).json()).toEqual({ saved: false });
    expect(await (await save()).json()).toEqual({ saved: true });
    expect((await list()).entries[0].contentId).toBe('learning-notes');
  });
});
