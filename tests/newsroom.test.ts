import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

// Hub の AI 記者（worker/newsroom.ts、オーナー決定 2026-12-09）。運営の鍵だけで、AI 記者の1アカウントの記事を書く・公開する。
const ORIGIN = 'https://app.example.invalid';
const NOW = 1_800_000_000_000;
const KEY = 'ksh_nr_' + randomBytes(32).toString('base64url');
const KEY_HASH = createHash('sha256').update(KEY).digest('hex');
let mf: Miniflare;
type Http = { status: number; headers: Record<string, string>; body: string } | null;

async function call<T>(input: Record<string, unknown>): Promise<T> {
  return (await (
    await mf.dispatchFetch('https://fixture.test', {
      method: 'POST',
      body: JSON.stringify({ now: NOW, ...input }),
    })
  ).json()) as T;
}
async function newsroom(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    key?: string | null;
    keyHash?: string;
    now?: number;
    headers?: Record<string, string>;
    wait?: { waitMs: number; intervalMs: number };
  } = {},
) {
  const headers: Record<string, string> = { ...init.headers };
  if (init.key !== null) headers.Authorization = 'Bearer ' + (init.key ?? KEY);
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await call<Http>({
    action: 'newsroom',
    url: ORIGIN + '/api/newsroom/articles' + path,
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    keyHash: init.keyHash ?? KEY_HASH,
    ...(init.now ? { now: init.now } : {}),
    ...(init.wait ? { wait: init.wait } : {}),
  });
  return { status: r!.status, json: r!.body ? JSON.parse(r!.body) : null, raw: r!.body };
}
const db = () => mf.getD1Database('DB');
const count = async (sql: string, ...bind: unknown[]) =>
  (await (
    await db()
  )
    .prepare(sql)
    .bind(...bind)
    .first<{ n: number }>())!.n;
const create = async (title: string, body: string) => {
  const r = await newsroom('', { method: 'POST', body: { title, body } });
  expect(r.status).toBe(201);
  return r.json as { id: string; version: number };
};
const publish = (id: string, version: number, extra: Record<string, unknown> = {}) =>
  newsroom('/' + id + '/publish', {
    method: 'POST',
    body: { expectedVersion: version, summary: 'AI 記者の概要', tags: ['ハブ'], ...extra },
  });

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: '.worker/agent-mcp-test.js',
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
  // A fictional student with a public profile and a private draft, which the newsroom must never reach.
  await d.batch([
    d
      .prepare(
        "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES('account-s','subject-s','s@st.kobedenshi.ac.jp','active',?)",
      )
      .bind(NOW),
    d.prepare(
      "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES('pub-s','公開名S','分野','学年','自己紹介','S',0)",
    ),
    d.prepare(
      "INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES('account-s','pub-s')",
    ),
    d
      .prepare(
        "INSERT INTO private_article_drafts(id,owner_account_id,title,body,version,updated_at_ms) VALUES('00000000-0000-4000-8000-000000000001','account-s','学生の下書き','学生の本文',1,?)",
      )
      .bind(NOW),
  ]);
});
afterAll(async () => {
  await mf?.dispose();
});

describe('the AI writer account (migration 0063)', () => {
  it('is an AI-named public profile without a school Google identity', async () => {
    const row = await (
      await db()
    )
      .prepare(
        "SELECT a.status,a.google_subject,a.email,p.display_name,p.bio,p.initials FROM private_accounts a JOIN account_public_profiles m ON m.owner_account_id=a.id JOIN public_profiles p ON p.id=m.public_profile_id WHERE a.id='hub-ai-newsroom'",
      )
      .first<Record<string, string>>();
    expect(row).toMatchObject({
      status: 'active',
      google_subject: 'service:hub-ai-newsroom',
      email: '',
      display_name: 'Hub の AI 記者',
      initials: 'AI',
    });
    expect(row!.bio).toContain('AI が書いています');
    expect(row!.bio).toContain('人ではありません');
    expect(
      await count(
        'SELECT count(*) n FROM private_enrollment_periods WHERE owner_account_id=?',
        'hub-ai-newsroom',
      ),
    ).toBe(0);
  });
});

describe('the newsroom key', () => {
  it('is closed without a configured hash, and refuses a missing or wrong key before reading', async () => {
    expect((await newsroom('', { keyHash: '' })).status).toBe(404);
    expect((await newsroom('', { keyHash: 'not-a-hash' })).status).toBe(404);
    expect((await newsroom('', { key: null })).status).toBe(401);
    const wrong = 'ksh_nr_' + randomBytes(32).toString('base64url');
    expect((await newsroom('', { key: wrong })).status).toBe(401);
    expect((await newsroom('', { key: KEY + 'x' })).status).toBe(401);
    const refused = await newsroom('', {
      method: 'POST',
      key: wrong,
      body: { title: 't', body: 'b' },
    });
    expect(refused.status).toBe(401);
    expect(
      await count(
        "SELECT count(*) n FROM private_article_drafts WHERE owner_account_id='hub-ai-newsroom'",
      ),
    ).toBe(0);
    // An agent connection token or a session is not a newsroom key.
    expect((await newsroom('', { key: 'ksh_at_' + 'A'.repeat(43) })).status).toBe(401);
  });
  it('lists, with the profile URL and the daily limit', async () => {
    const r = await newsroom('');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      profileUrl: ORIGIN + '/students/hub-ai',
      dailyLimit: 3,
      publishedLast24h: 0,
    });
  });
});

describe('drafts of the AI writer', () => {
  it('creates, reads, updates and deletes its own unpublished draft, marked 「AI が生成」', async () => {
    const d = await create('下書きだけの記事', '## 本文\n下書き');
    expect(d.version).toBe(1);
    expect(
      await count(
        "SELECT count(*) n FROM article_ai_disclosures WHERE draft_id=? AND level='generated'",
        d.id,
      ),
    ).toBe(1);
    const read = await newsroom('/' + d.id);
    expect(read.json).toMatchObject({
      title: '下書きだけの記事',
      body: '## 本文\n下書き',
      articleUrl: null,
    });
    const updated = await newsroom('/' + d.id, {
      method: 'PUT',
      body: { title: '直した下書き', body: '直した本文', expectedVersion: 1 },
    });
    expect(updated.json).toMatchObject({ title: '直した下書き', version: 2 });
    const stale = await newsroom('/' + d.id, {
      method: 'PUT',
      body: { title: 'x', body: 'y', expectedVersion: 1 },
    });
    expect(stale.status).toBe(409);
    expect(
      (await newsroom('/' + d.id, { method: 'DELETE', body: { expectedVersion: 1 } })).status,
    ).toBe(409);
    expect(
      (await newsroom('/' + d.id, { method: 'DELETE', body: { expectedVersion: 2 } })).json,
    ).toEqual({ deleted: true });
    expect((await newsroom('/' + d.id)).status).toBe(404);
    expect(await count('SELECT count(*) n FROM article_publications WHERE draft_id=?', d.id)).toBe(
      0,
    );
  });
  it('accepts only the typed fields', async () => {
    expect((await newsroom('', { method: 'POST', body: { title: '', body: 'b' } })).status).toBe(
      400,
    );
    expect((await newsroom('', { method: 'POST', body: { title: 't', body: '  ' } })).status).toBe(
      400,
    );
    expect(
      (await newsroom('', { method: 'POST', body: { title: 't', body: 'b', authorId: 'pub-s' } }))
        .status,
    ).toBe(400);
    expect(
      (await newsroom('', { method: 'POST', body: { title: 'a\nb', body: 'b' } })).status,
    ).toBe(400);
    expect((await newsroom('/not-a-uuid')).status).toBe(404);
    expect(
      (await newsroom('/00000000-0000-4000-8000-000000000001/stop', { method: 'POST', body: {} }))
        .status,
    ).toBe(404);
  });
  it("never reads, changes, publishes or deletes another account's draft", async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect((await newsroom('/' + id)).status).toBe(404);
    expect(
      (
        await newsroom('/' + id, {
          method: 'PUT',
          body: { title: 'x', body: 'y', expectedVersion: 1 },
        })
      ).status,
    ).toBe(409);
    expect((await publish(id, 1)).status).toBe(404);
    expect(
      (
        await newsroom('/' + id + '/revise', {
          method: 'POST',
          body: { title: 'x', body: 'y', expectedVersion: 1 },
        })
      ).status,
    ).toBe(404);
    expect(
      (await newsroom('/' + id, { method: 'DELETE', body: { expectedVersion: 1 } })).status,
    ).toBe(409);
    const row = await (
      await db()
    )
      .prepare('SELECT title,body,version FROM private_article_drafts WHERE id=?')
      .bind(id)
      .first();
    expect(row).toEqual({ title: '学生の下書き', body: '学生の本文', version: 1 });
    expect(await count('SELECT count(*) n FROM article_publications WHERE draft_id=?', id)).toBe(0);
  });
});

describe('AI と話して書く as the AI writer (the production check of a connected AI)', () => {
  it("adds a turn with a proposal to its own draft only, marked as its own AI, and never to a student's", async () => {
    const d = await create('話して書く記事', '## 作ったもの\nまだ');
    const r = await newsroom('/' + d.id + '/chat', {
      method: 'POST',
      body: {
        agent: 'Claude Code',
        prompt: '架空の答えです。',
        reply: '次は何を聞きましょう？',
        sections: [{ heading: '作ったもの', body: '架空の作ったもの。' }],
      },
    });
    expect(r.status).toBe(201);
    const row = await (
      await db()
    )
      .prepare(
        'SELECT speaker,agent_name,grant_id,parent_id,owner_account_id FROM writing_chat_turns WHERE id=?',
      )
      .bind(r.json.turn.id)
      .first();
    expect(row).toEqual({
      speaker: 'own',
      agent_name: 'Claude Code',
      grant_id: null,
      parent_id: null,
      owner_account_id: 'hub-ai-newsroom',
    });
    // The proposal does not touch the draft.
    expect((await newsroom('/' + d.id)).json).toMatchObject({
      body: '## 作ったもの\nまだ',
      version: 1,
    });
    const student = '00000000-0000-4000-8000-000000000001';
    expect(
      (
        await newsroom('/' + student + '/chat', {
          method: 'POST',
          body: { prompt: 'p', reply: 'r' },
        })
      ).status,
    ).toBe(404);
    expect(await count('SELECT count(*) n FROM writing_chat_turns WHERE draft_id=?', student)).toBe(
      0,
    );
    for (const body of [
      { prompt: 'p' },
      { prompt: 'p', reply: 'r', agent: '' },
      { prompt: 'p', reply: 'r', draftId: student },
      { prompt: 'p', reply: 'r', sections: [{ heading: 'h' }] },
      { prompt: 'p', reply: 'r', parentId: 'x' },
    ])
      expect((await newsroom('/' + d.id + '/chat', { method: 'POST', body })).status).toBe(400);
    expect((await newsroom('/' + d.id + '/chat', { method: 'GET' })).status).toBe(405);
    // A branch from a chosen turn (the canvas), the same as add_writing_turn's parent_id.
    const second = await newsroom('/' + d.id + '/chat', {
      method: 'POST',
      body: { prompt: '続き', reply: 'r' },
    });
    const branch = await newsroom('/' + d.id + '/chat', {
      method: 'POST',
      body: { prompt: '別の切り口', reply: 'r', parentId: r.json.turn.id },
    });
    expect(branch.status).toBe(201);
    const parents = await (
      await db()
    )
      .prepare('SELECT id,parent_id FROM writing_chat_turns WHERE id IN (?,?)')
      .bind(second.json.turn.id, branch.json.turn.id)
      .all<{ id: string; parent_id: string }>();
    expect(parents.results.map((x) => x.parent_id)).toEqual([r.json.turn.id, r.json.turn.id]);
    const other = await create('別の記事', 'b');
    const stray = await newsroom('/' + other.id + '/chat', {
      method: 'POST',
      body: { prompt: 'p', reply: 'r', parentId: r.json.turn.id },
    });
    expect(stray.status).toBe(404);
  });
});

describe('書くセッションの待ち受け as the AI writer (DECISIONS 2026-12-17)', () => {
  it('waits on its own draft, receives the request sent from the screen, and answers it once', async () => {
    const d = await create('待ち受けの記事', '架空の本文');
    expect((await newsroom('/' + d.id + '/wait', { method: 'POST', body: {} })).json).toEqual({
      request: null,
    });
    const listener = await (
      await db()
    )
      .prepare(
        'SELECT agent_name,grant_id,owner_account_id FROM writing_chat_listeners WHERE draft_id=?',
      )
      .bind(d.id)
      .first();
    expect(listener).toEqual({
      agent_name: 'AI 記者の AI',
      grant_id: null,
      owner_account_id: 'hub-ai-newsroom',
    });
    // The screen (the AI writer's browser session) asked; inserted here as that route does.
    const requestId = '00000000-0000-4000-8000-0000000000a1';
    await (
      await db()
    )
      .prepare(
        "INSERT INTO writing_chat_requests(id,draft_id,owner_account_id,prompt,created_at_ms) VALUES(?,?,'hub-ai-newsroom','架空の頼み',?)",
      )
      .bind(requestId, d.id, NOW)
      .run();
    const got = await newsroom('/' + d.id + '/wait', {
      method: 'POST',
      body: { agent: 'Claude Code' },
    });
    expect(got.json).toEqual({ request: { id: requestId, prompt: '架空の頼み', parentId: null } });
    const answer = await newsroom('/' + d.id + '/chat', {
      method: 'POST',
      body: { agent: 'Claude Code', requestId, reply: '架空の返事' },
    });
    expect(answer.status).toBe(201);
    expect(
      await (
        await db()
      )
        .prepare(
          'SELECT t.prompt,r.turn_id=t.id AS linked FROM writing_chat_requests r JOIN writing_chat_turns t ON t.id=r.turn_id WHERE r.id=?',
        )
        .bind(requestId)
        .first(),
    ).toEqual({ prompt: '架空の頼み', linked: 1 });
    expect(
      (
        await newsroom('/' + d.id + '/chat', {
          method: 'POST',
          body: { requestId, reply: '二度目' },
        })
      ).json.error,
    ).toBe('request_closed');
    const student = '00000000-0000-4000-8000-000000000001';
    expect((await newsroom('/' + student + '/wait', { method: 'POST', body: {} })).status).toBe(
      404,
    );
    expect((await newsroom('/' + d.id + '/wait', { method: 'GET' })).status).toBe(405);
  });
  it('waits on at most 3 drafts at once (409 busy), and waiting again on a held one is not a new one', async () => {
    const held = { waitMs: 40_000, intervalMs: 100_000 };
    const ds = [];
    for (let n = 0; n < 4; n += 1) ds.push(await create('待ち受けの上限 ' + n, '架空の本文'));
    for (const d of ds.slice(0, 3))
      expect(
        (await newsroom('/' + d.id + '/wait', { method: 'POST', body: {}, wait: held })).status,
      ).toBe(200);
    const busy = await newsroom('/' + ds[3].id + '/wait', { method: 'POST', body: {} });
    expect(busy.status).toBe(409);
    expect(busy.json.error).toBe('busy');
    expect(
      (await newsroom('/' + ds[0].id + '/wait', { method: 'POST', body: {}, wait: held })).status,
    ).toBe(200);
    // ほかの試験の待ち受けに残さない。
    await (
      await db()
    )
      .prepare(
        "UPDATE writing_chat_listeners SET until_ms=? WHERE owner_account_id='hub-ai-newsroom'",
      )
      .bind(NOW)
      .run();
  });
});

describe('publishing as the AI writer', () => {
  it('publishes under 「Hub の AI 記者」 with the 「AI が生成」 mark, then edits it in place', async () => {
    const d = await create('AI 記者の記事', '## はじめに\nハブで見つけた話題');
    const r = await publish(d.id, d.version, { audience: '1年生' });
    expect(r.status).toBe(201);
    const articleId = r.json.articleId as string;
    expect(r.json.articleUrl).toBe(ORIGIN + '/articles/' + articleId);
    const article = await call<{ entry: Record<string, unknown>; author: Record<string, unknown> }>(
      {
        action: 'readPublished',
        draft: articleId,
      },
    );
    expect(article.entry).toMatchObject({
      title: 'AI 記者の記事',
      summary: 'AI 記者の概要',
      tags: ['ハブ'],
      audience: '1年生',
    });
    expect(article.author).toMatchObject({ id: 'hub-ai', name: 'Hub の AI 記者' });
    expect(await call({ action: 'aiPublic', input: [articleId] })).toEqual({
      [articleId]: 'generated',
    });
    expect(
      await (
        await db()
      )
        .prepare('SELECT account_id,via,grant_id FROM ai_article_publications WHERE content_id=?')
        .bind(articleId)
        .first(),
    ).toEqual({ account_id: 'hub-ai-newsroom', via: 'newsroom', grant_id: null });
    // Once published: no second publication, no draft-only edit, no delete.
    expect((await publish(d.id, d.version)).json.error).toBe('already_published');
    expect(
      (
        await newsroom('/' + d.id, {
          method: 'PUT',
          body: { title: 'x', body: 'y', expectedVersion: d.version },
        })
      ).status,
    ).toBe(409);
    expect(
      (await newsroom('/' + d.id, { method: 'DELETE', body: { expectedVersion: d.version } }))
        .status,
    ).toBe(409);
    // revise keeps it public and carries the summary and tags over.
    const revised = await newsroom('/' + d.id + '/revise', {
      method: 'POST',
      body: {
        title: 'AI 記者の記事（直した）',
        body: '## はじめに\n直した',
        expectedVersion: d.version,
      },
    });
    expect(revised.status).toBe(200);
    expect(revised.json).toMatchObject({ articleId, version: d.version + 1 });
    const after = await call<{ entry: Record<string, unknown> }>({
      action: 'readPublished',
      draft: articleId,
    });
    expect(after.entry).toMatchObject({
      title: 'AI 記者の記事（直した）',
      body: '## はじめに\n直した',
      summary: 'AI 記者の概要',
    });
    expect(
      (await newsroom('')).json.drafts.find((x: { id: string }) => x.id === d.id),
    ).toMatchObject({ articleUrl: ORIGIN + '/articles/' + articleId });
  });
  it('refuses secret-looking text, AI memos and photo markers without echoing the value', async () => {
    const secret = 'ghp_' + 'D'.repeat(36);
    for (const body of [
      '鍵 ' + secret,
      '（AIメモ：選んだ理由）\n\n本文',
      '本文\n\n（写真：画面）',
    ]) {
      const d = await create('検査で止まる', body);
      const r = await publish(d.id, d.version);
      expect(r.status).toBe(422);
      expect(r.raw).not.toContain(secret);
      expect(
        await count('SELECT count(*) n FROM article_publications WHERE draft_id=?', d.id),
      ).toBe(0);
      expect(
        (await newsroom('/' + d.id, { method: 'DELETE', body: { expectedVersion: d.version } }))
          .status,
      ).toBe(200);
    }
  });
  it('validates the public fields like the app does', async () => {
    const d = await create('項目の検査', '本文');
    expect((await publish(d.id, d.version, { summary: '' })).status).toBe(400);
    expect((await publish(d.id, d.version, { tags: ['a', 'b', 'c', 'd', 'e', 'f'] })).status).toBe(
      400,
    );
    expect((await publish(d.id, d.version, { tags: ['x'.repeat(25)] })).status).toBe(400);
    expect((await publish(d.id, d.version, { confirmPublic: false })).status).toBe(400);
    expect((await publish(d.id, d.version + 1)).json.error).toBe('version_conflict');
    expect(
      (await newsroom('/' + d.id, { method: 'DELETE', body: { expectedVersion: d.version } }))
        .status,
    ).toBe(200);
  });
  it('publishes at most 3 in 24 hours (counting the one above), then refuses with 429', async () => {
    const results: number[] = [];
    for (let n = 0; n < 3; n++) {
      const d = await create('上限 ' + n, '本文 ' + n);
      results.push((await publish(d.id, d.version)).status);
    }
    expect(results).toEqual([201, 201, 429]);
    expect((await newsroom('')).json.publishedLast24h).toBe(3);
    // A day later the window has moved on.
    const later = NOW + 24 * 60 * 60_000 + 1;
    const d = await newsroom('', {
      method: 'POST',
      body: { title: '翌日', body: '本文' },
      now: later,
    });
    const next = await newsroom('/' + d.json.id + '/publish', {
      method: 'POST',
      now: later,
      body: { expectedVersion: 1, summary: '翌日の概要', tags: [] },
    });
    expect(next.status).toBe(201);
  });
  it('stops editing while a report is open, hides on a stop, and stops everything when the account is suspended', async () => {
    const d = await create('通報される記事', '本文');
    // Today's limit is full, so this one is published two days later.
    const later = NOW + 2 * 24 * 60 * 60_000;
    const published = (
      await newsroom('/' + d.id + '/publish', {
        method: 'POST',
        now: later,
        body: { expectedVersion: d.version, summary: '概要', tags: [] },
      })
    ).json.articleId;
    expect(published).toBeTruthy();
    await (
      await db()
    )
      .prepare(
        'INSERT INTO article_reports(id,content_id,reporter_account_id,reason,created_at_ms) VALUES(?,?,?,?,?)',
      )
      .bind(crypto.randomUUID(), published, 'account-s', 'spam', later)
      .run();
    const blocked = await newsroom('/' + d.id + '/revise', {
      method: 'POST',
      now: later,
      body: { title: '通報中に直す', body: '本文2', expectedVersion: d.version },
    });
    expect(blocked.status).toBe(409);
    expect((await newsroom('/' + d.id, { now: later })).json.version).toBe(d.version);
    await (
      await db()
    )
      .prepare(
        'INSERT INTO article_publication_stops(content_id,owner_account_id,source_version,stopped_at_ms) VALUES(?,?,?,?)',
      )
      .bind(published, 'hub-ai-newsroom', d.version, later)
      .run();
    expect(await call({ action: 'readPublished', draft: published })).toBeNull();
    await (
      await db()
    )
      .prepare("UPDATE private_accounts SET status='suspended' WHERE id='hub-ai-newsroom'")
      .run();
    expect(
      (await newsroom('', { method: 'POST', body: { title: 't', body: 'b' }, now: later })).status,
    ).toBe(409);
    expect((await newsroom('/' + d.id, { now: later })).status).toBe(404);
    await (
      await db()
    )
      .prepare("UPDATE private_accounts SET status='active' WHERE id='hub-ai-newsroom'")
      .run();
  });
});
