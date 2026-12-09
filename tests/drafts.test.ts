import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync } from 'node:fs';
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from '../worker/auth/sessions';
import type { PrivateDraft } from '../worker/drafts';
const ORIGIN = 'https://app.example.invalid';
const NOW = 1_800_000_000_000;
let mf: Miniflare;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let a: Session, b: Session;
async function call<T>(input: Record<string, unknown>): Promise<T> {
  return (await (
    await mf.dispatchFetch('https://fixture.test', {
      method: 'POST',
      body: JSON.stringify({ now: NOW, url: ORIGIN + '/private/drafts', ...input }),
    })
  ).json()) as T;
}
const headers = (s: Session) => ({
  Cookie: [s.setCookie, s.contextCookie].map((v) => v.split(';')[0]).join('; '),
  Origin: ORIGIN,
  Authorization: 'Bearer csrf.' + s.csrfToken,
  'Sec-Fetch-Site': 'same-origin',
});
const op = (action: string, s = a, input?: unknown, id?: unknown, extra = {}) =>
  call<PrivateDraft | null>({
    action,
    method:
      action === 'create'
        ? 'POST'
        : action === 'update'
          ? 'PATCH'
          : action === 'delete'
            ? 'DELETE'
            : 'GET',
    headers: headers(s),
    input,
    id,
    ...extra,
  });
const create = (title = '', body = '', extra = {}) =>
  op('create', a, { title, body }, undefined, extra);
async function session(subject = 'subject-a') {
  return call<Session>({ action: 'session', subject });
}
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: '.worker/draft-test.js',
      compatibilityDate: '2026-11-03',
      d1Databases: ['DB'],
    }),
  );
  const db = await mf.getD1Database('DB');
  for (const file of ['0004_private_sessions.sql', '0005_private_article_drafts.sql'])
    for (const sql of readFileSync('migrations/' + file, 'utf8')
      .replace(/^--.*$/gm, '')
      .split(/;\s*(?:\n|$)/)
      .filter((s) => s.trim()))
      await db.prepare(sql).run();
  // drafts.ts の UPDATE・DELETE は AI 記者の公開済みの下書きを除くため article_publications を読む（0007 の列だけ）。
  await db
    .prepare(
      'CREATE TABLE article_publications (content_id TEXT PRIMARY KEY, draft_id TEXT UNIQUE)',
    )
    .run();
  for (const who of ['a', 'b'])
    await db
      .prepare(
        "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES(?,?,?,'active',?)",
      )
      .bind('account-' + who, 'subject-' + who, who + '@st.kobedenshi.ac.jp', NOW)
      .run();
  a = await session();
  b = await session('subject-b');
});
afterAll(async () => {
  await mf?.dispose();
});
describe('private drafts through real sessions and local D1', () => {
  it('allows incomplete private drafts and returns only explicit content DTOs', async () => {
    const d = (await create())!;
    expect(d).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: '',
      body: '',
      version: 1,
      updatedAt: NOW,
    });
    expect(await op('read', a, undefined, d.id)).toEqual(d);
    const changed = await op(
      'update',
      a,
      { title: 'next', body: '# private', expectedVersion: 1 },
      d.id,
    );
    expect(changed).toEqual({ ...d, title: 'next', body: '# private', version: 2 });
    expect(await op('delete', a, { expectedVersion: 2 }, d.id)).toEqual({ deleted: true });
    expect(await op('read', a, undefined, d.id)).toBeNull();
  });
  it('keeps another owner, missing IDs, and version conflicts indistinguishable', async () => {
    const d = (await create('owner-a', 'private'))!;
    expect(await op('read', b, undefined, d.id)).toBeNull();
    expect(await op('read', a, undefined, crypto.randomUUID())).toBeNull();
    expect(
      await op('update', b, { title: 'steal', body: '', expectedVersion: 1 }, d.id),
    ).toBeNull();
    expect(await op('delete', b, { expectedVersion: 1 }, d.id)).toBeNull();
    const list = await call<unknown[]>({ action: 'list', headers: headers(b) });
    expect(list).toEqual([]);
    expect(
      await op('update', a, { title: 'stale', body: '', expectedVersion: 2 }, d.id),
    ).toBeNull();
    expect(await op('delete', a, { expectedVersion: 2 }, d.id)).toBeNull();
    expect(await op('read', a, undefined, d.id)).toEqual(d);
  });
  it('has one winner for simultaneous updates and rejects replay', async () => {
    const d = (await create())!;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        op('update', a, { title: String(n), body: '', expectedVersion: 1 }, d.id),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)?.version).toBe(2);
    expect(
      await op('update', a, { title: 'replay', body: '', expectedVersion: 1 }, d.id),
    ).toBeNull();
  });
  it('bounds metadata lists to20 in deterministic order and excludes bodies', async () => {
    for (let n = 0; n < 22; n++) await create('list-' + n, 'PRIVATE-BODY');
    const list = await call<{ id: string; title: string; version: number; updatedAt: number }[]>({
      action: 'list',
      headers: headers(a),
    });
    expect(list).toHaveLength(20);
    expect(list.map((d) => d.id)).toEqual(list.map((d) => d.id).sort());
    for (const d of list)
      expect(Object.keys(d).sort()).toEqual(['id', 'title', 'updatedAt', 'version']);
    expect(JSON.stringify(list)).not.toContain('PRIVATE-BODY');
  });
  it('orders distinct timestamps newest-first before deterministic ID ties', async () => {
    const old = (await op('create', b, { title: 'older', body: '' }, undefined, { now: NOW + 1 }))!;
    const newer = (await op('create', b, { title: 'newer', body: '' }, undefined, {
      now: NOW + 2,
    }))!;
    const list = await call<{ id: string; updatedAt: number }[]>({
      action: 'list',
      headers: headers(b),
      now: NOW + 2,
    });
    expect(list.map((d) => d.id)).toEqual([newer.id, old.id]);
    expect(list.map((d) => d.updatedAt)).toEqual([NOW + 2, NOW + 1]);
  });
  it('rejects malformed and oversized input and unexpected privileged fields', async () => {
    for (const input of [
      null,
      [],
      {},
      { title: 'x', body: '', owner: 'account-b' },
      { title: 'x', body: '', status: 'published' },
      { title: 'x', body: '', publish: true },
      { title: 1, body: '' },
      { title: 'x'.repeat(201), body: '' },
      { title: '', body: '😀'.repeat(65537) },
    ])
      expect(await op('create', a, input)).toBeNull();
    expect(await create('😀'.repeat(200), '😀'.repeat(65536))).not.toBeNull();
    const d = (await create())!;
    for (const id of ['', null, 1, '../secret', 'a'.repeat(36), "' OR 1=1 --"])
      expect(await op('read', a, undefined, id)).toBeNull();
    for (const expectedVersion of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER, 1e20]) {
      expect(await op('update', a, { title: '', body: '', expectedVersion }, d.id)).toBeNull();
      expect(await op('delete', a, { expectedVersion }, d.id)).toBeNull();
    }
  });
  it('allows deletion at the safe integer version ceiling without overflowing updates', async () => {
    const d = (await create())!;
    const db = await mf.getD1Database('DB');
    await db
      .prepare('UPDATE private_article_drafts SET version=? WHERE id=?')
      .bind(Number.MAX_SAFE_INTEGER - 1, d.id)
      .run();
    expect(
      (
        await op(
          'update',
          a,
          { title: 'ceiling', body: '', expectedVersion: Number.MAX_SAFE_INTEGER - 1 },
          d.id,
        )
      )?.version,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(
      await op(
        'update',
        a,
        { title: 'overflow', body: '', expectedVersion: Number.MAX_SAFE_INTEGER },
        d.id,
      ),
    ).toBeNull();
    expect(await op('delete', a, { expectedVersion: Number.MAX_SAFE_INTEGER }, d.id)).toEqual({
      deleted: true,
    });
  });
  it('requires real cookies and request-bound Origin/CSRF for writes', async () => {
    for (const h of [
      {},
      { ...headers(a), Origin: 'https://evil.invalid' },
      { ...headers(a), Authorization: 'Bearer csrf.' + b.csrfToken },
      { ...headers(a), 'Sec-Fetch-Site': 'cross-site' },
    ])
      expect(await create('', '', { headers: h })).toBeNull();
    expect(await create('', '', { method: 'GET' })).toBeNull();
    expect(await create('', '', { url: 'https://evil.invalid/private' })).toBeNull();
    expect(await op('read', a, undefined, (await create())!.id, { headers: {} })).toBeNull();
  });
  it('rejects clock rollback and absolute/idle expiration', async () => {
    const d = (await create())!;
    expect(
      await op('update', a, { title: '', body: '', expectedVersion: 1 }, d.id, { now: NOW - 1 }),
    ).toBeNull();
    expect(await op('delete', a, { expectedVersion: 1 }, d.id, { now: NOW - 1 })).toBeNull();
    for (const now of [NOW + SESSION_IDLE_MS, NOW + SESSION_ABSOLUTE_MS])
      expect(await create('', '', { now })).toBeNull();
  });
  it('rechecks changed browser generation for every private draft operation', async () => {
    const d = (await create('context race', 'private body'))!;
    for (const action of ['create', 'read', 'list', 'update', 'delete']) {
      a = await session();
      const input =
        action === 'create'
          ? { title: 'denied', body: '' }
          : action === 'update'
            ? { title: 'denied', body: '', expectedVersion: 1 }
            : action === 'delete'
              ? { expectedVersion: 1 }
              : undefined;
      const before = (await (
        await mf.getD1Database('DB')
      )
        .prepare('SELECT count(*) n FROM private_article_drafts')
        .first<{ n: number }>())!.n;
      expect(await op(action, a, input, d.id, { race: 'context' })).toBeNull();
      a = await session();
      expect(await op('read', a, undefined, d.id)).toEqual(d);
      expect(
        (await (
          await mf.getD1Database('DB')
        )
          .prepare('SELECT count(*) n FROM private_article_drafts')
          .first<{ n: number }>())!.n,
      ).toBe(before);
    }
  });
  it('rechecks revoked sessions in the final SQL after successful authentication', async () => {
    const d = (await create())!;
    expect(
      await op('update', a, { title: 'must-not-write', body: '', expectedVersion: 1 }, d.id, {
        race: true,
      }),
    ).toBeNull();
    a = await session();
    expect((await op('read', a, undefined, d.id))?.version).toBe(1);
    expect(await create('', '', { race: true })).toBeNull();
    a = await session();
    expect(await op('read', a, undefined, d.id, { race: true })).toBeNull();
    a = await session();
    expect(await call({ action: 'list', headers: headers(a), race: true })).toBeNull();
    a = await session();
    expect(await op('delete', a, { expectedVersion: 1 }, d.id, { race: true })).toBeNull();
    a = await session();
    expect(await op('read', a, undefined, d.id)).not.toBeNull();
  });
  it('rechecks status and epoch changes between authentication and final SQL', async () => {
    const db = await mf.getD1Database('DB');
    for (const race of ['status', 'epoch', 'context']) {
      a = await session();
      expect(await create('', '', { race })).toBeNull();
      await db.prepare("UPDATE private_accounts SET status='active' WHERE id='account-a'").run();
    }
    a = await session();
  });
  it('rejects revoked, suspended and epoch-invalidated sessions', async () => {
    const db = await mf.getD1Database('DB');
    await db.prepare('UPDATE auth_sessions SET revoked_at_ms=?').bind(NOW).run();
    expect(await create()).toBeNull();
    a = await session();
    await db.prepare("UPDATE private_accounts SET status='suspended' WHERE id='account-a'").run();
    expect(await create()).toBeNull();
    await db.prepare("UPDATE private_accounts SET status='active' WHERE id='account-a'").run();
    expect(await create()).toBeNull();
    a = await session();
    await db
      .prepare("UPDATE private_accounts SET session_epoch=session_epoch+1 WHERE id='account-a'")
      .run();
    expect(await create()).toBeNull();
  });
});
