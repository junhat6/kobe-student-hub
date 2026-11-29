import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { workerModules } from './helpers/worker-modules';
import type { PrivateDraft } from '../worker/drafts';
import { splitAiDisclosure } from '../src/shared/ai-disclosure';

// #362 (G17): the 「AI による生成」 mark, its MCP default and the owner's choice of it.
const O = 'https://app.example.invalid',
  NOW = 1800000000000;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let mf: Miniflare,
  users: Session[] = [];
const id = () => crypto.randomUUID();
const h = (n = 0) => ({
  Cookie: [users[n].setCookie, users[n].contextCookie].map((s) => s.split(';')[0]).join('; '),
  Origin: O,
  Authorization: 'Bearer csrf.' + users[n].csrfToken,
});
async function call<T>(path: string, input: unknown, n = 0): Promise<T> {
  const response = await mf.dispatchFetch(O + '/fixture/' + path, {
    method: 'POST',
    headers: { ...h(n), 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return (await response.json()) as T;
}
async function boot(until = '￿') {
  users = [];
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules('.worker/media-test.js'),
      compatibilityDate: '2026-11-03',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
      outboundService() {
        throw Error('Unexpected outbound');
      },
    }),
  );
  const db = await mf.getD1Database('DB');
  for (const file of readdirSync('migrations')
    .filter((f) => f.endsWith('.sql') && f < until)
    .sort()) {
    const raw = readFileSync('migrations/' + file, 'utf8');
    for (const sql of (raw.includes('-- @statement')
      ? raw.split(/^-- @statement\s*$/m)
      : raw.split(/;\s*(?:\n|$)/)
    )
      .map((s) => s.replace(/^--.*$/gm, '').trim())
      .filter(Boolean))
      await db.prepare(sql).run();
  }
  for (let n = 0; n < 2; n++) {
    await db
      .prepare(
        "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES(?,?,?,'active',?)",
      )
      .bind('account-' + n, 'subject-' + n, n + '@st.kobedenshi.ac.jp', NOW)
      .run();
    users.push(
      (await (
        await mf.dispatchFetch(O + '/fixture/session', { headers: { 'X-Test-Who': String(n) } })
      ).json()) as Session,
    );
    await db
      .prepare(
        "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES(?,'公開表示名','','','','画',0)",
      )
      .bind('ai-author-' + n)
      .run();
    await db
      .prepare(
        'INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES(?,?)',
      )
      .bind('account-' + n, 'ai-author-' + n)
      .run();
  }
}

const GRANT = '00000000-0000-4000-8000-000000000000';
async function mark(table: string, draftId: string, n: number) {
  const db = await mf.getD1Database('DB');
  await db
    .prepare(`INSERT INTO ${table}(draft_id,account_id,grant_id,created_at_ms) VALUES(?,?,?,?)`)
    .bind(draftId, 'account-' + n, GRANT, NOW)
    .run();
}
/** A published article; `agent` records the draft as made by an AI agent over MCP first. */
async function article({ agent = false, n = 0 } = {}) {
  const d = await call<PrivateDraft>(
    'draft',
    { title: 'AI article ' + id().slice(0, 8), body: '本文だけ' },
    n,
  );
  if (agent) await mark('agent_draft_origins', d.id, n);
  const p = await call<{ contentId: string } | null>(
    'article-publish',
    {
      id: d.id,
      input: {
        expectedVersion: d.version,
        confirmPublic: true,
        summary: 'AI overview',
        tags: [],
        minutes: 1,
        mediaIds: [],
      },
    },
    n,
  );
  expect(p).not.toBeNull();
  return { draftId: d.id, contentId: p!.contentId };
}
async function project({ agent = false, publish = true, n = 0 } = {}) {
  const d = await call<{ id: string }>(
    'project-draft',
    {
      title: 'AI project ' + id().slice(0, 8),
      description: '説明だけ',
      githubUrl: '',
      demoUrl: '',
    },
    n,
  );
  if (agent) await mark('agent_project_draft_origins', d.id, n);
  if (!publish) return { draftId: d.id, projectId: '' };
  const p = await call<{ projectId: string } | null>(
    'project-publish',
    { id: d.id, input: { expectedVersion: 1, confirmPublic: true, mediaIds: [] } },
    n,
  );
  expect(p).not.toBeNull();
  return { draftId: d.id, projectId: p!.projectId };
}
const own = (kind: 'articles' | 'projects', draftId: string, n = 0, headers = h(n)) =>
  mf.dispatchFetch(O + `/api/private/ai-disclosures/${kind}/${draftId}`, { headers });
const choose = (
  kind: 'articles' | 'projects',
  draftId: string,
  body: unknown,
  n = 0,
  headers: Record<string, string> = {},
) =>
  mf.dispatchFetch(O + `/api/private/ai-disclosures/${kind}/${draftId}`, {
    method: 'PUT',
    headers: { ...h(n), 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const articlePage = async (contentId: string) => {
  const response = await mf.dispatchFetch(O + '/api/articles/' + contentId);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};
const projectPage = async (projectId: string) => {
  const response = await mf.dispatchFetch(O + '/api/projects/' + projectId);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

describe('AI disclosure DTO helper', () => {
  it('takes the optional level off and refuses any other value', () => {
    expect(splitAiDisclosure({ a: 1 })).toEqual({ rest: { a: 1 }, ai: undefined });
    expect(splitAiDisclosure({ a: 1, ai: 'generated' })).toEqual({
      rest: { a: 1 },
      ai: 'generated',
    });
    expect(splitAiDisclosure({ a: 1, ai: 'assisted' })).toEqual({ rest: { a: 1 }, ai: 'assisted' });
    for (const ai of ['none', 'GENERATED', '', null, 1, ['generated']])
      expect(splitAiDisclosure({ a: 1, ai })).toBeNull();
  });
});

describe('AI disclosures', () => {
  beforeAll(() => boot());
  afterAll(async () => {
    await mf?.dispose();
  });

  it('shows nothing for an ordinary article, and 「AI が生成」 for an MCP draft by default', async () => {
    const plain = await article();
    expect(Object.hasOwn(await articlePage(plain.contentId), 'ai')).toBe(false);
    const res = await own('articles', plain.draftId);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ level: 'none' });
    const made = await article({ agent: true });
    expect((await articlePage(made.contentId)).ai).toBe('generated');
    expect(await (await own('articles', made.draftId)).json()).toEqual({ level: 'generated' });
  });

  it('lets the owner change the level while the article stays public', async () => {
    const made = await article({ agent: true });
    const set = await choose('articles', made.draftId, { level: 'assisted' });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ level: 'assisted' });
    expect((await articlePage(made.contentId)).ai).toBe('assisted');
    // 'none' overrides the MCP default and removes the key from the public DTO.
    expect((await choose('articles', made.draftId, { level: 'none' })).status).toBe(200);
    expect(Object.hasOwn(await articlePage(made.contentId), 'ai')).toBe(false);
    expect(await (await own('articles', made.draftId)).json()).toEqual({ level: 'none' });
    expect((await choose('articles', made.draftId, { level: 'generated' })).status).toBe(200);
    expect((await articlePage(made.contentId)).ai).toBe('generated');
    // The public DTO carries the level only: no draft id or account.
    const text = JSON.stringify(await articlePage(made.contentId));
    expect(text).not.toContain(made.draftId);
    expect(text).not.toContain('account-0');
  });

  it('refuses malformed bodies with 400 and keeps the previous level', async () => {
    const a = await article();
    expect((await choose('articles', a.draftId, { level: 'assisted' })).status).toBe(200);
    for (const body of [
      { level: 'GENERATED' },
      { level: '' },
      { level: null },
      { level: 'assisted', extra: true },
      {},
      [],
      'not json',
    ])
      expect((await choose('articles', a.draftId, body)).status, JSON.stringify(body)).toBe(400);
    expect((await choose('articles', a.draftId, 'x'.repeat(400))).status).toBe(413);
    expect((await articlePage(a.contentId)).ai).toBe('assisted');
  });

  it('keeps the level to the draft owner: other students, no CSRF and no session fail', async () => {
    const a = await article();
    expect((await choose('articles', a.draftId, { level: 'generated' }, 1)).status).toBe(404);
    expect((await own('articles', a.draftId, 1)).status).toBe(404);
    expect(
      (await choose('articles', a.draftId, { level: 'generated' }, 0, { Authorization: '' }))
        .status,
    ).toBe(401);
    expect(
      (
        await choose('articles', a.draftId, { level: 'generated' }, 0, {
          Origin: 'https://other.example.invalid',
        })
      ).status,
    ).toBe(401);
    expect((await own('articles', a.draftId, 0, {} as ReturnType<typeof h>)).status).toBe(404);
    expect(
      (
        await mf.dispatchFetch(O + `/api/private/ai-disclosures/articles/${a.draftId}`, {
          method: 'DELETE',
          headers: h(),
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await mf.dispatchFetch(O + `/api/private/ai-disclosures/articles/${a.draftId}?x=1`, {
          headers: h(),
        })
      ).status,
    ).toBe(404);
    expect(Object.hasOwn(await articlePage(a.contentId), 'ai')).toBe(false);
  });

  it('gives projects the same default and choice, and an MCP project draft starts at generated', async () => {
    const draftOnly = await project({ agent: true, publish: false });
    expect(await (await own('projects', draftOnly.draftId)).json()).toEqual({ level: 'generated' });
    const p = await project({ agent: true });
    expect((await projectPage(p.projectId)).ai).toBe('generated');
    expect((await choose('projects', p.draftId, { level: 'assisted' })).status).toBe(200);
    expect((await projectPage(p.projectId)).ai).toBe('assisted');
    const plain = await project();
    expect(Object.hasOwn(await projectPage(plain.projectId), 'ai')).toBe(false);
    // An article draft id under the projects path is not this owner's project draft.
    const a = await article();
    expect((await choose('projects', a.draftId, { level: 'assisted' })).status).toBe(404);
  });

  it('enforces the owner boundary in the database as well', async () => {
    const a = await article();
    const theirs = await article({ n: 1 });
    const db = await mf.getD1Database('DB');
    await expect(
      db
        .prepare(
          "INSERT INTO article_ai_disclosures(draft_id,owner_account_id,level,updated_at_ms) VALUES(?,'account-0','generated',?)",
        )
        .bind(theirs.draftId, NOW)
        .run(),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(
          "INSERT INTO article_ai_disclosures(draft_id,owner_account_id,level,updated_at_ms) VALUES(?,'account-0','partly',?)",
        )
        .bind(a.draftId, NOW)
        .run(),
    ).rejects.toThrow();
    expect((await choose('articles', a.draftId, { level: 'assisted' })).status).toBe(200);
    await expect(
      db
        .prepare("UPDATE article_ai_disclosures SET owner_account_id='account-1' WHERE draft_id=?")
        .bind(a.draftId)
        .run(),
    ).rejects.toThrow();
  });

  it('a stopped article or project answers 404 without its level (the page bound stops it before readPublic)', async () => {
    const a = await article({ agent: true });
    const p = await project({ agent: true });
    for (const [kind, target] of [
      ['article', a.contentId],
      ['project', p.projectId],
    ] as const)
      expect(
        await call('stop', {
          kind,
          id: target,
          input: { expectedSourceVersion: 1, confirmStop: true },
        }),
      ).not.toBeNull();
    const article404 = await mf.dispatchFetch(O + '/api/articles/' + a.contentId);
    expect(article404.status).toBe(404);
    expect(await article404.text()).not.toContain('generated');
    const project404 = await mf.dispatchFetch(O + '/api/projects/' + p.projectId);
    expect(project404.status).toBe(404);
    expect(await project404.text()).not.toContain('generated');
  });

  it('enforces the owner boundary on the project table as well', async () => {
    const theirs = await project({ n: 1, publish: false });
    const db = await mf.getD1Database('DB');
    await expect(
      db
        .prepare(
          "INSERT INTO project_ai_disclosures(draft_id,owner_account_id,level,updated_at_ms) VALUES(?,'account-0','generated',?)",
        )
        .bind(theirs.draftId, NOW)
        .run(),
    ).rejects.toThrow();
    const a = await article();
    await expect(
      db
        .prepare(
          "INSERT INTO project_ai_disclosures(draft_id,owner_account_id,level,updated_at_ms) VALUES(?,'account-0','generated',?)",
        )
        .bind(a.draftId, NOW)
        .run(),
    ).rejects.toThrow();
  });

  it('refuses a change once the student is no longer enrolled', async () => {
    const a = await article({ n: 1 });
    const db = await mf.getD1Database('DB');
    await db
      .prepare("DELETE FROM private_enrollment_periods WHERE owner_account_id='account-1'")
      .run();
    expect((await choose('articles', a.draftId, { level: 'generated' }, 1)).status).toBe(403);
    expect(Object.hasOwn(await articlePage(a.contentId), 'ai')).toBe(false);
  });
});

describe('AI disclosures before migration 0060 (the previous schema)', () => {
  beforeAll(() => boot('0060'));
  afterAll(async () => {
    await mf?.dispose();
  });
  it('still serves the article and project pages without a mark', async () => {
    const a = await article({ agent: true });
    const p = await project({ agent: true });
    expect(Object.hasOwn(await articlePage(a.contentId), 'ai')).toBe(false);
    expect(Object.hasOwn(await projectPage(p.projectId), 'ai')).toBe(false);
    // Without the table the choice is unavailable, never a silent success.
    expect((await choose('articles', a.draftId, { level: 'assisted' })).status).toBe(503);
  });
});
