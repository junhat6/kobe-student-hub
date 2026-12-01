import { SESSION_IDLE_MS } from '../worker/auth/sessions';
import { applyFixtureMigrations } from './helpers/migrations';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync } from 'node:fs';
import type { PublicLikedArticles } from '../src/types';
const ORIGIN = 'https://app.example.invalid';
const NOW = 1800000000000;
let mf: Miniflare;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let users: Session[];
let profiles: string[];
let article: string;
const headers = (s: Session) => ({
  Cookie: [s.setCookie, s.contextCookie].map((v) => v.split(';')[0]).join('; '),
  Origin: ORIGIN,
  Authorization: 'Bearer csrf.' + s.csrfToken,
  'Content-Type': 'application/json',
});
async function session(n: number) {
  return (await (
    await mf.dispatchFetch(ORIGIN + '/fixture/session', { headers: { 'X-Test-Who': String(n) } })
  ).json()) as Session;
}
async function action<T>(action: string, n = 0, input?: unknown, id?: string, extra = {}) {
  return (await (
    await mf.dispatchFetch(ORIGIN + '/fixture/store', {
      method: 'POST',
      headers: extra,
      body: JSON.stringify({ action, input, id, method: 'POST', headers: headers(users[n]) }),
    })
  ).json()) as T;
}
const publicLikes = (id = profiles[0], extra = {}) =>
  action<PublicLikedArticles | null>('public-likes', 0, undefined, id, extra);
async function request(
  id: string,
  method = 'GET',
  n = 0,
  input?: unknown,
  extra: Record<string, string | undefined> = {},
  path?: string,
) {
  const r = await mf.dispatchFetch(ORIGIN + (path ?? '/api/private/article-likes/' + id), {
    method,
    headers: { ...headers(users[n]), ...extra } as Record<string, string>,
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  for (const [k, v] of Object.entries({
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Type': 'application/json; charset=utf-8',
  }))
    expect(r.headers.get(k)).toBe(v);
  for (const k of ['Set-Cookie', 'Location', 'Access-Control-Allow-Origin'])
    expect(r.headers.has(k)).toBe(false);
  return r;
}
const set = (id: string, liked: boolean, n = 0, extra = {}) =>
  request(id, 'PUT', n, liked ? { liked: true, confirmPublic: true } : { liked: false }, extra);
async function publish(title = 'Saved public article') {
  const d = await action<{ id: string }>('draft', 0, { title, body: '# Published article body' });
  return (
    await action<{ contentId: string }>(
      'publish',
      0,
      {
        expectedVersion: 1,
        confirmPublic: true,
        summary: 'Public summary',
        tags: ['学び'],
        minutes: 3,
      },
      d.id,
    )
  ).contentId;
}
async function rowCount() {
  const db = await mf.getD1Database('DB');
  return (await db.prepare('SELECT count(*) n FROM article_likes').first<{ n: number }>())!.n;
}
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: '.worker/likes-test.js',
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
      .bind('account-' + n, 'subject-' + n, n + '@st.kobedenshi.ac.jp', NOW)
      .run();
  users = await Promise.all([0, 1, 2].map(session));
  profiles = [];
  for (const n of [0, 1])
    profiles.push(
      (
        await action<{ profile: { id: string } }>('create', n, {
          displayName: 'Explicit liker ' + n,
          department: 'department',
          yearLabel: 'year',
          bio: 'Public biography excluded',
          confirmPublic: true,
        })
      ).profile.id,
    );
  article = await publish();
});
afterAll(async () => {
  await mf?.dispose();
});
describe('explicit local public article likes with real session ownership', () => {
  it('returns private own state without an article-existence signal and allows an empty public list without own posts', async () => {
    expect(await (await request(article)).json()).toEqual({ liked: false });
    expect(await (await request(crypto.randomUUID())).json()).toEqual({ liked: false });
    expect(await publicLikes(profiles[1])).toEqual({
      profile: {
        id: profiles[1],
        name: 'Explicit liker 1',
        department: 'department',
        year: 'year',
        initials: 'E',
      },
      entries: [],
    });
    expect(await publicLikes('missing-profile')).toBeNull();
    expect((await request(article, 'GET', 0, undefined, { Cookie: '' })).status).toBe(401);
  });
  it('requires explicit public confirmation and deduplicates12 concurrent additions without resetting like time', async () => {
    for (const input of [
      null,
      {},
      { liked: true },
      { liked: true, confirmPublic: false },
      { liked: false, confirmPublic: true },
      { liked: true, confirmPublic: true, owner: 'account-1' },
      { liked: 'true', confirmPublic: true },
    ])
      expect((await request(article, 'PUT', 0, input)).status).toBe(404);
    const values = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const r = await set(article, true);
        expect(r.status).toBe(200);
        return await r.json();
      }),
    );
    expect(values).toEqual(Array(12).fill({ liked: true }));
    expect(await rowCount()).toBe(1);
    const db = await mf.getD1Database('DB');
    await db
      .prepare('UPDATE article_likes SET liked_at_ms=? WHERE owner_account_id=? AND content_id=?')
      .bind(NOW - 1, 'account-0', article)
      .run();
    expect(await (await set(article, true)).json()).toEqual({ liked: true });
    expect(
      (await db
        .prepare('SELECT liked_at_ms FROM article_likes WHERE content_id=?')
        .bind(article)
        .first<{ liked_at_ms: number }>())!.liked_at_ms,
    ).toBe(NOW - 1);
    expect(await action('selection', 0, [article])).not.toBeNull();
    const result = (await publicLikes())!;
    expect(result.entries.map((e) => e.id)).toEqual([article]);
    for (const marker of [
      'body',
      'bio',
      'likedAt',
      'liked_at_ms',
      'count',
      'account-0',
      'subject-0',
      'st.kobedenshi',
      'tokenHash',
      'reporter',
      'sourceVersion',
    ])
      expect(JSON.stringify(result)).not.toContain(marker);
    expect(Object.keys(result.profile).sort()).toEqual([
      'department',
      'id',
      'initials',
      'name',
      'year',
    ]);
    expect(Object.keys(result.entries[0]).sort()).toEqual([
      'audience',
      'id',
      'minutes',
      'outcome',
      'prerequisite',
      'publishedAt',
      'summary',
      'tags',
      'title',
      'updatedAt',
    ]);
  });
  it('removes only own likes and acknowledges repeated or missing-target removal without tombstones', async () => {
    expect((await set(article, true, 1)).status).toBe(200);
    expect(await (await set(article, false)).json()).toEqual({ liked: false });
    expect(await (await set(article, false)).json()).toEqual({ liked: false });
    expect(await (await request(article, 'GET', 1)).json()).toEqual({ liked: true });
    expect(await (await set(crypto.randomUUID(), false)).json()).toEqual({ liked: false });
    expect(await rowCount()).toBe(1);
    expect((await publicLikes())!.entries).toEqual([]);
    expect((await publicLikes(profiles[1]))!.entries.map((e) => e.id)).toEqual([article]);
  });
  it('retains own action state when hidden while refusing additions and fresh public exposure; removal still works', async () => {
    const db = await mf.getD1Database('DB');
    for (const status of ['hidden', 'deleted']) {
      const id = await publish(status);
      expect((await set(id, true)).status).toBe(200);
      await db.prepare('UPDATE content SET status=? WHERE id=?').bind(status, id).run();
      expect(await (await request(id)).json()).toEqual({ liked: true });
      expect((await set(id, true)).status).toBe(404);
      expect((await publicLikes())!.entries.map((e) => e.id)).not.toContain(id);
      expect(await (await set(id, false)).json()).toEqual({ liked: false });
    }
    expect((await set(crypto.randomUUID(), true)).status).toBe(404);
  });
  it('requires confirmed valid current profiles and refuses private-ID or invalid public mappings', async () => {
    expect((await set(article, true, 2)).status).toBe(404);
    expect(await (await set(article, false, 2)).json()).toEqual({ liked: false });
    const db = await mf.getD1Database('DB');
    await db
      .prepare('UPDATE public_profiles SET bio=? WHERE id=?')
      .bind('x'.repeat(801), profiles[1])
      .run();
    expect((await set(article, true, 1)).status).toBe(404);
    expect(await publicLikes(profiles[1])).toBeNull();
    await db
      .prepare('UPDATE public_profiles SET bio=? WHERE id=?')
      .bind('Public biography excluded', profiles[1])
      .run();
    await db
      .prepare(
        "INSERT INTO private_accounts VALUES(?,?,'fictional@st.kobedenshi.ac.jp','active',0,?)",
      )
      .bind(profiles[1], 'collision-subject', NOW)
      .run();
    expect(await publicLikes(profiles[1])).toBeNull();
    expect((await set(article, true, 1)).status).toBe(404);
    await db.prepare('DELETE FROM private_accounts WHERE id=?').bind(profiles[1]).run();
  });
  it('distinguishes storage failures from false/empty and rolls back ignored deletion without fake false ACK', async () => {
    expect((await request(article, 'GET', 1, undefined, { 'X-Test-Fault': 'likes' })).status).toBe(
      404,
    );
    expect(await publicLikes(profiles[1], { 'X-Test-Fault': 'likes' })).toBeNull();
    const db = await mf.getD1Database('DB');
    await db
      .prepare(
        'CREATE TRIGGER fixture_ignore_unlike BEFORE DELETE ON article_likes BEGIN SELECT RAISE(IGNORE); END',
      )
      .run();
    try {
      expect((await set(article, false, 1)).status).toBe(404);
      expect(await (await request(article, 'GET', 1)).json()).toEqual({ liked: true });
    } finally {
      await db.prepare('DROP TRIGGER fixture_ignore_unlike').run();
    }
  });
  it('fails closed on corrupt selected articles or visibility changes after validated selection', async () => {
    const db = await mf.getD1Database('DB');
    await db.prepare('UPDATE content SET body=? WHERE id=?').bind('bad\u0000body', article).run();
    expect(await publicLikes(profiles[1])).toBeNull();
    expect((await set(article, true)).status).toBe(404);
    await db
      .prepare('UPDATE content SET body=? WHERE id=?')
      .bind('# Published article body', article)
      .run();
    expect(await publicLikes(profiles[1], { 'X-Test-Race': 'public-hide' })).toBeNull();
    await db.prepare("UPDATE content SET status='published' WHERE id=?").bind(article).run();
    expect((await publicLikes(profiles[1]))!.entries).toHaveLength(1);
  });
  it('rejects changed browser generation for read and transactional unlike without deleting intent', async () => {
    users[0] = await session(0);
    expect((await set(article, true)).status).toBe(200);
    for (const method of ['GET', 'PUT']) {
      users[0] = await session(0);
      const before = await rowCount();
      expect(
        (
          await request(article, method, 0, method === 'PUT' ? { liked: false } : undefined, {
            'X-Test-Race': 'context',
            'X-Test-Race-At': '2',
          })
        ).status,
      ).toBe(404);
      expect(await rowCount()).toBe(before);
    }
    users[0] = await session(0);
  });
  it('requires live cookie, CSRF and Origin and checks final SQL after authentication', async () => {
    for (const h of [
      { Cookie: '' },
      { Origin: 'https://evil.invalid' },
      { Authorization: 'Bearer csrf.' + users[1].csrfToken },
      { 'Sec-Fetch-Site': 'cross-site' },
    ])
      expect((await set(article, true, 0, h)).status).toBe(401);
    expect(
      (await request(article, 'GET', 0, undefined, { 'X-Test-Now': String(NOW + SESSION_IDLE_MS) }))
        .status,
    ).toBe(401);
    const db = await mf.getD1Database('DB');
    for (const race of ['revoke', 'status', 'epoch', 'context']) {
      users[0] = await session(0);
      expect(
        (await set(article, true, 0, { 'X-Test-Race': race, 'X-Test-Race-At': '4' })).status,
      ).toBe(404);
      await db.prepare("UPDATE private_accounts SET status='active'").run();
    }
    users[0] = await session(0);
    users[1] = await session(1);
    expect(
      (
        await request(article, 'GET', 0, undefined, {
          'X-Test-Race': 'epoch',
          'X-Test-Race-At': '2',
        })
      ).status,
    ).toBe(404);
    users[0] = await session(0);
    users[1] = await session(1);
  });
  it('bounds metadata transport and emits private errors without reflecting paths or input', async () => {
    for (const h of [{ 'Content-Type': 'text/plain' }, { 'Content-Encoding': 'gzip' }])
      expect((await request(article, 'PUT', 0, {}, h)).status).toBe(415);
    for (const h of [
      { 'X-Test-Body': 'utf8' },
      { 'X-Test-Length': 'invalid' },
      { 'X-Test-Length': '1' },
    ])
      expect((await request(article, 'PUT', 0, {}, h)).status).toBe(400);
    for (const h of [
      { 'X-Test-Length': '16385' },
      { 'X-Test-Body': 'oversize' },
      { 'X-Test-Body': 'empty' },
    ])
      expect((await request(article, 'PUT', 0, undefined, h)).status).toBe(413);
    const r = await request(article, 'POST', 0, {});
    expect(r.status).toBe(405);
    expect(r.headers.get('Allow')).toBe('GET, PUT');
    expect(
      (
        await request(
          article,
          'GET',
          0,
          undefined,
          {},
          '/api/private/article-likes/' + article + '?PRIVATE=1',
        )
      ).status,
    ).toBe(404);
    expect(
      (await request(article, 'GET', 0, undefined, { 'X-Test-Origin': 'http://invalid.example' }))
        .status,
    ).toBe(503);
  });
  it('times out stalled commands without adding later', async () => {
    const id = await publish('Deadline');
    const before = await rowCount();
    const began = Date.now();
    expect((await request(id, 'PUT', 0, undefined, { 'X-Test-Body': 'late' })).status).toBe(408);
    expect(Date.now() - began).toBeGreaterThanOrEqual(4500);
    expect(Date.now() - began).toBeLessThan(6500);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await rowCount()).toBe(before);
  }, 8000);
  it('returns the newest20 public likes in like-time/ID order and drops fresh hidden/sample rows', async () => {
    const db = await mf.getD1Database('DB');
    const expected: { id: string; time: number }[] = [];
    for (let n = 0; n < 23; n++) {
      const id = await publish('Bounded like ' + n);
      expect((await set(id, true, 1)).status).toBe(200);
      const time = NOW + Math.floor(n / 2);
      await db
        .prepare('UPDATE article_likes SET liked_at_ms=? WHERE owner_account_id=? AND content_id=?')
        .bind(time, 'account-1', id)
        .run();
      expected.push({ id, time });
    }
    const ordered = expected
      .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
      .slice(0, 20);
    const result = (await publicLikes(profiles[1]))!;
    expect(result.entries).toHaveLength(20);
    expect(result.entries.map((e) => e.id)).toEqual(ordered.map((e) => e.id));
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(
      256 * 1024,
    );
    await db.prepare('UPDATE content SET is_sample=1 WHERE id=?').bind(ordered[0].id).run();
    expect((await publicLikes(profiles[1]))!.entries.map((e) => e.id)).not.toContain(ordered[0].id);
    await db.prepare("UPDATE private_accounts SET status='suspended' WHERE id='account-1'").run();
    expect(await publicLikes(profiles[1])).toBeNull();
  });
});
describe('like notices for the author (DECISIONS 2026-12-01)', () => {
  const notices = async (n: number, extra: Record<string, string | undefined> = {}) =>
    request('', 'GET', n, undefined, extra, '/api/private/like-notices');
  it("lists other people's likes on one's own public articles only, newest first", async () => {
    // The block above ends with account-1 suspended; bring it back with a fresh session.
    const db = await mf.getD1Database('DB');
    await db.prepare("UPDATE private_accounts SET status='active' WHERE id='account-1'").run();
    users[1] = await session(1);
    const own = await publish('Notice article');
    expect((await set(own, true, 1)).status).toBe(200);
    // The author's own like is not news to them.
    expect((await set(own, true, 0)).status).toBe(200);
    const body = (await (await notices(0)).json()) as {
      notices: {
        articleId: string;
        title: string;
        latestName: string;
        others: number;
        createdAt: number;
      }[];
    };
    const mine = body.notices.filter((n) => n.articleId === own);
    expect(mine).toEqual([
      {
        articleId: own,
        title: 'Notice article',
        latestName: 'Explicit liker 1',
        others: 0,
        createdAt: NOW,
      },
    ]);
    expect(body.notices.every((n) => n.latestName !== 'Explicit liker 0')).toBe(true);
    expect(Object.keys(body.notices[0]).sort()).toEqual([
      'articleId',
      'createdAt',
      'latestName',
      'others',
      'title',
    ]);
    // The liker owns no article, so nothing comes back for them.
    expect(await (await notices(1)).json()).toEqual({ notices: [] });
    // A removed like leaves the bell.
    expect((await set(own, false, 1)).status).toBe(200);
    const after = (await (await notices(0)).json()) as { notices: { articleId: string }[] };
    expect(after.notices.some((n) => n.articleId === own)).toBe(false);
  });
  it('needs a session, GET only, and no query', async () => {
    expect((await notices(0, { Cookie: '' })).status).toBe(401);
    const post = await request('', 'POST', 0, {}, {}, '/api/private/like-notices');
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
    expect(
      (await request('', 'GET', 0, undefined, {}, '/api/private/like-notices?x=1')).status,
    ).toBe(404);
  });
});
