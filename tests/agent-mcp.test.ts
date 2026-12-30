import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { scanForSecrets } from '../src/shared/secret-scan';

const ORIGIN = 'https://app.example.invalid';
const NOW = 1_800_000_000_000;
const REDIRECT = 'http://127.0.0.1:33418/callback';
let mf: Miniflare;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
type Http = { status: number; headers: Record<string, string>; body: string } | null;
let users: Record<string, Session>;

async function call<T>(input: Record<string, unknown>): Promise<T> {
  return (await (
    await mf.dispatchFetch('https://fixture.test', {
      method: 'POST',
      body: JSON.stringify({ now: NOW, ...input }),
    })
  ).json()) as T;
}
const http = (
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; now?: number } = {},
) => call<Http>({ action: 'http', url: ORIGIN + path, ...init });
const cookie = (s: Session) =>
  [s.setCookie, s.contextCookie].map((v) => v.split(';')[0]).join('; ');
const browser = (s: Session, write = false): Record<string, string> =>
  write
    ? {
        Cookie: cookie(s),
        Origin: ORIGIN,
        Authorization: 'Bearer csrf.' + s.csrfToken,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      }
    : { Cookie: cookie(s) };
const b64 = (buf: Buffer) => buf.toString('base64url');
const form = (values: Record<string, string>) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(values).toString(),
});

async function registerClient(name = 'Claude Code') {
  const r = await http('/api/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
  });
  expect(r!.status).toBe(201);
  return JSON.parse(r!.body).client_id as string;
}
async function startAuthorization(
  clientId: string,
  extra: Record<string, string> = {},
  verifier = b64(randomBytes(32)),
  challenge = b64(createHash('sha256').update(verifier).digest()),
) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    scope: 'drafts',
    resource: ORIGIN + '/api/mcp',
    ...extra,
  });
  const r = await http('/api/oauth/authorize?' + q);
  return { r: r!, verifier };
}
async function connect(who = 'a', canPublish = true) {
  const clientId = await registerClient();
  const { r, verifier } = await startAuthorization(clientId);
  expect(r.status).toBe(302);
  const location = new URL(r.headers.location);
  expect(location.origin + location.pathname).toBe(ORIGIN + '/connect');
  const requestId = location.searchParams.get('request')!;
  const consent = await http('/api/private/agent-connections/requests/' + requestId, {
    headers: browser(users[who]),
  });
  expect(JSON.parse(consent!.body)).toEqual({
    clientName: 'Claude Code',
    destination: 'この端末のアプリ',
    scope: 'drafts',
  });
  const decided = await http('/api/private/agent-connections/requests/' + requestId, {
    method: 'POST',
    headers: browser(users[who], true),
    // The current consent screen sends canPublish: true; an older open tab sends only the decision.
    body: JSON.stringify(canPublish ? { decision: 'allow', canPublish } : { decision: 'allow' }),
  });
  const redirectTo = new URL(JSON.parse(decided!.body).redirectTo);
  expect(redirectTo.searchParams.get('state')).toBe('st-1');
  expect(redirectTo.searchParams.get('iss')).toBe(ORIGIN);
  const code = redirectTo.searchParams.get('code')!;
  const token = await http(
    '/api/oauth/token',
    form({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: ORIGIN + '/api/mcp',
    }),
  );
  expect(token!.status).toBe(200);
  const pair = JSON.parse(token!.body);
  return { clientId, code, verifier, ...pair } as {
    clientId: string;
    code: string;
    verifier: string;
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
}
let rpcId = 0;
async function rpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const r = await http('/api/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return { status: r!.status, headers: r!.headers, json: r!.body ? JSON.parse(r!.body) : null };
}
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) =>
  (await rpc(token, 'tools/call', { name, arguments: args })).json.result as {
    content: { text: string }[];
    structuredContent?: Record<string, any>;
    isError?: boolean;
  };

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: '.worker/agent-mcp-test.js',
      compatibilityDate: '2026-11-03',
      // 本番と同じく、呼び出し側が切れたら request.signal が知らせる。
      compatibilityFlags: ['enable_request_signal'],
      d1Databases: ['DB'],
    }),
  );
  const db = await mf.getD1Database('DB');
  for (const file of readdirSync('migrations')
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    const raw = readFileSync('migrations/' + file, 'utf8');
    const statements = (
      raw.includes('-- @statement') ? raw.split(/^-- @statement\s*$/m) : raw.split(/;\s*(?:\n|$)/)
    )
      .map((sql) => sql.replace(/^--.*$/gm, '').trim())
      .filter(Boolean);
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }
  for (const who of [
    'a',
    'b',
    'c',
    'd',
    'e',
    'f',
    'g',
    'h',
    'i',
    'j',
    'k',
    'l',
    'm',
    'n',
    'o',
    'p',
    'q',
    'r',
    's',
    // 't' 'u' 'v' は待ち受けの試験（時計を進める・待ち受けの数を数えるので、ほかの試験と分ける）。
    't',
    'u',
    'v',
  ])
    await db
      .prepare(
        "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES(?,?,?,'active',?)",
      )
      .bind('account-' + who, 'subject-' + who, who + '@st.kobedenshi.ac.jp', NOW)
      .run();
  await db
    .prepare(
      "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES('pub-b','公開名B','分野','学年','自己紹介','B',0)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES('account-b','pub-b')",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES('pub-f','公開名F','分野','学年','自己紹介','F',0)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES('account-f','pub-f')",
    )
    .run();
  // "i" and "j" are two students with public profiles for the project journal (#276).
  // "n", "o" and "p" publish through publish_draft (owner decision 2026-12-09); "q" has no profile.
  for (const who of ['i', 'j', 'l', 'n', 'o', 'p']) {
    await db
      .prepare(
        "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES(?,?,'分野','学年','自己紹介','J',0)",
      )
      .bind('pub-' + who, '公開名' + who.toUpperCase())
      .run();
    await db
      .prepare(
        'INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES(?,?)',
      )
      .bind('account-' + who, 'pub-' + who)
      .run();
  }
  users = {};
  for (const who of [
    'a',
    'b',
    'c',
    'd',
    'f',
    'g',
    'h',
    'i',
    'j',
    'k',
    'l',
    'm',
    'n',
    'o',
    'p',
    'q',
    'r',
    's',
    // 't' 'u' 'v' は待ち受けの試験（時計を進める・待ち受けの数を数えるので、ほかの試験と分ける）。
    't',
    'u',
    'v',
  ])
    users[who] = await call<Session>({ action: 'session', who });
  // "e" has a live session but no enrollment period (graduated / not yet declared).
  users.e = await call<Session>({ action: 'session', who: 'e', enrollment: false });
});
afterAll(async () => {
  await mf?.dispose();
});

describe('discovery and the closed release gate', () => {
  it('stays unmounted unless the release flag is set', async () => {
    expect(
      await call<boolean>({ action: 'disabled', url: ORIGIN + '/api/mcp', method: 'POST' }),
    ).toBe(true);
  });
  it('serves RFC 9728 / RFC 8414 metadata and a 401 that points to it', async () => {
    const prm = JSON.parse((await http('/.well-known/oauth-protected-resource/api/mcp'))!.body);
    expect(prm).toMatchObject({
      resource: ORIGIN + '/api/mcp',
      authorization_servers: [ORIGIN],
      scopes_supported: ['drafts'],
    });
    const asm = JSON.parse((await http('/.well-known/oauth-authorization-server'))!.body);
    expect(asm).toMatchObject({
      issuer: ORIGIN,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      registration_endpoint: ORIGIN + '/api/oauth/register',
    });
    const r = await http('/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r!.status).toBe(401);
    expect(r!.headers['www-authenticate']).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    const bad = await rpc('ksh_at_' + 'x'.repeat(43), 'tools/list');
    expect(bad.status).toBe(401);
    expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
    expect((await http('/api/mcp'))!.status).toBe(405);
  });
});

describe('the /mcp alias (Codex CLI registered with /mcp and sent it as the resource)', () => {
  it('serves its own metadata and a 401 that points to it', async () => {
    const prm = JSON.parse((await http('/.well-known/oauth-protected-resource/mcp'))!.body);
    expect(prm).toMatchObject({ resource: ORIGIN + '/mcp', authorization_servers: [ORIGIN] });
    const root = JSON.parse((await http('/.well-known/oauth-protected-resource'))!.body);
    expect(root.resource).toBe(ORIGIN + '/api/mcp');
    const r = await http('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(r!.status).toBe(401);
    expect(r!.headers['www-authenticate']).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect((await http('/mcp'))!.status).toBe(405);
    expect(await http('/mcpx')).toBeNull();
    expect(await http('/.well-known/oauth-protected-resource/mcpx')).toBeNull();
  });
  // "k" is used only here, so this connection does not change the other students' lists.
  it('accepts resource=/mcp at authorize and token, and the token works on both paths', async () => {
    const clientId = await registerClient('Codex');
    const { r, verifier } = await startAuthorization(clientId, { resource: ORIGIN + '/mcp' });
    expect(r.status).toBe(302);
    const location = new URL(r.headers.location);
    expect(location.origin + location.pathname).toBe(ORIGIN + '/connect');
    const requestId = location.searchParams.get('request')!;
    const decided = await http('/api/private/agent-connections/requests/' + requestId, {
      method: 'POST',
      headers: browser(users.k, true),
      body: JSON.stringify({ decision: 'allow' }),
    });
    const code = new URL(JSON.parse(decided!.body).redirectTo).searchParams.get('code')!;
    const token = await http(
      '/api/oauth/token',
      form({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        resource: ORIGIN + '/mcp',
      }),
    );
    expect(token!.status).toBe(200);
    const access = JSON.parse(token!.body).access_token as string;
    const viaAlias = await http('/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + access,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(viaAlias!.status).toBe(200);
    expect(JSON.parse(viaAlias!.body).result.tools.length).toBeGreaterThan(0);
    expect((await rpc(access, 'tools/list')).status).toBe(200);
  });
  it('still rejects look-alike resources', async () => {
    const clientId = await registerClient();
    for (const resource of [
      ORIGIN + '/mcp/',
      ORIGIN + '/mcpx',
      ORIGIN + '/api/mcp/',
      'https://other.example/mcp',
    ]) {
      const { r } = await startAuthorization(clientId, { resource });
      expect(new URL(r.headers.location).searchParams.get('error')).toBe('invalid_target');
    }
  });
});

describe('authorization flow', () => {
  it('rejects unregistered redirect URIs without redirecting, and non-https/loopback registration', async () => {
    const clientId = await registerClient();
    const { r } = await startAuthorization(clientId, { redirect_uri: 'https://evil.example/cb' });
    expect(r.status).toBe(400);
    expect(r.headers.location).toBeUndefined();
    const reg = await http('/api/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }),
    });
    expect(reg!.status).toBe(400);
  });
  it('requires PKCE S256 and a known resource', async () => {
    const clientId = await registerClient();
    const plain = await startAuthorization(clientId, { code_challenge_method: 'plain' });
    expect(new URL(plain.r.headers.location).searchParams.get('error')).toBe('invalid_request');
    const other = await startAuthorization(clientId, { resource: 'https://other.example/mcp' });
    expect(new URL(other.r.headers.location).searchParams.get('error')).toBe('invalid_target');
  });
  it('never redirects to a self-registered https URI before the student decides (no open redirect)', async () => {
    // Anyone can register a client through DCR, so an https redirect URI is not trusted
    // until the student has seen its host on the consent screen (RFC 9700 §4.11.2).
    const evil = 'https://evil.example/cb';
    const reg = await http('/api/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [evil] }),
    });
    const clientId = JSON.parse(reg!.body).client_id as string;
    const broken: Record<string, string>[] = [
      { response_type: 'token' },
      { code_challenge_method: 'plain' },
      { resource: 'https://other.example/mcp' },
      { scope: 'admin' },
    ];
    for (const extra of broken) {
      const { r } = await startAuthorization(clientId, { redirect_uri: evil, ...extra });
      expect(r.status).toBe(400);
      expect(r.headers.location).toBeUndefined();
    }
    const ok = await startAuthorization(clientId, { redirect_uri: evil });
    expect(new URL(ok.r.headers.location).origin).toBe(ORIGIN);
  });
  it('tells an https client the server is busy, not that the request is wrong, when requests run out', async () => {
    const reg = await http('/api/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.example/cb'] }),
    });
    const clientId = JSON.parse(reg!.body).client_id as string;
    // A window 10 hours earlier, so filling it does not touch the other tests' hour.
    const past = NOW - 10 * 3_600_000;
    const db = await mf.getD1Database('DB');
    await db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000)
         INSERT INTO agent_oauth_requests(request_hash,client_id,redirect_uri,state,code_challenge,created_at_ms,expires_at_ms)
         SELECT printf('%064d',i),?,'https://claude.example/cb',NULL,printf('%043d',0),?,? FROM n`,
      )
      .bind(clientId, past, past + 600_000)
      .run();
    const challenge = b64(
      createHash('sha256')
        .update(b64(randomBytes(32)))
        .digest(),
    );
    const query = (redirect: string) =>
      '/api/oauth/authorize?' +
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
    const busy = await http(query('https://claude.example/cb'), { now: past + 1 });
    expect(busy!.status).toBe(503);
    expect(busy!.headers.location).toBeUndefined();
    expect(busy!.body).toContain('混み合っています');
    expect(busy!.body).not.toContain('正しくありません');
    const wrong = await http(query('https://claude.example/cb').replace('S256', 'plain'), {
      now: past + 1,
    });
    expect(wrong!.status).toBe(400);
    expect(wrong!.body).toContain('正しくありません');
  });
  it('tells an https client to retry later, without a redirect or internals, when storing the request fails', async () => {
    const reg = await http('/api/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.example/cb'] }),
    });
    const clientId = JSON.parse(reg!.body).client_id as string;
    const db = await mf.getD1Database('DB');
    // Fail only this client's inserts so the other tests keep a working table.
    await db.exec(
      `CREATE TRIGGER fail_agent_request BEFORE INSERT ON agent_oauth_requests WHEN NEW.client_id='${clientId}' BEGIN SELECT RAISE(ABORT,'internal detail'); END`,
    );
    try {
      const challenge = b64(
        createHash('sha256')
          .update(b64(randomBytes(32)))
          .digest(),
      );
      const failed = await http(
        '/api/oauth/authorize?' +
          new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: 'https://claude.example/cb',
            code_challenge: challenge,
            code_challenge_method: 'S256',
          }),
      );
      expect(failed!.status).toBe(503);
      expect(failed!.headers.location).toBeUndefined();
      expect(failed!.body).toContain('接続の準備に失敗しました');
      expect(failed!.body).not.toContain('正しくありません');
      expect(failed!.body).not.toContain('internal detail');
    } finally {
      await db.exec('DROP TRIGGER fail_agent_request');
    }
  });
  it('needs a signed-in session to see or decide the consent request, and deny returns access_denied', async () => {
    const clientId = await registerClient();
    const { r } = await startAuthorization(clientId);
    const id = new URL(r.headers.location).searchParams.get('request')!;
    expect((await http('/api/private/agent-connections/requests/' + id))!.status).toBe(401);
    const noCsrf = await http('/api/private/agent-connections/requests/' + id, {
      method: 'POST',
      headers: { ...browser(users.a), 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(noCsrf!.status).toBe(401);
    const denied = await http('/api/private/agent-connections/requests/' + id, {
      method: 'POST',
      headers: browser(users.a, true),
      body: JSON.stringify({ decision: 'deny' }),
    });
    const to = new URL(JSON.parse(denied!.body).redirectTo);
    expect(to.searchParams.get('error')).toBe('access_denied');
    expect(to.searchParams.get('code')).toBeNull();
    // A decided request cannot be reused.
    const again = await http('/api/private/agent-connections/requests/' + id, {
      method: 'POST',
      headers: browser(users.a, true),
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(again!.status).toBe(404);
  });
  it('rejects a wrong verifier, and a replayed code revokes the connection', async () => {
    const c = await connect('c');
    const wrong = await http(
      '/api/oauth/token',
      form({
        grant_type: 'authorization_code',
        code: c.code,
        client_id: c.clientId,
        redirect_uri: REDIRECT,
        code_verifier: b64(randomBytes(32)),
      }),
    );
    expect(wrong!.status).toBe(400);
    expect((await rpc(c.access_token, 'tools/list')).status).toBe(401);
  });
  it('exchanges the RFC 7636 appendix B vector and rejects a malformed verifier without spending the code', async () => {
    const clientId = await registerClient();
    const { r, verifier } = await startAuthorization(
      clientId,
      {},
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    expect(r.status).toBe(302);
    const requestId = new URL(r.headers.location).searchParams.get('request')!;
    const decided = await http('/api/private/agent-connections/requests/' + requestId, {
      method: 'POST',
      headers: browser(users.c, true),
      body: JSON.stringify({ decision: 'allow' }),
    });
    const code = new URL(JSON.parse(decided!.body).redirectTo).searchParams.get('code')!;
    const exchange = (code_verifier: string) =>
      http(
        '/api/oauth/token',
        form({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: REDIRECT,
          code_verifier,
          resource: ORIGIN + '/api/mcp',
        }),
      );
    for (const bad of ['short', 'x'.repeat(129), verifier.slice(0, 42) + ' '])
      expect((await exchange(bad))!.status).toBe(400);
    const ok = await exchange(verifier);
    expect(ok!.status).toBe(200);
    expect((await rpc(JSON.parse(ok!.body).access_token, 'tools/list')).status).toBe(200);
  });
  it('rotates refresh tokens and revokes the connection when a spent refresh token is reused', async () => {
    const c = await connect('c');
    const next = await http(
      '/api/oauth/token',
      form({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.clientId }),
    );
    const pair = JSON.parse(next!.body);
    expect(pair.refresh_token).not.toBe(c.refresh_token);
    expect((await rpc(c.access_token, 'tools/list')).status).toBe(401);
    expect((await rpc(pair.access_token, 'tools/list')).status).toBe(200);
    const reuse = await http(
      '/api/oauth/token',
      form({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.clientId }),
    );
    expect(reuse!.status).toBe(400);
    expect((await rpc(pair.access_token, 'tools/list')).status).toBe(401);
  });
  it('expires access tokens after an hour', async () => {
    const c = await connect('c');
    const later = await http('/api/mcp', {
      method: 'POST',
      now: NOW + 3_600_001,
      headers: { Authorization: 'Bearer ' + c.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(later!.status).toBe(401);
  });
});

describe('MCP tools as the connected student', () => {
  it('negotiates versions and exposes no delete tools', async () => {
    const c = await connect('a');
    const init = await rpc(c.access_token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    });
    expect(init.json.result.protocolVersion).toBe('2025-06-18');
    const list = await rpc(c.access_token, 'tools/list');
    expect(list.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'add_writing_turn',
      'create_answer_draft',
      'create_draft',
      'create_project_draft',
      'create_question_draft',
      'get_article',
      'get_my_draft',
      'get_my_project_draft',
      'get_my_taste',
      'get_my_taste_materials',
      'get_project',
      'get_question',
      'get_student',
      'get_writing_chat',
      'get_writing_guide',
      'list_my_drafts',
      'list_my_projects',
      'list_recent_articles',
      'list_recent_projects',
      'list_writing_sessions',
      'publish_draft',
      'replace_my_taste',
      'search_public',
      'update_draft',
      'update_project_draft',
      'update_published_article',
      'wait_for_writing_request',
    ]);
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const stateless = await rpc(
      c.access_token,
      'tools/list',
      { _meta: meta },
      { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' },
    );
    expect(stateless.json.result).toMatchObject({ resultType: 'complete', cacheScope: 'public' });
    const mismatch = await rpc(
      c.access_token,
      'tools/list',
      { _meta: meta },
      { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call' },
    );
    expect([mismatch.status, mismatch.json.error.code]).toEqual([400, -32020]);
    const unknown = await rpc(
      c.access_token,
      'tools/list',
      {},
      { 'MCP-Protocol-Version': '1900-01-01' },
    );
    expect([unknown.status, unknown.json.error.code]).toEqual([400, -32022]);
  });
  it("creates, lists, reads and updates only the student's own private drafts", async () => {
    const c = await connect('a');
    const made = await tool(c.access_token, 'create_draft', {
      title: 'Docker で詰まった話',
      body: '## はじめに\n本文',
    });
    expect(made.isError).toBeUndefined();
    const draft = made.structuredContent!.draft;
    expect(draft.version).toBe(1);
    const listed = await tool(c.access_token, 'list_my_drafts');
    expect(listed.structuredContent!.drafts[0]).toMatchObject({
      id: draft.id,
      createdByAgent: true,
    });
    const read = await tool(c.access_token, 'get_my_draft', { id: draft.id });
    expect(read.structuredContent!.draft.body).toBe('## はじめに\n本文');
    const updated = await tool(c.access_token, 'update_draft', {
      id: draft.id,
      title: '直した',
      body: '本文2',
      expected_version: 1,
    });
    expect(updated.structuredContent!.draft.version).toBe(2);
    const stale = await tool(c.access_token, 'update_draft', {
      id: draft.id,
      title: 'x',
      body: 'y',
      expected_version: 1,
    });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain('先に更新');
    // Another student's connection cannot see or change it.
    const other = await connect('b');
    expect((await tool(other.access_token, 'get_my_draft', { id: draft.id })).isError).toBe(true);
    expect(
      (
        await tool(other.access_token, 'update_draft', {
          id: draft.id,
          title: 'x',
          body: 'y',
          expected_version: 2,
        })
      ).isError,
    ).toBe(true);
    // The student's connection list shows the connection and marks the agent draft.
    const mine = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.a) }))!.body,
    );
    expect(mine.connections[0]).toMatchObject({ clientName: 'Claude Code' });
    expect(Object.keys(mine.connections[0]).sort()).toEqual([
      'canPublish',
      'clientName',
      'createdAt',
      'expiresAt',
      'id',
      'lastUsedAt',
    ]);
    expect(mine.agentDraftIds).toContain(draft.id);
  });
  it('stores secret-looking text with a line-numbered notice that never echoes the value', async () => {
    const c = await connect('a');
    const secret = 'ghp_' + 'A'.repeat(36);
    const result = await tool(c.access_token, 'create_draft', {
      title: 'メモ',
      body: `一行目\n連絡先 someone@st.kobedenshi.ac.jp\nトークン ${secret}\n/Users/taro/project`,
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('本文 2 行目：メールアドレス');
    expect(result.content[0].text).toContain('本文 3 行目：アクセストークン');
    expect(result.content[0].text).toContain('本文 4 行目：ユーザー名入りのパス');
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.structuredContent!.warnings).toEqual([
      { field: 'body', kind: 'email', line: 2 },
      { field: 'body', kind: 'access_token', line: 3 },
      { field: 'body', kind: 'home_path', line: 4 },
    ]);
  });
  it('accepts only typed, bounded draft fields (HTTP 400 otherwise) and keeps summary/tag suggestions', async () => {
    const c = await connect('a');
    const call = (args: Record<string, unknown>) =>
      rpc(c.access_token, 'tools/call', { name: 'create_draft', arguments: args });
    for (const args of [
      { title: 'x', body: 'b', history: 'raw session' },
      { title: 'x'.repeat(201), body: 'b' },
      { title: '二行\nタイトル', body: 'b' },
      { title: 'x', body: 'b'.repeat(262145) },
      { title: 'x', body: 'b', tags: ['1', '2', '3', '4', '5', '6'] },
      { title: 'x', body: 'b', summary: 's'.repeat(301) },
      { title: 'x', body: { file: 'a.md' } },
      // #286: a title a reader cannot see is refused like a blank one.
      { title: '\u{1d159}', body: 'b' },
      { title: '\u2800\u200b', body: 'b' },
      { title: '\u{13441}\u3000', body: 'b' },
    ]) {
      const r = await call(args);
      expect([r.status, r.json.error.code]).toEqual([400, -32602]);
    }
    const ok = await call({
      title: '案つき',
      body: '本文',
      summary: '概要の案',
      tags: ['Docker', 'Docker', '学び'],
    });
    const id = ok.json.result.structuredContent.draft.id;
    const mine = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.a) }))!.body,
    );
    expect(mine.hints).toContainEqual({
      draftId: id,
      summary: '概要の案',
      tags: ['Docker', '学び'],
    });
  });
  it('limits agent-created drafts to 10 per account per day across connections', async () => {
    const first = await connect('d');
    const second = await connect('d');
    for (let n = 0; n < 10; n++)
      expect(
        (
          await tool(n % 2 ? first.access_token : second.access_token, 'create_draft', {
            title: 't' + n,
            body: 'b',
          })
        ).isError,
      ).toBeUndefined();
    const over = await tool(second.access_token, 'create_draft', { title: 'over', body: 'b' });
    expect(over.content[0].text).toContain('1日10件');
  });
  it('blocks writes outside the enrollment period', async () => {
    const c = await connect('e');
    const r = await tool(c.access_token, 'create_draft', { title: 't', body: 'b' });
    expect(r.content[0].text).toContain('在籍期間');
  });
  it('stops at once when the student revokes it, or when the account state changes', async () => {
    const c = await connect('b');
    const list = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.b) }))!.body,
    );
    // Fixture times are identical, so revoke every listed connection of this student.
    for (const connection of list.connections) {
      const revoked = await http('/api/private/agent-connections/' + connection.id, {
        method: 'DELETE',
        headers: browser(users.b, true),
      });
      expect(revoked!.status).toBe(200);
    }
    const after = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.b) }))!.body,
    );
    expect(after.connections).toEqual([]);
    expect((await rpc(c.access_token, 'tools/list')).status).toBe(401);
    const d = await connect('c');
    const db = await mf.getD1Database('DB');
    await db.prepare("UPDATE private_accounts SET status='suspended' WHERE id='account-c'").run();
    await db.prepare("UPDATE private_accounts SET status='active' WHERE id='account-c'").run();
    expect((await rpc(d.access_token, 'tools/list')).status).toBe(401);
  });
  it('reads public articles as public DTOs with the source URL', async () => {
    const draft = await call<{ id: string; version: number }>({
      action: 'create',
      url: ORIGIN + '/private/drafts',
      method: 'POST',
      headers: browser(users.b, true),
      input: { title: '公開した記事', body: '## 本文\n公開の中身' },
    });
    const published = await call<{ contentId: string }>({
      action: 'publish',
      url: ORIGIN + '/private/publication',
      method: 'POST',
      headers: browser(users.b, true),
      draft: draft.id,
      input: {
        expectedVersion: draft.version,
        confirmPublic: true,
        summary: '概要',
        tags: ['学び'],
        minutes: 3,
      },
    });
    const c = await connect('a');
    const recent = await tool(c.access_token, 'list_recent_articles');
    expect(recent.structuredContent!.articles[0]).toMatchObject({
      title: '公開した記事',
      author: '公開名B',
    });
    const text = (
      await tool(c.access_token, 'get_article', { id: ORIGIN + '/articles/' + published.contentId })
    ).content[0].text;
    expect(text).toContain(
      `出典: Kobe Student Hub（学生が書いた記事） ${ORIGIN}/articles/${published.contentId}`,
    );
    expect(text).not.toContain('@st.kobedenshi.ac.jp');
    expect(text).not.toContain('account-b');
  });
});

describe('the publish boundary: agents publish only through publish_draft, and edit what is already public', () => {
  const publishAs = async (who: string, title: string, body: string) => {
    const draft = await call<{ id: string; version: number }>({
      action: 'create',
      url: ORIGIN + '/private/drafts',
      method: 'POST',
      headers: browser(users[who], true),
      input: { title, body },
    });
    const published = await call<{ contentId: string }>({
      action: 'publish',
      url: ORIGIN + '/private/publication',
      method: 'POST',
      headers: browser(users[who], true),
      draft: draft.id,
      input: {
        expectedVersion: draft.version,
        confirmPublic: true,
        summary: '公開時の概要',
        tags: ['学び'],
        minutes: 3,
      },
    });
    return { draftId: draft.id, version: draft.version, contentId: published.contentId };
  };
  const publicArticle = async (contentId: string) => {
    const db = await mf.getD1Database('DB');
    return db
      .prepare(
        'SELECT c.title,c.body,c.summary,c.status,(SELECT MAX(revision) FROM article_publication_revisions WHERE content_id=c.id) AS revision FROM content c WHERE c.id=?',
      )
      .bind(contentId)
      .first<{ title: string; body: string; summary: string; status: string; revision: number }>();
  };
  const publicationCount = async () =>
    (await (
      await mf.getD1Database('DB')
    )
      .prepare('SELECT count(*) AS n FROM article_publications')
      .first<{ n: number }>())!.n;

  it('never publishes a draft for the first time through update_published_article', async () => {
    const c = await connect('a');
    const made = await tool(c.access_token, 'create_draft', { title: '未公開', body: '本文' });
    const draft = made.structuredContent!.draft;
    const before = await publicationCount();
    const r = await tool(c.access_token, 'update_published_article', {
      id: draft.id,
      title: '公開しようとする',
      body: '本文',
      expected_version: draft.version,
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('publish_draft');
    expect(await publicationCount()).toBe(before);
    // The draft itself is untouched by the refused call.
    const read = await tool(c.access_token, 'get_my_draft', { id: draft.id });
    expect(read.structuredContent!.draft).toMatchObject({
      title: '未公開',
      version: draft.version,
      publishedArticleId: null,
    });
    // No tool offers deletion (it cannot be undone); publishing is only publish_draft.
    const tools = (await rpc(c.access_token, 'tools/list')).json.result.tools as {
      name: string;
    }[];
    expect(tools.some((t) => /delete|remove|unpublish|stop/.test(t.name))).toBe(false);
    expect(tools.filter((t) => /publish/.test(t.name)).map((t) => t.name)).toEqual([
      'update_published_article',
      'publish_draft',
    ]);
  });

  it("edits the student's own published article in place and keeps it public", async () => {
    const p = await publishAs('b', '公開した記事（編集前）', '## 本文\n編集前');
    const c = await connect('b');
    const listed = await tool(c.access_token, 'list_my_drafts');
    expect(
      listed.structuredContent!.drafts.find((d: { id: string }) => d.id === p.draftId),
    ).toMatchObject({ publishedArticleId: p.contentId });
    expect(listed.content[0].text).toContain('公開中 ' + ORIGIN + '/articles/' + p.contentId);
    const before = await publicationCount();
    const r = await tool(c.access_token, 'update_published_article', {
      id: p.draftId,
      title: '公開した記事（直した）',
      body: '## 本文\n直した',
      expected_version: p.version,
    });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent!.articleUrl).toBe(ORIGIN + '/articles/' + p.contentId);
    expect(await publicationCount()).toBe(before);
    expect(await publicArticle(p.contentId)).toMatchObject({
      title: '公開した記事（直した）',
      body: '## 本文\n直した',
      summary: '公開時の概要',
      status: 'published',
      revision: 2,
    });
    // Replaying the same version is a conflict, not a second revision.
    const stale = await tool(c.access_token, 'update_published_article', {
      id: p.draftId,
      title: 'x',
      body: 'y',
      expected_version: p.version,
    });
    expect(stale.content[0].text).toContain('先に更新');
    expect((await publicArticle(p.contentId))!.revision).toBe(2);
    // Another student's connection cannot touch it.
    const other = await connect('a');
    const foreign = await tool(other.access_token, 'update_published_article', {
      id: p.draftId,
      title: 'x',
      body: 'y',
      expected_version: p.version + 1,
    });
    expect(foreign.isError).toBe(true);
    expect((await publicArticle(p.contentId))!.title).toBe('公開した記事（直した）');
  });

  it('refuses when private unpublished edits, a stop, or secret-looking text would go public', async () => {
    const p = await publishAs('b', '公開した記事（境界）', '本文');
    const c = await connect('b');
    // Secret-looking text is never pushed to the public page.
    const secret = 'ghp_' + 'B'.repeat(36);
    const leaked = await tool(c.access_token, 'update_published_article', {
      id: p.draftId,
      title: '直す',
      body: 'トークン ' + secret,
      expected_version: p.version,
    });
    expect(leaked.isError).toBe(true);
    expect(leaked.content[0].text).toContain('反映していません');
    expect(JSON.stringify(leaked)).not.toContain(secret);
    expect((await publicArticle(p.contentId))!.body).toBe('本文');
    // The student's private work-in-progress (or a private agent edit) is not published by an agent.
    const privateEdit = await tool(c.access_token, 'update_draft', {
      id: p.draftId,
      title: '下書きだけ直した',
      body: '未公開の変更',
      expected_version: p.version,
    });
    const v = privateEdit.structuredContent!.draft.version;
    const pending = await tool(c.access_token, 'update_published_article', {
      id: p.draftId,
      title: '公開へ',
      body: '未公開の変更',
      expected_version: v,
    });
    expect(pending.content[0].text).toContain('まだ公開していない変更');
    expect(await publicArticle(p.contentId)).toMatchObject({ body: '本文', revision: 1 });
    // A stopped article stays stopped.
    const q = await publishAs('b', '停止した記事', '本文');
    const db = await mf.getD1Database('DB');
    await db
      .prepare(
        'INSERT INTO article_publication_stops(content_id,owner_account_id,source_version,stopped_at_ms) VALUES(?,?,?,?)',
      )
      .bind(q.contentId, 'account-b', q.version, NOW)
      .run();
    const stopped = await tool(c.access_token, 'update_published_article', {
      id: q.draftId,
      title: '再公開しようとする',
      body: '本文2',
      expected_version: q.version,
    });
    expect(stopped.isError).toBe(true);
    expect((await publicArticle(q.contentId))!.revision).toBe(1);
  });

  it('refuses while a report is open, and leaves the draft untouched', async () => {
    const p = await publishAs('b', '通報された記事', '本文');
    const c = await connect('b');
    const db = await mf.getD1Database('DB');
    await db
      .prepare(
        'INSERT INTO article_reports(id,content_id,reporter_account_id,reason,created_at_ms) VALUES(?,?,?,?,?)',
      )
      .bind(crypto.randomUUID(), p.contentId, 'account-a', 'spam', NOW)
      .run();
    const r = await tool(c.access_token, 'update_published_article', {
      id: p.draftId,
      title: '通報中に直す',
      body: '本文2',
      expected_version: p.version,
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('通報の確認中');
    expect(await publicArticle(p.contentId)).toMatchObject({ body: '本文', revision: 1 });
    const read = await tool(c.access_token, 'get_my_draft', { id: p.draftId });
    expect(read.structuredContent!.draft).toMatchObject({ body: '本文', version: p.version });
  });

  it('rolls the draft back too when the public revision is refused mid-batch', async () => {
    // A whitespace-only body passes the tool's checks and the state read, but the revision guard
    // trigger refuses it. The draft UPDATE in the same batch must not survive on its own.
    const p = await publishAs('b', '途中で失敗する記事', '本文');
    const c = await connect('b');
    const r = await tool(c.access_token, 'update_published_article', {
      id: p.draftId,
      title: '途中で失敗',
      body: ' \n ',
      expected_version: p.version,
    });
    expect(r.isError).toBe(true);
    expect(await publicArticle(p.contentId)).toMatchObject({ body: '本文', revision: 1 });
    const read = await tool(c.access_token, 'get_my_draft', { id: p.draftId });
    expect(read.structuredContent!.draft).toMatchObject({
      title: '途中で失敗する記事',
      body: '本文',
      version: p.version,
    });
  });
});

describe('publish_draft (owner decision 2026-12-09): the agent publishes the saved draft, marked as AI', () => {
  const db = () => mf.getD1Database('DB');
  const publishArgs = (id: string, version: number, extra: Record<string, unknown> = {}) => ({
    id,
    expected_version: version,
    summary: 'AI が公開した記事の概要',
    tags: ['学び', 'AI'],
    ...extra,
  });
  const draftOf = async (token: string, title: string, body: string) =>
    (await tool(token, 'create_draft', { title, body })).structuredContent!.draft as {
      id: string;
      version: number;
    };

  it('publishes the stored version as the student, with the 「AI が生成」 mark and a record', async () => {
    const c = await connect('n');
    const d = await draftOf(c.access_token, 'AI が公開する記事', '## はじめに\n保存した本文');
    const r = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
    expect(r.isError).toBeUndefined();
    const articleId = r.structuredContent!.articleId as string;
    expect(r.structuredContent!.articleUrl).toBe(ORIGIN + '/articles/' + articleId);
    expect(r.content[0].text).toContain('AI が生成');
    const article = await call<{ entry: Record<string, unknown>; author: { id: string } }>({
      action: 'readPublished',
      draft: articleId,
    });
    expect(article.entry).toMatchObject({
      title: 'AI が公開する記事',
      body: '## はじめに\n保存した本文',
      summary: 'AI が公開した記事の概要',
      tags: ['AI', '学び'],
    });
    expect(article.author.id).toBe('pub-n');
    expect(await call({ action: 'aiPublic', input: [articleId] })).toEqual({
      [articleId]: 'generated',
    });
    const record = await (
      await db()
    )
      .prepare('SELECT account_id,via,grant_id FROM ai_article_publications WHERE content_id=?')
      .bind(articleId)
      .first();
    expect(record).toMatchObject({ account_id: 'account-n', via: 'mcp' });
    // The draft now shows as published, and a second call is refused instead of a second article.
    const listed = await tool(c.access_token, 'list_my_drafts');
    expect(
      listed.structuredContent!.drafts.find((x: { id: string }) => x.id === d.id),
    ).toMatchObject({ publishedArticleId: articleId });
    const again = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain('もう公開されています');
  });

  it('marks a draft the student wrote by hand as 「AI が生成」 too, when the agent publishes it', async () => {
    const draft = await call<{ id: string; version: number }>({
      action: 'create',
      url: ORIGIN + '/private/drafts',
      method: 'POST',
      headers: browser(users.n, true),
      input: { title: '本人が書いた下書き', body: '本人の本文' },
    });
    const c = await connect('n');
    const r = await tool(c.access_token, 'publish_draft', publishArgs(draft.id, draft.version));
    expect(r.isError).toBeUndefined();
    expect(
      await call({ action: 'aiPublic', input: [r.structuredContent!.articleId] }),
    ).toMatchObject({ [r.structuredContent!.articleId]: 'generated' });
  });

  it('gives no publishing to a connection allowed from the older consent screen', async () => {
    const c = await connect('o', false);
    const d = await draftOf(c.access_token, '古い画面で許可', '本文');
    const r = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
    expect(r.content[0].text).toContain('公開を許可していません');
  });

  it('refuses secret-looking text in the summary and tags too', async () => {
    const c = await connect('o');
    const d = await draftOf(c.access_token, '概要に秘密', '本文');
    const secret = 'ghp_' + 'E'.repeat(36);
    const r = await tool(
      c.access_token,
      'publish_draft',
      publishArgs(d.id, d.version, { summary: '鍵 ' + secret }),
    );
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('refuses a connection allowed before the consent screen said it can publish', async () => {
    const c = await connect('n');
    const d = await draftOf(c.access_token, '古い接続', '本文');
    // As migration 0063 leaves a grant made before it: can_publish=0.
    await (
      await db()
    )
      .prepare(
        'UPDATE agent_grants SET can_publish=0 WHERE id=(SELECT grant_id FROM agent_tokens WHERE token_hash=?)',
      )
      .bind(
        createHash('sha256')
          .update('agent-v1:' + c.access_token)
          .digest('hex'),
      )
      .run();
    const r = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('公開を許可していません');
    expect(
      (await (
        await db()
      )
        .prepare('SELECT count(*) n FROM article_publications WHERE draft_id=?')
        .bind(d.id)
        .first<{ n: number }>())!.n,
    ).toBe(0);
    // The list shows which connection cannot publish.
    const listed = await http('/api/private/agent-connections', { headers: browser(users.n) });
    const flags = JSON.parse(listed!.body).connections.map(
      (x: { canPublish: boolean }) => x.canPublish,
    );
    expect(flags).toContain(false);
    expect(flags).toContain(true);
  });

  it('refuses secret-looking text, AI memos and photo markers without echoing the value', async () => {
    const c = await connect('o');
    const secret = 'ghp_' + 'C'.repeat(36);
    for (const body of [
      'トークン ' + secret,
      '（AIメモ：定時実行で選んだ話題）\n\n本文',
      '本文\n\n（写真：完成した画面）',
    ]) {
      const d = await draftOf(c.access_token, '検査で止まる記事', body);
      const r = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('公開していません');
      expect(JSON.stringify(r)).not.toContain(secret);
      expect(
        (await (
          await db()
        )
          .prepare('SELECT count(*) n FROM article_publications WHERE draft_id=?')
          .bind(d.id)
          .first<{ n: number }>())!.n,
      ).toBe(0);
    }
  });

  it("refuses a stale version, another student's draft, no profile and outside enrollment", async () => {
    const c = await connect('o');
    const d = await draftOf(c.access_token, '版が古い', '本文');
    const moved = await tool(c.access_token, 'update_draft', {
      id: d.id,
      title: '版が古い',
      body: '本文2',
      expected_version: d.version,
    });
    expect(moved.isError).toBeUndefined();
    const stale = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
    expect(stale.content[0].text).toContain('先に更新');
    const other = await connect('n');
    const foreign = await tool(
      other.access_token,
      'publish_draft',
      publishArgs(d.id, d.version + 1),
    );
    expect(foreign.content[0].text).toContain('見つかりません');
    // "q" has no public profile yet.
    const a = await connect('q');
    const ad = await draftOf(a.access_token, 'プロフィールなし', '本文');
    const noProfile = await tool(a.access_token, 'publish_draft', publishArgs(ad.id, ad.version));
    expect(noProfile.content[0].text).toContain('プロフィール');
    // Typed input only.
    const bad = await rpc(c.access_token, 'tools/call', {
      name: 'publish_draft',
      arguments: { id: d.id, expected_version: d.version + 1, summary: '', tags: [] },
    });
    expect(bad.status).toBe(400);
    const extra = await rpc(c.access_token, 'tools/call', {
      name: 'publish_draft',
      arguments: { ...publishArgs(d.id, d.version + 1), body: '差し替え' },
    });
    expect(extra.status).toBe(400);
  });

  it('publishes at most 3 articles a day per account', async () => {
    const c = await connect('p');
    const published: string[] = [];
    for (let n = 0; n < 4; n++) {
      const d = await draftOf(c.access_token, '上限の記事' + n, '本文' + n);
      const r = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
      if (n < 3) {
        expect(r.isError).toBeUndefined();
        published.push(r.structuredContent!.articleId);
      } else {
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain('1日3本');
      }
    }
    expect(published).toHaveLength(3);
  });

  it('keeps reports and stops working on an AI-published article', async () => {
    const c = await connect('n');
    const d = await draftOf(c.access_token, '通報される AI の記事', '本文');
    const r = await tool(c.access_token, 'publish_draft', publishArgs(d.id, d.version));
    const articleId = r.structuredContent!.articleId as string;
    await (
      await db()
    )
      .prepare(
        'INSERT INTO article_reports(id,content_id,reporter_account_id,reason,created_at_ms) VALUES(?,?,?,?,?)',
      )
      .bind(crypto.randomUUID(), articleId, 'account-a', 'spam', NOW)
      .run();
    const fix = await tool(c.access_token, 'update_published_article', {
      id: d.id,
      title: '通報中に直す',
      body: '本文2',
      expected_version: d.version,
    });
    expect(fix.content[0].text).toContain('通報の確認中');
    await (
      await db()
    )
      .prepare(
        'INSERT INTO article_publication_stops(content_id,owner_account_id,source_version,stopped_at_ms) VALUES(?,?,?,?)',
      )
      .bind(articleId, 'account-n', d.version, NOW)
      .run();
    expect(await call({ action: 'readPublished', draft: articleId })).toBeNull();
  });
});

describe('project journal drafts (#276): own projects only, linked when the student publishes', () => {
  const db = () => mf.getD1Database('DB');
  const makeProject = async (who: string, title: string, now = NOW) =>
    (
      await call<{ projectId: string }>({
        action: 'project',
        url: ORIGIN + '/private/project-drafts',
        method: 'POST',
        headers: browser(users[who], true),
        input: { title, description: '架空の作品説明', githubUrl: '', demoUrl: '' },
        now,
      })
    ).projectId;
  const publishDraft = (who: string, draftId: string, version: number, now = NOW) =>
    call<{ contentId: string } | null>({
      action: 'publish',
      url: ORIGIN + '/private/publication',
      method: 'POST',
      headers: browser(users[who], true),
      draft: draftId,
      input: {
        expectedVersion: version,
        confirmPublic: true,
        summary: '今日やったこと',
        tags: ['日誌'],
        minutes: 2,
      },
      now,
    });
  const journalOf = async (projectId: string) =>
    (await call<{ journal: { id: string; title: string }[] } | null>({
      action: 'journal',
      draft: projectId,
    }))!.journal;
  const counts = async () => {
    const d = await db();
    return d
      .prepare(
        "SELECT (SELECT count(*) FROM private_article_drafts WHERE owner_account_id='account-i') AS drafts,(SELECT count(*) FROM agent_draft_origins WHERE account_id='account-i') AS origins,(SELECT count(*) FROM agent_draft_hints WHERE account_id='account-i') AS hints,(SELECT count(*) FROM agent_draft_projects) AS intents",
      )
      .first<{ drafts: number; origins: number; hints: number; intents: number }>();
  };
  let mine: string, other: string, hidden: string;
  beforeAll(async () => {
    mine = await makeProject('i', '自分の作品');
    hidden = await makeProject('i', '止めた自分の作品');
    other = await makeProject('j', '他人の作品');
    await (
      await db()
    )
      .prepare("UPDATE project_publications SET status='hidden' WHERE id=?")
      .bind(hidden)
      .run();
  });

  it("lists only the student's own live published projects, and nothing private", async () => {
    const c = await connect('i');
    const r = await tool(c.access_token, 'list_my_projects');
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent!.projects).toEqual([
      {
        id: mine,
        title: '自分の作品',
        publishedOn: '2027-01-15',
        url: ORIGIN + '/projects/' + mine,
      },
    ]);
    const text = JSON.stringify(r);
    for (const leaked of [
      other,
      hidden,
      '他人の作品',
      '@st.kobedenshi.ac.jp',
      'account-',
      'subject-',
    ])
      expect(text).not.toContain(leaked);
    const j = await tool((await connect('j')).access_token, 'list_my_projects');
    expect(j.structuredContent!.projects.map((p: { id: string }) => p.id)).toEqual([other]);
    const none = await tool((await connect('a')).access_token, 'list_my_projects');
    expect(none.structuredContent!.projects).toEqual([]);
    expect(none.content[0].text).toContain('公開中の作品はまだありません');
  });

  it('reads public projects and student pages as public DTOs only, read-only (#294)', async () => {
    const c = await connect('a');
    const tools = (await rpc(c.access_token, 'tools/list')).json.result.tools as {
      name: string;
      annotations: { readOnlyHint: boolean };
    }[];
    for (const name of ['list_recent_projects', 'get_project', 'get_student', 'search_public'])
      expect(tools.find((t) => t.name === name)?.annotations.readOnlyHint, name).toBe(true);

    const recent = await tool(c.access_token, 'list_recent_projects');
    expect(recent.isError).toBeUndefined();
    const items = recent.structuredContent!.projects as Record<string, unknown>[];
    const ids = items.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining([mine, other]));
    expect(ids).not.toContain(hidden);
    for (const item of items)
      expect(Object.keys(item).sort()).toEqual(
        [
          'author',
          'authorId',
          'descriptionPreview',
          'id',
          'publishedOn',
          'stage',
          'title',
          'url',
        ].sort(),
      );
    expect(items.find((p) => p.id === other)).toMatchObject({
      title: '他人の作品',
      author: '公開名J',
      authorId: 'pub-j',
      url: ORIGIN + '/projects/' + other,
    });

    const page = await tool(c.access_token, 'get_project', {
      id: ORIGIN + '/projects/' + other + '?x=1',
    });
    expect(page.isError).toBeUndefined();
    expect(Object.keys(page.structuredContent!).sort()).toEqual([
      'articles',
      'author',
      'journal',
      'project',
    ]);
    expect(Object.keys(page.structuredContent!.project).sort()).toEqual(
      [
        'demoUrl',
        'description',
        'githubUrl',
        'id',
        'publishedOn',
        'stage',
        'technologies',
        'title',
        'url',
      ].sort(),
    );
    expect(page.structuredContent!.author).toEqual({
      id: 'pub-j',
      name: '公開名J',
      url: ORIGIN + '/students/pub-j',
    });
    expect(page.content[0].text).toContain(
      `出典: Kobe Student Hub（学生の作品） ${ORIGIN}/projects/${other}`,
    );
    expect(
      (await tool(c.access_token, 'get_project', { id: other })).structuredContent!.project.id,
    ).toBe(other);
    for (const id of [hidden, '00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const r = await tool(c.access_token, 'get_project', { id });
      expect(r.isError, id).toBe(true);
      expect(r.structuredContent).toBeUndefined();
    }

    const student = await tool(c.access_token, 'get_student', {
      id: ORIGIN + '/students/pub-i?from=%2Fworks',
    });
    expect(student.isError).toBeUndefined();
    expect(Object.keys(student.structuredContent!).sort()).toEqual([
      'articles',
      'projects',
      'student',
    ]);
    expect(student.structuredContent!.student).toEqual({
      id: 'pub-i',
      name: '公開名I',
      department: '分野',
      year: '学年',
      bio: '自己紹介',
      url: ORIGIN + '/students/pub-i',
    });
    const own = student.structuredContent!.projects as Record<string, unknown>[];
    expect(own.map((p) => p.id)).toContain(mine);
    expect(own.map((p) => p.id)).not.toContain(hidden);
    for (const item of own)
      expect(Object.keys(item).sort()).toEqual([
        'descriptionPreview',
        'id',
        'publishedOn',
        'stage',
        'title',
        'url',
      ]);
    for (const item of student.structuredContent!.articles as Record<string, unknown>[])
      expect(Object.keys(item).sort()).toEqual([
        'id',
        'summary',
        'tags',
        'title',
        'updatedAt',
        'url',
      ]);
    // Sample authors, private account ids and unknown ids are not public student pages.
    for (const id of ['sample-a', 'account-i', 'pub-nobody', '../pub-i']) {
      const r = await tool(c.access_token, 'get_student', { id });
      expect(r.isError, id).toBe(true);
      expect(r.structuredContent).toBeUndefined();
    }

    const leaks = JSON.stringify([recent, page, student]);
    for (const leaked of ['@st.kobedenshi.ac.jp', 'account-', 'subject-', '止めた自分の作品'])
      expect(leaks).not.toContain(leaked);

    // search_public: public cards only; the stopped project never appears (semantic search
    // is unbound here, so this is the keyword half of the hybrid search).
    const found = await tool(c.access_token, 'search_public', { query: 'の作品' });
    expect(found.isError).toBeUndefined();
    const foundIds = (found.structuredContent!.projects as { id: string }[]).map((p) => p.id);
    expect(foundIds).toEqual(expect.arrayContaining([mine, other]));
    expect(foundIds).not.toContain(hidden);
    expect(JSON.stringify(found)).not.toContain('止めた自分の作品');

    // Only the declared input: one bounded id, no extra keys; list takes no arguments.
    for (const [name, args] of [
      ['get_project', { id: other, include: 'drafts' }],
      ['get_student', { id: 'x'.repeat(2049) }],
      ['get_student', { id: 7 }],
      ['list_recent_projects', { limit: 100 }],
      ['search_public', {}],
      ['search_public', { query: '' }],
      ['search_public', { query: 'x'.repeat(101) }],
      ['search_public', { query: '作品', type: 'project' }],
    ] as const) {
      const bad = await rpc(c.access_token, 'tools/call', { name, arguments: args });
      expect([bad.status, bad.json.error?.code], name).toEqual([400, -32602]);
    }
  });

  it("refuses another student's, a stopped or a missing project and saves nothing", async () => {
    const c = await connect('i');
    const before = await counts();
    for (const project_id of [other, hidden, '00000000-0000-4000-8000-000000000000']) {
      const r = await tool(c.access_token, 'create_draft', {
        title: '日誌',
        body: '## 今日',
        summary: '概要',
        tags: ['日誌'],
        project_id,
      });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('その作品は見つかりません');
    }
    const bad = await rpc(c.access_token, 'tools/call', {
      name: 'create_draft',
      arguments: { title: '日誌', body: '本文', project_id: 'not-a-uuid' },
    });
    expect(bad.json.result?.structuredContent).toBeUndefined();
    expect(await counts()).toEqual(before);
    // The trigger re-checks the boundary even if a Worker query were wrong.
    const d = await db();
    const draft = await d
      .prepare("SELECT id FROM private_article_drafts WHERE owner_account_id='account-i' LIMIT 1")
      .first<{ id: string } | null>();
    const ownDraft =
      draft?.id ??
      (await tool(c.access_token, 'create_draft', { title: '置き場', body: '本文' }))
        .structuredContent!.draft.id;
    for (const project of [other, hidden])
      await expect(
        d
          .prepare(
            "INSERT INTO agent_draft_projects(draft_id,project_id,owner_account_id,created_at_ms) VALUES(?,?,'account-i',?)",
          )
          .bind(ownDraft, project, NOW)
          .run(),
      ).rejects.toThrow(/agent draft project unavailable/);
  });

  it('joins the project journal only when the student publishes, in publication order, once', async () => {
    const c = await connect('i');
    const first = await tool(c.access_token, 'create_draft', {
      title: '1日目の制作日誌',
      body: '## やったこと\n画面を作った',
      project_id: mine,
    });
    expect(first.isError).toBeUndefined();
    const second = await tool(c.access_token, 'create_draft', {
      title: '2日目の制作日誌',
      body: '## やったこと\nAPI をつないだ',
      project_id: mine,
    });
    const [d1, d2] = [first.structuredContent!.draft, second.structuredContent!.draft];
    const d = await db();
    expect(
      (
        await d
          .prepare('SELECT draft_id,project_id FROM agent_draft_projects WHERE draft_id IN (?,?)')
          .bind(d1.id, d2.id)
          .all()
      ).results,
    ).toHaveLength(2);
    await expect(
      d
        .prepare('UPDATE agent_draft_projects SET project_id=? WHERE draft_id=?')
        .bind(other, d1.id)
        .run(),
    ).rejects.toThrow(/immutable agent draft project/);
    // A draft is never on the public project page.
    expect(await journalOf(mine)).toEqual([]);

    // The student publishes the second one first; the page orders by publication date.
    const p2 = await publishDraft('i', d2.id, d2.version, NOW + 1000);
    const p1 = await publishDraft('i', d1.id, d1.version, NOW + 2000);
    expect(p1 && p2).toBeTruthy();
    expect((await journalOf(mine)).map((e) => [e.id, e.title])).toEqual([
      [p2!.contentId, '2日目の制作日誌'],
      [p1!.contentId, '1日目の制作日誌'],
    ]);
    const intents = await d
      .prepare('SELECT count(*) AS n FROM agent_draft_projects WHERE draft_id IN (?,?)')
      .bind(d1.id, d2.id)
      .first<{ n: number }>();
    expect(intents!.n).toBe(0);

    // A link the student removes is not restored by a retried publication.
    await d
      .prepare('DELETE FROM project_journal_links WHERE project_id=? AND article_id=?')
      .bind(mine, p1!.contentId)
      .run();
    expect(await publishDraft('i', d1.id, d1.version, NOW + 3000)).toEqual(p1);
    expect((await journalOf(mine)).map((e) => e.id)).toEqual([p2!.contentId]);
  });

  const publishAppArticle = async (title: string, now = NOW) => {
    const draft = await call<{ id: string; version: number }>({
      action: 'create',
      url: ORIGIN + '/private/drafts',
      method: 'POST',
      headers: browser(users.i, true),
      input: { title, body: '本文' },
      now,
    });
    return publishDraft('i', draft.id, draft.version, now);
  };

  it('publishes past a full journal (20 links) without linking, and consumes the intent', async () => {
    const full = await makeProject('i', '日誌が満杯の作品');
    const d = await db();
    for (let k = 0; k < 20; k++) {
      const published = await publishAppArticle('満杯にする記事' + k);
      await d
        .prepare(
          "INSERT INTO project_journal_links(project_id,article_id,owner_account_id,linked_at_ms) VALUES(?,?,'account-i',?)",
        )
        .bind(full, published!.contentId, NOW)
        .run();
    }
    const c = await connect('i');
    const made = await tool(c.access_token, 'create_draft', {
      title: '21本目の日誌',
      body: '本文',
      project_id: full,
    });
    const draft = made.structuredContent!.draft;
    const published = await publishDraft('i', draft.id, draft.version);
    expect(published?.contentId).toBeTruthy();
    const state = await d
      .prepare(
        'SELECT (SELECT count(*) FROM project_journal_links WHERE project_id=?) AS links,(SELECT count(*) FROM project_journal_links WHERE article_id=?) AS mine,(SELECT count(*) FROM agent_draft_projects WHERE draft_id=?) AS intents',
      )
      .bind(full, published!.contentId, draft.id)
      .first<{ links: number; mine: number; intents: number }>();
    expect(state).toEqual({ links: 20, mine: 0, intents: 0 });
  });

  it('publishes as before on a database without migration 0048', async () => {
    const d = await db();
    await d.prepare('ALTER TABLE agent_draft_projects RENAME TO agent_draft_projects_hidden').run();
    try {
      const published = await publishAppArticle('0048 の無い DB で公開する記事');
      expect(published?.contentId).toBeTruthy();
      const c = await connect('i');
      const listed = await tool(c.access_token, 'list_my_projects');
      expect(listed.structuredContent!.projects.length).toBeGreaterThan(0);
    } finally {
      await d
        .prepare('ALTER TABLE agent_draft_projects_hidden RENAME TO agent_draft_projects')
        .run();
    }
  });

  it('still publishes the article when the project was stopped before publication', async () => {
    const c = await connect('i');
    const later = await makeProject('i', 'あとで止める作品');
    const made = await tool(c.access_token, 'create_draft', {
      title: '止める前に書いた日誌',
      body: '本文',
      project_id: later,
    });
    const draft = made.structuredContent!.draft;
    const d = await db();
    await d.prepare("UPDATE project_publications SET status='hidden' WHERE id=?").bind(later).run();
    const published = await publishDraft('i', draft.id, draft.version);
    expect(published?.contentId).toBeTruthy();
    expect(
      (await d
        .prepare('SELECT count(*) AS n FROM project_journal_links WHERE project_id=?')
        .bind(later)
        .first<{ n: number }>())!.n,
    ).toBe(0);
    expect(
      (await d
        .prepare('SELECT count(*) AS n FROM agent_draft_projects WHERE draft_id=?')
        .bind(draft.id)
        .first<{ n: number }>())!.n,
    ).toBe(0);
  });
  it('shows the attached project to its owner only, and the owner can remove it before publishing (#285)', async () => {
    const c = await connect('i');
    const mine = await makeProject('i', '紐づけを見せる作品');
    const made = await tool(c.access_token, 'create_draft', {
      title: '紐づけを確かめる日誌',
      body: '本文',
      project_id: mine,
    });
    const draft = made.structuredContent!.draft;
    const list = async (who: string) =>
      JSON.parse(
        (await http('/api/private/agent-connections', { headers: browser(users[who]) }))!.body,
      ) as { draftProjects: { draftId: string; projectId: string; projectTitle: string }[] };
    const own = (await list('i')).draftProjects.find((p) => p.draftId === draft.id);
    expect(own).toEqual({ draftId: draft.id, projectId: mine, projectTitle: '紐づけを見せる作品' });
    // Another student never sees it, and the public project page has no trace before publication.
    expect((await list('j')).draftProjects.some((p) => p.draftId === draft.id)).toBe(false);
    const page = JSON.stringify(await call({ action: 'journal', draft: mine }));
    expect(page).not.toContain(draft.id);
    expect(page).not.toContain('紐づけを確かめる日誌');
    // Removing needs the CSRF proof and the owner's session; another student gets 404.
    const path = '/api/private/agent-connections/draft-projects/' + draft.id;
    expect((await http(path, { method: 'DELETE', headers: browser(users.i) }))!.status).toBe(401);
    expect((await http(path, { method: 'DELETE', headers: browser(users.j, true) }))!.status).toBe(
      404,
    );
    expect((await http(path, { method: 'GET', headers: browser(users.i) }))!.status).toBe(405);
    expect((await list('i')).draftProjects.some((p) => p.draftId === draft.id)).toBe(true);
    const removed = await http(path, { method: 'DELETE', headers: browser(users.i, true) });
    expect(removed!.status).toBe(200);
    expect(JSON.parse(removed!.body)).toEqual({ removed: true });
    expect((await http(path, { method: 'DELETE', headers: browser(users.i, true) }))!.status).toBe(
      404,
    );
    expect((await list('i')).draftProjects.some((p) => p.draftId === draft.id)).toBe(false);
    // Publishing afterwards does not add it to the project's journal.
    const published = await publishDraft('i', draft.id, draft.version);
    expect(published?.contentId).toBeTruthy();
    expect((await journalOf(mine)).map((e) => e.id)).not.toContain(published!.contentId);
  });

  it('lists no attached project once it is stopped or the draft is published', async () => {
    const c = await connect('i');
    const stopped = await makeProject('i', '止めて見えなくなる作品');
    const kept = await makeProject('i', '公開で消える紐づけの作品');
    const a = (
      await tool(c.access_token, 'create_draft', {
        title: '止める',
        body: '本文',
        project_id: stopped,
      })
    ).structuredContent!.draft;
    const b = (
      await tool(c.access_token, 'create_draft', {
        title: '公開する',
        body: '本文',
        project_id: kept,
      })
    ).structuredContent!.draft;
    const d = await db();
    await d
      .prepare("UPDATE project_publications SET status='hidden' WHERE id=?")
      .bind(stopped)
      .run();
    await publishDraft('i', b.id, b.version);
    const listed = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.i) }))!.body,
    ) as { draftProjects: { draftId: string }[] };
    const ids = listed.draftProjects.map((p) => p.draftId);
    expect(ids).not.toContain(a.id);
    expect(ids).not.toContain(b.id);
  });
});

describe('project drafts through MCP (#298): own unpublished drafts only, publishing stays in the app', () => {
  const db = () => mf.getD1Database('DB');
  const fields = {
    title: '架空の天気アプリ',
    description: '## つくったもの\n架空の説明',
    github_url: 'https://github.com/example/weather',
    demo_url: '',
    technologies: 'React, Cloudflare Workers',
  };
  const appRead = (who: string, id: string) =>
    call<Record<string, unknown> | null>({
      action: 'projectRead',
      url: ORIGIN + '/private/x',
      headers: browser(users[who]),
      draft: id,
    });
  const toolAt = async (
    token: string,
    name: string,
    args: Record<string, unknown>,
    now: number,
  ) => {
    const r = await http('/api/mcp', {
      method: 'POST',
      now,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    return r!.status;
  };

  it("creates, reads and updates the student's own private project draft, shown as the agent's", async () => {
    const c = await connect('l');
    const made = await tool(c.access_token, 'create_project_draft', fields);
    expect(made.isError).toBeUndefined();
    const { id, version } = made.structuredContent!.draft;
    expect(version).toBe(1);
    expect(made.structuredContent!.editUrl).toBe(ORIGIN + '/works/new');
    // The app reads exactly what MCP stored, as an ordinary private draft (no publication).
    expect(await appRead('l', id)).toMatchObject({
      id,
      title: fields.title,
      description: fields.description,
      githubUrl: fields.github_url,
      demoUrl: '',
      technologies: fields.technologies,
      version: 1,
    });
    const listed = await call<{ id: string; publicationId: string | null }[]>({
      action: 'projectList',
      url: ORIGIN + '/private/x',
      headers: browser(users.l),
    });
    expect(listed.find((d) => d.id === id)).toMatchObject({ publicationId: null });
    expect(
      (await (
        await db()
      )
        .prepare('SELECT count(*) n FROM project_publications WHERE draft_id=?')
        .bind(id)
        .first<{ n: number }>())!.n,
    ).toBe(0);
    const mine = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.l) }))!.body,
    );
    expect(mine.agentProjectDraftIds).toContain(id);
    expect(mine.agentDraftIds).not.toContain(id);

    const read = await tool(c.access_token, 'get_my_project_draft', { id });
    expect(read.structuredContent!.draft).toEqual({
      id,
      title: fields.title,
      description: fields.description,
      githubUrl: fields.github_url,
      demoUrl: '',
      technologies: fields.technologies,
      version: 1,
      updatedAt: NOW,
    });
    const updated = await tool(c.access_token, 'update_project_draft', {
      id,
      ...fields,
      title: '直した作品名',
      demo_url: 'https://example.com/demo',
      expected_version: 1,
    });
    expect(updated.structuredContent!.draft.version).toBe(2);
    expect(await appRead('l', id)).toMatchObject({
      title: '直した作品名',
      demoUrl: 'https://example.com/demo',
      version: 2,
    });
    const stale = await tool(c.access_token, 'update_project_draft', {
      id,
      ...fields,
      expected_version: 1,
    });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain('先に更新');

    // Another student's connection can neither read nor change it.
    const other = await connect('i');
    const theirs = await tool(other.access_token, 'get_my_project_draft', { id });
    expect([theirs.isError, theirs.content[0].text]).toEqual([
      true,
      expect.stringContaining('見つかりません'),
    ]);
    const write = await tool(other.access_token, 'update_project_draft', {
      id,
      ...fields,
      expected_version: 2,
    });
    expect(write.isError).toBe(true);
    expect(await appRead('l', id)).toMatchObject({ title: '直した作品名', version: 2 });
  });

  it('updates a draft the student saved in the app, but never a published project', async () => {
    const c = await connect('l');
    const own = await call<{ id: string; version: number }>({
      action: 'projectDraft',
      url: ORIGIN + '/private/x',
      method: 'POST',
      headers: browser(users.l, true),
      input: { title: 'アプリで保存', description: '説明', githubUrl: '', demoUrl: '' },
    });
    const edited = await tool(c.access_token, 'update_project_draft', {
      id: own.id,
      ...fields,
      expected_version: own.version,
    });
    expect(edited.structuredContent!.draft.version).toBe(2);
    // The app's own draft is not marked as the agent's.
    const mine = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.l) }))!.body,
    );
    expect(mine.agentProjectDraftIds).not.toContain(own.id);

    const made = await tool(c.access_token, 'create_project_draft', fields);
    const id = made.structuredContent!.draft.id;
    const published = await call<{ projectId: string } | null>({
      action: 'projectPublish',
      url: ORIGIN + '/private/x',
      method: 'POST',
      headers: browser(users.l, true),
      draft: id,
      input: { expectedVersion: 1, confirmPublic: true },
    });
    expect(published?.projectId).toMatch(/^[0-9a-f-]{36}$/);
    const read = await tool(c.access_token, 'get_my_project_draft', { id });
    expect([read.isError, read.content[0].text]).toEqual([
      true,
      expect.stringContaining('すでに公開'),
    ]);
    const write = await tool(c.access_token, 'update_project_draft', {
      id,
      ...fields,
      title: '公開後に変える',
      expected_version: 1,
    });
    expect([write.isError, write.content[0].text]).toEqual([
      true,
      expect.stringContaining('すでに公開'),
    ]);
    expect(await appRead('l', id)).toMatchObject({ title: fields.title, version: 1 });
    // A stopped (hidden) publication still counts as published here.
    await (
      await db()
    )
      .prepare("UPDATE project_publications SET status='hidden' WHERE id=?")
      .bind(published!.projectId)
      .run();
    expect(
      (
        await tool(c.access_token, 'update_project_draft', {
          id,
          ...fields,
          expected_version: 1,
        })
      ).content[0].text,
    ).toContain('すでに公開');
  });

  it('accepts only the typed, bounded project fields (HTTP 400 otherwise) and stores nothing', async () => {
    const c = await connect('l');
    const before = await (
      await db()
    )
      .prepare("SELECT count(*) n FROM project_drafts WHERE owner_account_id='account-l'")
      .first<{ n: number }>();
    const send = (name: string, args: Record<string, unknown>) =>
      rpc(c.access_token, 'tools/call', { name, arguments: args });
    for (const args of [
      { ...fields, stage: 'complete' },
      { ...fields, media_ids: ['x'] },
      { ...fields, confirm_public: true },
      { title: 'x' },
      { ...fields, title: '' },
      { ...fields, title: 'x'.repeat(201) },
      { ...fields, title: '二行\n作品名' },
      { ...fields, title: '⠀​' },
      { ...fields, title: 'a\u202ebc' },
      { ...fields, description: 'd'.repeat(4001) },
      { ...fields, description: { file: 'a.md' } },
      { ...fields, github_url: 'http://github.com/example' },
      { ...fields, github_url: 'javascript:alert(1)' },
      { ...fields, demo_url: 'https://user:pass@example.com/' },
      { ...fields, demo_url: 'https://example.com/' + 'a'.repeat(2048) },
      { ...fields, technologies: 'React\nVue' },
      { ...fields, technologies: 't'.repeat(101) },
      { ...fields, technologies: 3 },
    ]) {
      const r = await send('create_project_draft', args);
      expect([r.status, r.json.error.code], JSON.stringify(args).slice(0, 80)).toEqual([
        400, -32602,
      ]);
    }
    // Exactly at the limits it is stored (4000 characters of the description, 100 of technologies).
    const fits = await send('create_project_draft', {
      ...fields,
      description: 'あ'.repeat(4000),
      technologies: 't'.repeat(100),
    });
    expect(fits.json.result.isError).toBeUndefined();
    // Update replaces every field, so each one must be sent (nothing is silently cleared).
    const id = fits.json.result.structuredContent.draft.id;
    const { technologies: _t, ...withoutTechnologies } = fields;
    for (const args of [
      { id, ...withoutTechnologies, expected_version: 1 },
      { id, ...fields, expected_version: 0 },
      { id, ...fields, expected_version: 1.5 },
      { id: 'not-a-uuid', ...fields, expected_version: 1 },
      { id, ...fields, expected_version: 1, stage: 'complete' },
    ]) {
      const r = await send('update_project_draft', args);
      expect([r.status, r.json.error.code]).toEqual([400, -32602]);
    }
    const after = await (
      await db()
    )
      .prepare("SELECT count(*) n FROM project_drafts WHERE owner_account_id='account-l'")
      .first<{ n: number }>();
    expect(after!.n).toBe(before!.n + 1);
    expect(await appRead('l', id)).toMatchObject({ version: 1 });
  });

  it('warns about secret-looking text in the description without echoing it', async () => {
    const c = await connect('l');
    const secret = 'ghp_' + 'B'.repeat(36);
    const r = await tool(c.access_token, 'create_project_draft', {
      ...fields,
      description: `一行目\nトークン ${secret}`,
    });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain('本文 2 行目：アクセストークン');
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('limits agent-created project drafts to 10 per account per day', async () => {
    const first = await connect('m');
    const second = await connect('m');
    for (let n = 0; n < 10; n++)
      expect(
        (
          await tool(n % 2 ? first.access_token : second.access_token, 'create_project_draft', {
            ...fields,
            title: 't' + n,
          })
        ).isError,
      ).toBeUndefined();
    const over = await tool(second.access_token, 'create_project_draft', fields);
    expect(over.content[0].text).toContain('1日10件');
    // Article drafts keep their own limit.
    expect(
      (await tool(second.access_token, 'create_draft', { title: 't', body: 'b' })).isError,
    ).toBeUndefined();
    const n = await (
      await db()
    )
      .prepare("SELECT count(*) n FROM project_drafts WHERE owner_account_id='account-m'")
      .first<{ n: number }>();
    expect(n!.n).toBe(10);
  });

  it('refuses outside the enrollment period, and answers 401 once the connection is no longer live', async () => {
    const e = await connect('e');
    const r = await tool(e.access_token, 'create_project_draft', fields);
    expect(r.content[0].text).toContain('在籍期間');
    const c = await connect('l');
    const made = await tool(c.access_token, 'create_project_draft', fields);
    const id = made.structuredContent!.draft.id;
    // Expired access token.
    expect(await toolAt(c.access_token, 'create_project_draft', fields, NOW + 3_600_001)).toBe(401);
    expect(
      await toolAt(
        c.access_token,
        'update_project_draft',
        { id, ...fields, expected_version: 1 },
        NOW + 3_600_001,
      ),
    ).toBe(401);
    // session_epoch change (sign-out everywhere) ends every connection.
    const d = await connect('l');
    await (
      await db()
    )
      .prepare("UPDATE private_accounts SET session_epoch=session_epoch+1 WHERE id='account-l'")
      .run();
    for (const [name, args] of [
      ['create_project_draft', fields],
      ['get_my_project_draft', { id }],
      ['update_project_draft', { id, ...fields, expected_version: 1 }],
    ] as const)
      expect(await toolAt(d.access_token, name, args, NOW)).toBe(401);
    expect(
      (await (
        await db()
      )
        .prepare('SELECT version FROM project_drafts WHERE id=?')
        .bind(id)
        .first<{ version: number }>())!.version,
    ).toBe(1);
  });

  it('the origin table (0051) accepts only a mark for the owner’s own unpublished draft, once, never changed', async () => {
    const d = await db();
    const row = await d
      .prepare(
        "SELECT o.draft_id FROM agent_project_draft_origins o JOIN project_drafts p ON p.id=o.draft_id WHERE o.account_id='account-m' LIMIT 1",
      )
      .first<{ draft_id: string }>();
    const grant = '00000000-0000-4000-8000-000000000000';
    const appDraft = await d
      .prepare(
        "SELECT id FROM project_drafts WHERE owner_account_id='account-l' AND id NOT IN (SELECT draft_id FROM agent_project_draft_origins) AND id NOT IN (SELECT draft_id FROM project_publications WHERE draft_id IS NOT NULL) LIMIT 1",
      )
      .first<{ id: string }>();
    const publishedDraft = await d
      .prepare(
        // Published in the app (#276 fixtures), so it carries no mark: only the publication refuses it.
        "SELECT draft_id FROM project_publications WHERE owner_account_id='account-i' AND draft_id IS NOT NULL AND draft_id NOT IN (SELECT draft_id FROM agent_project_draft_origins) LIMIT 1",
      )
      .first<{ draft_id: string }>();
    const insert = (draft: string, account: string, or = '') =>
      d
        .prepare(
          `INSERT ${or} INTO agent_project_draft_origins(draft_id,account_id,grant_id,created_at_ms) VALUES(?,?,?,?)`,
        )
        .bind(draft, account, grant, 0)
        .run();
    await expect(insert(appDraft!.id, 'account-m')).rejects.toThrow(/unavailable/);
    await expect(insert(publishedDraft!.draft_id, 'account-i')).rejects.toThrow(/unavailable/);
    await expect(insert(row!.draft_id, 'account-m', 'OR REPLACE')).rejects.toThrow(/unavailable/);
    await expect(
      d
        .prepare('UPDATE agent_project_draft_origins SET created_at_ms=0 WHERE draft_id=?')
        .bind(row!.draft_id)
        .run(),
    ).rejects.toThrow(/immutable/);
    // The owner's own unpublished app draft can be marked (the Worker never does this).
    await insert(appDraft!.id, 'account-l');
  });
});

describe("the student's own taste ledger (C23, flag TASTE_LEDGER_RELEASE_ENABLED)", () => {
  const DAY = 24 * 60 * 60_000;
  const db = () => mf.getD1Database('DB');
  const rawTool = async (
    token: string,
    name: string,
    args: Record<string, unknown> = {},
    taste = true,
  ) => {
    const r = await call<Http>({
      action: 'http',
      url: ORIGIN + '/api/mcp',
      method: 'POST',
      taste,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    return { status: r!.status, json: r!.body ? JSON.parse(r!.body) : null };
  };
  const line = (text: string, extra: Record<string, unknown> = {}) => ({
    kind: 'writing',
    text,
    basis: 'reviews',
    count: 3,
    date: '2026-11-23',
    ...extra,
  });
  const versions = async (draftId: string) =>
    (await (
      await db()
    )
      .prepare('SELECT count(*) AS n FROM agent_draft_versions WHERE draft_id=?')
      .bind(draftId)
      .first<{ n: number }>())!.n;

  it('stays out of tools/list, the guide and storage while the flag is closed', async () => {
    const c = await connect('g');
    const list = await call<Http>({
      action: 'http',
      url: ORIGIN + '/api/mcp',
      method: 'POST',
      taste: false,
      headers: {
        Authorization: 'Bearer ' + c.access_token,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list' }),
    });
    const names = JSON.parse(list!.body).result.tools.map((t: { name: string }) => t.name);
    expect(names.filter((n: string) => n.includes('taste'))).toEqual([]);
    const replaced = await rawTool(
      c.access_token,
      'replace_my_taste',
      { lines: [line('閉じている')], expected_version: 0 },
      false,
    );
    expect(replaced.json.result.isError).toBe(true);
    expect(replaced.json.result.content[0].text).toContain('そのツールはありません');
    const made = await rawTool(c.access_token, 'create_draft', { title: 't', body: 'b' }, false);
    expect(await versions(made.json.result.structuredContent.draft.id)).toBe(0);
    const guide = await rawTool(c.access_token, 'get_writing_guide', {}, false);
    expect(guide.json.result.content[0].text).not.toContain('あなたの好み');
  });

  it('reads and replaces only the connected student’s ledger, with a version check', async () => {
    const f = await connect('f');
    const g = await connect('g');
    const empty = await tool(f.access_token, 'get_my_taste');
    expect(empty.structuredContent).toEqual({ version: 0, lines: [] });
    // Expecting a version that does not exist yet is a conflict, not a create.
    const early = await tool(f.access_token, 'replace_my_taste', {
      lines: [line('先に')],
      expected_version: 1,
    });
    expect(early.content[0].text).toContain('先に更新されています');
    const lines = [
      line('見出しごとに結論を先に書く'),
      line('写真は公開の直前に足すことが多い', { kind: 'app', basis: 'diffs', count: 4 }),
      line('固有名詞はそのまま残す', { basis: 'instruction', count: undefined }),
    ].map((l) => JSON.parse(JSON.stringify(l)));
    const first = await tool(f.access_token, 'replace_my_taste', { lines, expected_version: 0 });
    expect(first.isError).toBeUndefined();
    expect(first.structuredContent).toMatchObject({ version: 1, lines: 3, warnings: [] });
    const again = await tool(f.access_token, 'replace_my_taste', { lines, expected_version: 0 });
    expect(again.content[0].text).toContain('先に更新されています');
    const second = await tool(f.access_token, 'replace_my_taste', {
      lines: lines.slice(0, 2),
      expected_version: 1,
    });
    expect(second.structuredContent).toMatchObject({ version: 2, lines: 2 });
    const stale = await tool(f.access_token, 'replace_my_taste', { lines, expected_version: 1 });
    expect(stale.content[0].text).toContain('先に更新されています');
    const read = await tool(f.access_token, 'get_my_taste');
    expect(read.structuredContent).toEqual({ version: 2, lines: lines.slice(0, 2) });
    // The other student sees an empty ledger of their own and cannot touch f's.
    expect((await tool(g.access_token, 'get_my_taste')).structuredContent).toEqual({
      version: 0,
      lines: [],
    });
    const gWrite = await tool(g.access_token, 'replace_my_taste', {
      lines: [line('gの行')],
      expected_version: 2,
    });
    expect(gWrite.content[0].text).toContain('先に更新されています');
    expect((await tool(f.access_token, 'get_my_taste')).structuredContent!.version).toBe(2);
  });

  it('keeps 「運営に見せる」 only on lines whose text survives a replacement (#243)', async () => {
    const h = await connect('h');
    const d = await db();
    const lines = [
      line('見せたまま残る行'),
      line('書き換えられる行'),
      line('アプリの行', { kind: 'app' }),
    ];
    expect(
      (await tool(h.access_token, 'replace_my_taste', { lines, expected_version: 0 }))
        .structuredContent,
    ).toMatchObject({ version: 1 });
    for (const l of lines)
      await d
        .prepare(
          "INSERT INTO agent_taste_shares(account_id,kind,text,shared_at_ms) VALUES('account-h',?,?,?)",
        )
        .bind(l.kind, l.text, NOW)
        .run();
    // Same text but another kind is a different line; the changed text goes back to not shown.
    const next = [line('見せたまま残る行'), line('書き換えた行'), line('アプリの行')];
    expect(
      (await tool(h.access_token, 'replace_my_taste', { lines: next, expected_version: 1 }))
        .structuredContent,
    ).toMatchObject({ version: 2 });
    const { results } = await d
      .prepare("SELECT kind,text FROM agent_taste_shares WHERE account_id='account-h'")
      .all<{ kind: string; text: string }>();
    expect(results).toEqual([{ kind: 'writing', text: '見せたまま残る行' }]);
    // A refused replacement (stale version) leaves the shares as they are.
    await tool(h.access_token, 'replace_my_taste', { lines: [], expected_version: 1 });
    expect(
      (await d
        .prepare("SELECT count(*) AS n FROM agent_taste_shares WHERE account_id='account-h'")
        .first<{ n: number }>())!.n,
    ).toBe(1);
  });

  it('answers 400 for lines outside the shape and limits, and leaves the ledger as it was', async () => {
    const f = await connect('f');
    const before = (await tool(f.access_token, 'get_my_taste')).structuredContent;
    const bad: Record<string, unknown>[] = [
      { lines: Array.from({ length: 41 }, (_, i) => line('行' + i)), expected_version: 2 },
      { lines: [line('あ'.repeat(201))], expected_version: 2 },
      { lines: [line('改行\nあり')], expected_version: 2 },
      { lines: [line('制御\u0007文字')], expected_version: 2 },
      { lines: [line('段落 区切り')], expected_version: 2 },
      { lines: [line('')], expected_version: 2 },
      { lines: [line('種類', { kind: 'other' })], expected_version: 2 },
      { lines: [line('根拠', { basis: 'feeling' })], expected_version: 2 },
      { lines: [line('件数なし', { count: undefined })], expected_version: 2 },
      { lines: [line('件数0', { count: 0 })], expected_version: 2 },
      { lines: [line('指示に件数', { basis: 'instruction' })], expected_version: 2 },
      { lines: [line('日付', { date: '2026-02-30' })], expected_version: 2 },
      { lines: [line('余分', { author: '公開名B' })], expected_version: 2 },
      { lines: 'すべて', expected_version: 2 },
      { lines: [line('版なし')] },
      { lines: [line('余分な引数')], expected_version: 2, account_id: 'account-g' },
    ].map((a) => JSON.parse(JSON.stringify(a)));
    for (const args of bad) {
      const r = await rpc(f.access_token, 'tools/call', {
        name: 'replace_my_taste',
        arguments: args,
      });
      expect([r.status, r.json.error?.code], JSON.stringify(args).slice(0, 80)).toEqual([
        400, -32602,
      ]);
    }
    const forty = Array.from({ length: 40 }, (_, i) => line('四十行の' + i));
    const ok40 = await tool(f.access_token, 'replace_my_taste', {
      lines: forty,
      expected_version: 2,
    });
    expect(ok40.structuredContent).toMatchObject({ version: 3, lines: 40 });
    const back = await tool(f.access_token, 'replace_my_taste', {
      lines: before!.lines,
      expected_version: 3,
    });
    expect(back.structuredContent).toMatchObject({ version: 4 });
  });

  it('returns secret-looking lines as a notice with the line number, without blocking or echoing', async () => {
    const g = await connect('g');
    const r = await tool(g.access_token, 'replace_my_taste', {
      lines: [line('普通の行'), line('連絡は hanako@example.com に送る')],
      expected_version: 0,
    });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent!.warnings).toEqual([{ kind: 'email', line: 2 }]);
    expect(r.content[0].text).toContain('2 行目：メールアドレス');
    expect(r.content[0].text).not.toContain('hanako@example.com');
    expect((await tool(g.access_token, 'get_my_taste')).structuredContent!.version).toBe(1);
  });

  it('adds only the student’s own writing lines to get_writing_guide, after the editorial ledger', async () => {
    const f = await connect('f');
    const g = await connect('g');
    const mine = (await tool(f.access_token, 'get_writing_guide')).content[0].text;
    const editorial = mine.indexOf('## 良いと感じられる記事');
    const personal = mine.indexOf('## あなたの好み');
    expect(editorial).toBeGreaterThan(0);
    expect(personal).toBeGreaterThan(editorial);
    expect(mine).toContain('- 見出しごとに結論を先に書く（レビュー 3件 2026-11-23）');
    // App lines are product feedback, never writing guidance.
    expect(mine).not.toContain('写真は公開の直前に足すことが多い');
    const theirs = (await tool(g.access_token, 'get_writing_guide')).content[0].text;
    expect(theirs).not.toContain('見出しごとに結論を先に書く');
    expect(theirs).toContain('## あなたの好み');
    const nobody = (await tool((await connect('a')).access_token, 'get_writing_guide')).content[0]
      .text;
    expect(nobody).not.toContain('## あなたの好み');
  });

  it("returns only the student's own materials: reviews they wrote, agent-version diffs, stale count", async () => {
    const f = await connect('f');
    const made = await tool(f.access_token, 'create_draft', {
      title: 'AIの題',
      body: '## はじめに\nAIが書いた1行目\n共通の行\nAIが書いた最後',
    });
    const draft = made.structuredContent!.draft as { id: string; version: number };
    expect(await versions(draft.id)).toBe(1);
    // The student edits the draft in the app (simulated directly on the private row).
    await (
      await db()
    )
      .prepare(
        'UPDATE private_article_drafts SET title=?,body=?,version=version+1 WHERE id=? AND owner_account_id=?',
      )
      .bind('本人の題', '## はじめに\n本人が直した1行目\n共通の行', draft.id, 'account-f')
      .run();
    // A second agent draft that the student never published, created 15 days ago.
    const old = await tool(f.access_token, 'create_draft', { title: '古い', body: 'x' });
    await (
      await db()
    )
      .prepare('UPDATE agent_draft_origins SET created_at_ms=? WHERE draft_id=?')
      .bind(NOW - 15 * DAY, old.structuredContent!.draft.id)
      .run();
    // Reviews: f's own, and g's of the same article. Only f's comes back to f.
    const article = await (
      await db()
    )
      .prepare(
        "SELECT id,title FROM content WHERE kind='article' AND status='published' AND is_sample=0 ORDER BY id LIMIT 1",
      )
      .first<{ id: string; title: string }>();
    expect(article).toBeTruthy();
    for (const [id, who, note] of [
      ['11111111-1111-4111-8111-111111111111', 'account-f', 'fのひとこと'],
      ['22222222-2222-4222-8222-222222222222', 'account-g', 'gのひとこと'],
    ])
      await (
        await db()
      )
        .prepare(
          "INSERT INTO editorial_reviews(id,reviewer_account_id,content_id,revision,verdict,points_json,note,reviewed_at_ms) VALUES(?,?,?,NULL,'good','[\"concrete\"]',?,?)",
        )
        .bind(id, who, article!.id, note, NOW)
        .run();

    const m = await tool(f.access_token, 'get_my_taste_materials');
    expect(m.isError).toBeUndefined();
    const s = m.structuredContent as any;
    expect(s.reviews).toEqual([
      {
        articleId: article!.id,
        articleTitle: article!.title,
        verdict: 'good',
        points: ['concrete'],
        note: 'fのひとこと',
        reviewedAt: NOW,
      },
    ]);
    expect(JSON.stringify(s)).not.toContain('gのひとこと');
    expect(JSON.stringify(s)).not.toMatch(/account-|@st\.kobedenshi|公開名/);
    const d = s.drafts.find((x: { draftId: string }) => x.draftId === draft.id);
    expect(d).toMatchObject({
      agentVersion: 1,
      currentVersion: 2,
      titleChanged: true,
      toPublished: null,
    });
    expect(d.toDraft).toMatchObject({ added: 1, removed: 2, truncated: false });
    expect(d.toDraft.changes).toEqual([
      { op: '+', line: '本人が直した1行目' },
      { op: '-', line: 'AIが書いた1行目' },
      { op: '-', line: 'AIが書いた最後' },
    ]);
    expect(s.staleAgentDrafts).toBe(1);
    expect(m.content[0].text).toContain('14日たっても公開していない下書き：1本');

    // Another student: none of f's reviews or drafts. The article's author gets no review either.
    const g = await connect('g');
    const gm = (await tool(g.access_token, 'get_my_taste_materials')).structuredContent as any;
    expect(gm.reviews.map((r: { note: string }) => r.note)).toEqual(['gのひとこと']);
    expect(gm.drafts.some((x: { draftId: string }) => x.draftId === draft.id)).toBe(false);
    const b = await connect('b');
    const bm = (await tool(b.access_token, 'get_my_taste_materials')).structuredContent as any;
    expect(bm.reviews).toEqual([]);

    // Deleting the draft deletes the agent's version with it.
    await (
      await db()
    )
      .prepare('DELETE FROM private_article_drafts WHERE id=?')
      .bind(draft.id)
      .run();
    expect(await versions(draft.id)).toBe(0);
  });

  it('diffs the agent version against the public article once the student publishes it', async () => {
    const f = await connect('f');
    const made = await tool(f.access_token, 'create_draft', {
      title: '公開する題',
      body: '## 本文\nAIの行',
    });
    const draft = made.structuredContent!.draft as { id: string; version: number };
    const published = await call<{ contentId?: string }>({
      action: 'publish',
      url: ORIGIN + '/private/publication',
      method: 'POST',
      headers: browser(users.f, true),
      draft: draft.id,
      input: {
        expectedVersion: draft.version,
        confirmPublic: true,
        summary: '概要',
        tags: ['学び'],
        minutes: 3,
      },
    });
    expect(published.contentId).toBeTruthy();
    const m = (await tool(f.access_token, 'get_my_taste_materials')).structuredContent as any;
    const d = m.drafts.find((x: { draftId: string }) => x.draftId === draft.id);
    expect(d.toPublished).toMatchObject({ added: 0, removed: 0 });
    expect(m.staleAgentDrafts).toBe(1);
  });

  it('answers 401 without a live connection and refuses to replace outside the enrollment period', async () => {
    expect(
      (await rpc('ksh_at_' + 'y'.repeat(43), 'tools/call', { name: 'get_my_taste' })).status,
    ).toBe(401);
    const h = await connect('h');
    expect((await rpc(h.access_token, 'tools/call', { name: 'get_my_taste' })).status).toBe(200);
    const list = JSON.parse(
      (await http('/api/private/agent-connections', { headers: browser(users.h) }))!.body,
    );
    for (const conn of list.connections)
      await http('/api/private/agent-connections/' + conn.id, {
        method: 'DELETE',
        headers: browser(users.h, true),
      });
    for (const name of ['get_my_taste', 'get_my_taste_materials', 'replace_my_taste'])
      expect(
        (
          await rpc(h.access_token, 'tools/call', {
            name,
            arguments: name === 'replace_my_taste' ? { lines: [], expected_version: 0 } : {},
          })
        ).status,
      ).toBe(401);
    const h2 = await connect('h');
    await (
      await db()
    )
      .prepare("UPDATE private_accounts SET status='suspended' WHERE id='account-h'")
      .run();
    expect(
      (await rpc(h2.access_token, 'tools/call', { name: 'get_my_taste_materials' })).status,
    ).toBe(401);
    const e = await connect('e');
    const r = await tool(e.access_token, 'replace_my_taste', {
      lines: [line('卒業後')],
      expected_version: 0,
    });
    expect(r.content[0].text).toContain('在籍期間');
    expect((await tool(e.access_token, 'get_my_taste')).structuredContent!.version).toBe(0);
    // A ledger kept from the enrollment period is still readable, but cannot be replaced after it.
    await (
      await db()
    )
      .prepare(
        "INSERT INTO agent_taste_ledgers(account_id,version,lines_json,updated_at_ms) VALUES('account-e',1,?,?)",
      )
      .bind(JSON.stringify([line('在籍中の行')]), NOW - DAY)
      .run();
    const kept = await tool(e.access_token, 'replace_my_taste', {
      lines: [line('卒業後の行')],
      expected_version: 1,
    });
    expect(kept.content[0].text).toContain('在籍期間');
    expect((await tool(e.access_token, 'get_my_taste')).structuredContent).toEqual({
      version: 1,
      lines: [line('在籍中の行')],
    });
  });
});

describe('fixed-rule secret scan', () => {
  it('flags common shapes and leaves ordinary prose alone', () => {
    expect(scanForSecrets('-----BEGIN RSA PRIVATE KEY-----')[0].kind).toBe('private_key');
    expect(scanForSecrets('key=-----BEGIN%20PRIVATE%20KEY-----')[0].kind).toBe('private_key');
    expect(scanForSecrets('AKIA' + 'B'.repeat(16))[0].kind).toBe('api_key');
    expect(scanForSecrets('OPENAI_API_KEY=sk-proj-' + 'a'.repeat(30)).length).toBeGreaterThan(0);
    expect(scanForSecrets('C:\\Users\\hanako\\Desktop')[0].kind).toBe('home_path');
    expect(
      scanForSecrets(
        '秘密鍵は公開しないこと。/Users/<you>/ や ~/project を使う。src/features/Editor/hooks/usePreview.ts',
      ),
    ).toEqual([]);
  });
  it('stays fast on long pathological lines', () => {
    const start = Date.now();
    scanForSecrets('-'.repeat(200_000), ' '.repeat(200_000), '- '.repeat(100_000));
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

// Q&A（DECISIONS 2026-11-30）：MCP は本人の非公開の下書きだけを作る。初めての公開は本人がアプリで押す。
describe('Q&A drafts through MCP', () => {
  const db = () => mf.getD1Database('DB');
  let question: string;
  beforeAll(async () => {
    const d = await db();
    question = crypto.randomUUID();
    await d
      .prepare(
        "INSERT INTO questions(id,owner_account_id,title,body,tags_json,status,version,created_at_ms,updated_at_ms,status_changed_at_ms) VALUES(?,'account-j','架空の公開中の質問','架空の本文','[\"WSL\"]','draft',1,?,?,?)",
      )
      .bind(question, NOW, NOW, NOW)
      .run();
    await d
      .prepare(
        "UPDATE questions SET status='published',public_profile_id='pub-j',published_at_ms=? WHERE id=?",
      )
      .bind(NOW, question)
      .run();
  });
  it('reads a public question as public text with its source URL', async () => {
    const c = await connect('k');
    const r = await tool(c.access_token, 'get_question', {
      id: ORIGIN + '/questions/' + question,
    });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain('# 架空の公開中の質問');
    expect(r.content[0].text).toContain(ORIGIN + '/questions/' + question);
    expect(r.content[0].text).not.toContain('account-');
    const missing = await tool(c.access_token, 'get_question', { id: crypto.randomUUID() });
    expect(missing.isError).toBe(true);
  });
  it('creates private drafts marked as the agent’s, never published, one answer per person', async () => {
    const c = await connect('k');
    const q = await tool(c.access_token, 'create_question_draft', {
      title: '架空の質問の下書き',
      body: '試したこと',
      tags: ['Docker'],
    });
    expect(q.isError).toBeUndefined();
    const qid = q.structuredContent!.draft.id as string;
    const a = await tool(c.access_token, 'create_answer_draft', {
      question_id: question,
      body: '架空の回答の下書き',
    });
    expect(a.isError).toBeUndefined();
    const aid = a.structuredContent!.draft.id as string;
    const d = await db();
    expect(
      await d
        .prepare('SELECT status,by_agent,ai_level,public_profile_id FROM questions WHERE id=?')
        .bind(qid)
        .first(),
    ).toEqual({ status: 'draft', by_agent: 1, ai_level: 'generated', public_profile_id: null });
    expect(
      await d
        .prepare('SELECT status,by_agent,ai_level,owner_account_id FROM answers WHERE id=?')
        .bind(aid)
        .first(),
    ).toEqual({
      status: 'draft',
      by_agent: 1,
      ai_level: 'generated',
      owner_account_id: 'account-k',
    });
    const again = await tool(c.access_token, 'create_answer_draft', {
      question_id: question,
      body: 'もう一つ',
    });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain('もうあります');
    // Drafts of other kinds and unknown arguments are refused before anything is stored.
    const draftQuestion = await tool(c.access_token, 'create_answer_draft', {
      question_id: qid,
      body: '下書きの質問へ',
    });
    expect(draftQuestion.isError).toBe(true);
    expect(
      (
        await rpc(c.access_token, 'tools/call', {
          name: 'create_question_draft',
          arguments: { title: 't', body: 'b', tags: [], status: 'published' },
        })
      ).json.error?.code,
    ).toBe(-32602);
    const tools = (await rpc(c.access_token, 'tools/list')).json.result.tools.map(
      (t: { name: string }) => t.name,
    );
    // Q&A stays human-only to publish; publish_draft is for articles (owner decision 2026-12-09).
    expect(tools.filter((n: string) => /publish/.test(n) && /question|answer/.test(n))).toEqual([]);
  });
  it('limits Q&A drafts to 10 a day and refuses outside the enrollment period', async () => {
    const c = await connect('m');
    for (let n = 0; n < 10; n++) {
      const r = await rpc(c.access_token, 'tools/call', {
        name: 'create_question_draft',
        arguments: { title: '架空の質問 ' + n, body: '本文', tags: [] },
      });
      expect(r.json.result.isError).toBeUndefined();
    }
    const over = await tool(c.access_token, 'create_answer_draft', {
      question_id: question,
      body: '上限の後',
    });
    expect(over.content[0].text).toContain('1日10件');
    const e = await connect('e');
    const r = await tool(e.access_token, 'create_question_draft', {
      title: '在籍外',
      body: '本文',
      tags: [],
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('在籍期間');
  });
});

// AI と話して書く を自分の AI で（DECISIONS 2026-12-09「重い生成は利用者自身の AI」）。
const writingChat = (s: Session, draftId: string, query = '') =>
  call<Http>({
    action: 'writingChat',
    url: ORIGIN + '/api/private/writing-chat/' + draftId + query,
    headers: browser(s),
  });
describe('AI と話して書く through MCP: the connected AI adds turns and proposals', () => {
  it('adds a turn with a proposal that the open screen reads, without writing the draft', async () => {
    const c = await connect('r');
    const created = await tool(c.access_token, 'create_draft', {
      title: 'ゲームを作った',
      body: '## 作ったもの\n\nブロック崩しです。',
    });
    const draftId = created.structuredContent!.draft.id as string;
    const empty = await tool(c.access_token, 'get_writing_chat', { draft_id: draftId });
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent!.turns).toEqual([]);
    expect(empty.structuredContent!.editUrl).toBe(`${ORIGIN}/drafts?chat=${draftId}`);

    const first = await tool(c.access_token, 'add_writing_turn', {
      draft_id: draftId,
      prompt: 'Unity でブロック崩しを作りました。当たり判定で詰まりました。',
      reply: '詰まったのはどんな動きでしたか？',
      tags: ['Unity', '#ゲーム'],
      sections: [{ heading: '## 詰まったところ', body: '当たり判定で詰まりました。' }],
    });
    expect(first.isError).toBeFalsy();
    expect(first.content[0].text).toContain('提案つき');
    const firstId = first.structuredContent!.turn.id as string;
    expect(first.structuredContent!.turn.parentId).toBeNull();

    // The proposal is not written into the draft: the student accepts or undoes it on screen.
    const draft = await tool(c.access_token, 'get_my_draft', { id: draftId });
    expect(draft.structuredContent!.draft.version).toBe(1);
    expect(draft.structuredContent!.draft.body).toBe('## 作ったもの\n\nブロック崩しです。');

    // The student's open screen reads the turn, marked as their own AI with the connection's name.
    const read = await writingChat(users.r, draftId);
    expect(read!.status).toBe(200);
    const turns = JSON.parse(read!.body).turns;
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      id: firstId,
      parentId: null,
      speaker: 'own',
      agent: 'Claude Code',
      edits: {
        title: '',
        tags: ['Unity', 'ゲーム'],
        sections: [{ heading: '詰まったところ', body: '当たり判定で詰まりました。' }],
      },
    });
    expect(Object.keys(turns[0]).sort()).toEqual(
      ['agent', 'createdAt', 'edits', 'id', 'parentId', 'prompt', 'reply', 'speaker'].sort(),
    );

    // A second turn continues from the newest one; ?since reads only the new turns.
    const second = await tool(c.access_token, 'add_writing_turn', {
      draft_id: draftId,
      prompt: 'ボールがすり抜けました。',
      reply: 'どう直しましたか？',
    });
    expect(second.structuredContent!.turn.parentId).toBe(firstId);
    expect(second.content[0].text).not.toContain('提案つき');
    const since = await writingChat(users.r, draftId, '?since=' + NOW);
    expect(JSON.parse(since!.body).turns.map((t: { id: string }) => t.id)).toEqual([
      firstId,
      second.structuredContent!.turn.id,
    ]);
    expect((await writingChat(users.r, draftId, '?since=' + (NOW + 1)))!.body).toBe('{"turns":[]}');
    expect((await writingChat(users.r, draftId, '?since=x'))!.status).toBe(404);

    const chat = await tool(c.access_token, 'get_writing_chat', { draft_id: draftId });
    expect(chat.structuredContent!.turns.map((t: { speaker: string }) => t.speaker)).toEqual([
      'own_ai',
      'own_ai',
    ]);
    expect(chat.content[0].text).toContain(
      '自分の AI（Claude Code）：詰まったのはどんな動きでしたか？',
    );
    expect(chat.content[0].text).toContain('提案：## 詰まったところ');

    const db = await mf.getD1Database('DB');
    const row = await db
      .prepare('SELECT speaker,agent_name,grant_id,model FROM writing_chat_turns WHERE id=?')
      .bind(firstId)
      .first<{ speaker: string; agent_name: string; grant_id: string; model: string }>();
    expect(row).toMatchObject({ speaker: 'own', agent_name: 'Claude Code', model: 'own-ai' });
    expect(row!.grant_id).toMatch(/^[0-9a-f-]{36}$/);
    // Turns stay immutable.
    await expect(
      db.prepare("UPDATE writing_chat_turns SET reply='x' WHERE id=?").bind(firstId).run(),
    ).rejects.toThrow(/immutable/);
  });

  it("never reads or adds to another student's draft, and refuses outside enrollment or once revoked", async () => {
    const mine = await connect('s');
    const other = await connect('r');
    const created = await tool(mine.access_token, 'create_draft', { title: 't', body: 'b' });
    const draftId = created.structuredContent!.draft.id as string;
    const turn = { draft_id: draftId, prompt: 'p', reply: 'r' };
    const theirs = await tool(other.access_token, 'add_writing_turn', turn);
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text).toContain('見つかりません');
    expect(
      (await tool(other.access_token, 'get_writing_chat', { draft_id: draftId })).isError,
    ).toBe(true);
    expect((await writingChat(users.r, draftId))!.status).toBe(404);
    const db = await mf.getD1Database('DB');
    expect(
      (await db
        .prepare('SELECT count(*) AS n FROM writing_chat_turns WHERE draft_id=?')
        .bind(draftId)
        .first<{ n: number }>())!.n,
    ).toBe(0);
    const outside = await connect('e');
    const e = await tool(outside.access_token, 'add_writing_turn', turn);
    expect(e.isError).toBe(true);
    expect(e.content[0].text).toContain('在籍期間');
    await db
      .prepare('UPDATE agent_grants SET revoked_at_ms=? WHERE account_id=?')
      .bind(NOW, 'account-s')
      .run();
    expect(
      (await rpc(mine.access_token, 'tools/call', { name: 'add_writing_turn', arguments: turn }))
        .status,
    ).toBe(401);
  });

  it('grows a branch from the turn the student chose on the canvas (parent_id), and reads that branch (turn_id)', async () => {
    const c = await connect('r');
    const created = await tool(c.access_token, 'create_draft', { title: 't', body: 'b' });
    const draftId = created.structuredContent!.draft.id as string;
    const add = async (extra: Record<string, unknown>) =>
      tool(c.access_token, 'add_writing_turn', { draft_id: draftId, reply: 'r', ...extra });
    const a = (await add({ prompt: '架空の 1' })).structuredContent!.turn;
    const b = (await add({ prompt: '架空の 2' })).structuredContent!.turn;
    expect(b.parentId).toBe(a.id);
    // The student chose A on the canvas: a second branch grows from A, B stays.
    const c2 = (await add({ prompt: '別の切り口', parent_id: a.id })).structuredContent!.turn;
    expect(c2.parentId).toBe(a.id);
    // Without parent_id the next turn continues the newest one (the branch just grown).
    const d = (await add({ prompt: 'その続き' })).structuredContent!.turn;
    expect(d.parentId).toBe(c2.id);
    const read = JSON.parse((await writingChat(users.r, draftId))!.body).turns;
    expect(read.map((t: { parentId: string | null }) => t.parentId)).toEqual([
      null,
      a.id,
      a.id,
      c2.id,
    ]);
    // get_writing_chat reads one branch: up to the newest by default, or up to turn_id.
    const newest = await tool(c.access_token, 'get_writing_chat', { draft_id: draftId });
    expect(newest.structuredContent!.turns.map((t: { id: string }) => t.id)).toEqual([
      a.id,
      c2.id,
      d.id,
    ]);
    expect(newest.content[0].text).toContain(`[${a.id}] 本人：架空の 1`);
    const branch = await tool(c.access_token, 'get_writing_chat', {
      draft_id: draftId,
      turn_id: b.id,
    });
    expect(branch.structuredContent!.turns.map((t: { id: string }) => t.id)).toEqual([a.id, b.id]);
    // A turn of another draft, or someone else's, is not a parent here; nothing is stored.
    const otherDraft = (await tool(c.access_token, 'create_draft', { title: 'u', body: 'b' }))
      .structuredContent!.draft.id as string;
    const elsewhere = (
      await tool(c.access_token, 'add_writing_turn', {
        draft_id: otherDraft,
        prompt: 'p',
        reply: 'r',
      })
    ).structuredContent!.turn.id as string;
    const wrong = await add({ prompt: '迷子', parent_id: elsewhere });
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toContain('その節はこの下書きの会話にありません');
    const unknownTurn = await tool(c.access_token, 'get_writing_chat', {
      draft_id: draftId,
      turn_id: elsewhere,
    });
    expect(unknownTurn.isError).toBe(true);
    const mine = await connect('s');
    const theirs = await tool(mine.access_token, 'add_writing_turn', {
      draft_id: draftId,
      parent_id: a.id,
      prompt: 'p',
      reply: 'r',
    });
    expect(theirs.isError).toBe(true);
    const db = await mf.getD1Database('DB');
    expect(
      (await db
        .prepare('SELECT count(*) AS n FROM writing_chat_turns WHERE draft_id=?')
        .bind(draftId)
        .first<{ n: number }>())!.n,
    ).toBe(4);
  });

  it('accepts only the typed, bounded turn (HTTP 400 otherwise) and stores nothing', async () => {
    const c = await connect('r');
    const created = await tool(c.access_token, 'create_draft', { title: 't', body: 'b' });
    const draftId = created.structuredContent!.draft.id as string;
    const bad: Record<string, unknown>[] = [
      { draft_id: 'x', prompt: 'p', reply: 'r' },
      { draft_id: draftId, prompt: '', reply: 'r' },
      { draft_id: draftId, prompt: 'p', reply: 'あ'.repeat(401) },
      { draft_id: draftId, prompt: 'p', reply: 'r', body: '本文を丸ごと' },
      { draft_id: draftId, prompt: 'p', reply: 'r', title: '一行\n二行' },
      { draft_id: draftId, prompt: 'p', reply: 'r', tags: ['a', 'b', 'c', 'd', 'e', 'f'] },
      { draft_id: draftId, prompt: 'p', reply: 'r', sections: [{ heading: 'h' }] },
      { draft_id: draftId, prompt: 'p', reply: 'r', sections: [{ heading: 'h', body: 'b', x: 1 }] },
      {
        draft_id: draftId,
        prompt: 'p',
        reply: 'r',
        sections: Array.from({ length: 3 }, (_, i) => ({
          heading: 'h' + i,
          body: 'あ'.repeat(5999),
        })),
      },
      { draft_id: draftId, prompt: 'p\u0000', reply: 'r' },
      { draft_id: draftId, parent_id: 'x', prompt: 'p', reply: 'r' },
      { draft_id: draftId, parent_id: 1, prompt: 'p', reply: 'r' },
    ];
    for (const args of bad) {
      const r = await rpc(c.access_token, 'tools/call', {
        name: 'add_writing_turn',
        arguments: args,
      });
      expect(r.status, JSON.stringify(args).slice(0, 80)).toBe(400);
      expect(r.json.error.code).toBe(-32602);
    }
    const db = await mf.getD1Database('DB');
    expect(
      (await db
        .prepare('SELECT count(*) AS n FROM writing_chat_turns WHERE draft_id=?')
        .bind(draftId)
        .first<{ n: number }>())!.n,
    ).toBe(0);
  });
});

// 書くセッションを自分の AI が待ち受ける（DECISIONS 2026-12-17「自分の AI でも書くセッションを続ける」）。
// 本人は Hub の画面の入力欄から頼み、自分の AI は wait_for_writing_request で受け取って add_writing_turn（request_id）で答える。
// 文はすべて架空。fixture の待ち受けは 1 回見て返す（時計は固定）。
const ownRoute = (
  s: Session,
  draftId: string,
  init: { method?: string; body?: unknown; requestId?: string; now?: number; query?: string } = {},
) =>
  call<Http>({
    action: 'writingChat',
    url:
      ORIGIN +
      '/api/private/writing-chat/' +
      draftId +
      '/own' +
      (init.requestId ? '/' + init.requestId : '') +
      (init.query ?? ''),
    method: init.method ?? 'GET',
    headers: browser(s, (init.method ?? 'GET') !== 'GET'),
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    ...(init.now !== undefined ? { now: init.now } : {}),
  });
const ownState = async (s: Session, draftId: string, now?: number) =>
  JSON.parse((await ownRoute(s, draftId, now === undefined ? {} : { now }))!.body);
describe('書くセッションを自分の AI が待ち受ける (DECISIONS 2026-12-17)', () => {
  it('the screen asks, the waiting AI receives it with the article, answers with request_id, and the screen sees who is waiting', async () => {
    const c = await connect('t');
    const created = await tool(c.access_token, 'create_draft', {
      title: '架空の待ち受けの題',
      body: '## 作ったもの\n\n架空のアプリです。',
    });
    const draftId = created.structuredContent!.draft.id as string;
    expect(await ownState(users.t, draftId)).toEqual({ agent: null, requests: [] });
    const first = (
      await tool(c.access_token, 'add_writing_turn', {
        draft_id: draftId,
        prompt: '架空のアプリを作りました。',
        reply: '何がいちばん大変でしたか？',
      })
    ).structuredContent!.turn;

    // Waiting with nothing asked comes back empty, and the screen shows the AI as waiting.
    const idle = await tool(c.access_token, 'wait_for_writing_request', { draft_id: draftId });
    expect(idle.isError).toBeFalsy();
    expect(idle.structuredContent).toMatchObject({ draftId, request: null });
    expect(idle.content[0].text).toContain('もう一度呼んで');
    expect(await ownState(users.t, draftId)).toEqual({
      agent: { name: 'Claude Code', waiting: true },
      requests: [],
    });

    // The student asks from the screen; a second ask waits until the first is answered.
    const asked = await ownRoute(users.t, draftId, {
      method: 'POST',
      body: { parentId: first.id, prompt: '架空の頼み：工夫の節を足して' },
    });
    expect(asked!.status).toBe(200);
    const request = JSON.parse(asked!.body).request;
    expect(request).toMatchObject({
      parentId: first.id,
      prompt: '架空の頼み：工夫の節を足して',
      taken: false,
    });
    expect(
      (await ownRoute(users.t, draftId, {
        method: 'POST',
        body: { parentId: null, prompt: '架空のもう 1 つ' },
      }))!.status,
    ).toBe(409);

    // Without draft_id the AI waits on the latest session, and receives the request with the
    // article and the recent conversation, so it can continue on another device as well.
    const got = await tool(c.access_token, 'wait_for_writing_request', {});
    expect(got.isError).toBeFalsy();
    expect(got.structuredContent).toMatchObject({
      draftId,
      request: { id: request.id, prompt: request.prompt, parentId: first.id },
      // Claude Code hands the model the structured result, so it carries the article and the next step too.
      article: { title: '架空の待ち受けの題', body: '## 作ったもの\n\n架空のアプリです。' },
      recent: [
        {
          speaker: 'own_ai',
          prompt: '架空のアプリを作りました。',
          reply: '何がいちばん大変でしたか？',
        },
      ],
      next: expect.stringContaining(`request_id: ${request.id}`),
      editUrl: `${ORIGIN}/drafts?chat=${draftId}`,
    });
    expect(got.content[0].text).toContain('## 今の記事');
    expect(got.content[0].text).toContain('架空のアプリです。');
    expect(got.content[0].text).toContain('本人：架空のアプリを作りました。');
    expect(got.content[0].text).toContain(`request_id: ${request.id}`);
    const taken = await ownState(users.t, draftId);
    expect(taken.requests).toEqual([{ ...request, taken: true }]);
    expect(taken.agent.waiting).toBe(true);
    // While it is being answered, nothing else is handed out.
    expect(
      (await tool(c.access_token, 'wait_for_writing_request', { draft_id: draftId }))
        .structuredContent!.request,
    ).toBeNull();

    // The answer keeps the student's words and grows from the turn they asked from.
    const answer = await tool(c.access_token, 'add_writing_turn', {
      draft_id: draftId,
      request_id: request.id,
      reply: '工夫の節を足しました。',
      sections: [{ heading: '工夫', body: '架空の工夫です。' }],
    });
    expect(answer.isError).toBeFalsy();
    expect(answer.content[0].text).toContain('wait_for_writing_request');
    expect(answer.structuredContent!.turn.parentId).toBe(first.id);
    const turns = JSON.parse((await writingChat(users.t, draftId))!.body).turns;
    expect(turns.at(-1)).toMatchObject({
      id: answer.structuredContent!.turn.id,
      prompt: '架空の頼み：工夫の節を足して',
      reply: '工夫の節を足しました。',
      speaker: 'own',
    });
    expect((await ownState(users.t, draftId)).requests).toEqual([]);
    // The same request cannot be answered twice.
    const again = await tool(c.access_token, 'add_writing_turn', {
      draft_id: draftId,
      request_id: request.id,
      reply: '架空',
    });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain('もう答えがある');
    expect(JSON.parse((await writingChat(users.t, draftId))!.body).turns).toHaveLength(2);
    // Some time after the last call without another, it is shown as away (the clock moves last).
    expect((await ownState(users.t, draftId, NOW + 31_000)).agent).toEqual({
      name: 'Claude Code',
      waiting: false,
    });
  });

  it('a request is kept while the AI is away: the student hands it to the Hub AI, or the AI gets it again after reopening', async () => {
    const c = await connect('u');
    const draftId = (await tool(c.access_token, 'create_draft', { title: '架空', body: '架空' }))
      .structuredContent!.draft.id as string;
    const ask = async (prompt: string) =>
      JSON.parse(
        (await ownRoute(users.u, draftId, { method: 'POST', body: { parentId: null, prompt } }))!
          .body,
      ).request as { id: string };
    // Handing over: the request comes back to the screen to send to the Hub AI, and is closed for the AI.
    const handed = await ask('架空の頼み 1');
    const back = await ownRoute(users.u, draftId, { method: 'DELETE', requestId: handed.id });
    expect(back!.status).toBe(200);
    expect(JSON.parse(back!.body)).toEqual({ prompt: '架空の頼み 1', parentId: null });
    expect((await ownState(users.u, draftId)).requests).toEqual([]);
    const late = await tool(c.access_token, 'add_writing_turn', {
      draft_id: draftId,
      request_id: handed.id,
      reply: '架空',
    });
    expect(late.isError).toBe(true);
    expect(late.content[0].text).toContain('Hub の AI に頼み直しました');
    expect(
      (await ownRoute(users.u, draftId, { method: 'DELETE', requestId: handed.id }))!.status,
    ).toBe(404);
    const db = await mf.getD1Database('DB');
    // The row stays (withdrawn, not deleted).
    expect(
      await db
        .prepare(
          'SELECT prompt,turn_id,withdrawn_at_ms IS NOT NULL AS withdrawn FROM writing_chat_requests WHERE id=?',
        )
        .bind(handed.id)
        .first(),
    ).toEqual({ prompt: '架空の頼み 1', turn_id: null, withdrawn: 1 });

    // The AI took a request and was closed before answering: after a while, the next wait gets it again.
    const dropped = await ask('架空の頼み 2');
    expect(
      (await tool(c.access_token, 'wait_for_writing_request', { draft_id: draftId }))
        .structuredContent!.request.id,
    ).toBe(dropped.id);
    const reopened = await rpc(c.access_token, 'tools/call', {
      name: 'wait_for_writing_request',
      arguments: { draft_id: draftId },
    });
    expect(reopened.json.result.structuredContent.request).toBeNull();
    const later = await http('/api/mcp', {
      method: 'POST',
      now: NOW + 5 * 60_000 + 1,
      headers: {
        Authorization: 'Bearer ' + c.access_token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name: 'wait_for_writing_request', arguments: { draft_id: draftId } },
      }),
    });
    expect(JSON.parse(later!.body).result.structuredContent.request.id).toBe(dropped.id);
  });

  // 'v' の待ち受けを実時間で呼ぶ道具（fixture の待ち受けの長さと、呼び出し側が切れるまでの時間を渡せる）。
  async function waitHarness() {
    const c = await connect('v');
    const drafts: string[] = [];
    for (let n = 0; n < 5; n += 1)
      drafts.push(
        (await tool(c.access_token, 'create_draft', { title: '架空の ' + n, body: 'b' }))
          .structuredContent!.draft.id as string,
      );
    // 実時間で待つ呼び出し（2 秒・50ms ごとに見る）。
    const SLOW = { waitMs: 2000, intervalMs: 50 };
    const wait = async (
      args: Record<string, unknown>,
      extra: { wait?: typeof SLOW; abortAfterMs?: number } = {},
    ) => {
      const started = Date.now();
      const r = await call<Http>({
        action: 'http',
        url: ORIGIN + '/api/mcp',
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + c.access_token,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'tools/call',
          params: { name: 'wait_for_writing_request', arguments: args },
        }),
        ...extra,
      });
      return {
        status: r!.status,
        result: r!.body ? JSON.parse(r!.body).result : null,
        ms: Date.now() - started,
      };
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const db = await mf.getD1Database('DB');
    const leases = async () =>
      (await db
        .prepare("SELECT COUNT(*) AS n FROM writing_chat_waits WHERE owner_account_id='account-v'")
        .first<{ n: number }>())!.n;
    return { c, drafts, SLOW, wait, sleep, leases };
  }

  it('bounds the waits: at most 3 open calls per student across sessions, even when 5 arrive at once on one session', async () => {
    const { drafts, wait, sleep, leases } = await waitHarness();
    // 1 回見て 3 秒眠り、もう 1 回見て返す呼び出し（同じ下書きに替わられても、気づくのは 3 秒後）。
    const LONG = { waitMs: 3000, intervalMs: 3000 };

    // Five calls at once on one session, then two more on others: however they arrive, no more than
    // three are ever open, the refused ones return at once, and a call taken over before its first
    // look ends at once too.
    const seven = [
      ...Array.from({ length: 5 }, () => wait({ draft_id: drafts[0] }, { wait: LONG })),
      wait({ draft_id: drafts[1] }, { wait: LONG }),
      wait({ draft_id: drafts[2] }, { wait: LONG }),
    ];
    const seen: number[] = [];
    for (let n = 0; n < 10; n += 1) {
      seen.push(await leases());
      await sleep(100);
    }
    expect(Math.max(...seen)).toBeLessThanOrEqual(3);
    const done = await Promise.all(seven);
    const refused = done.filter((w) => w.result.isError);
    for (const w of refused) {
      expect(w.result.content[0].text).toContain('3 つまで');
      expect(w.ms).toBeLessThan(2000);
    }
    // Only up to three stay for the whole wait; the other four end at once (refused or taken over).
    expect(done.filter((w) => w.ms >= 2000).length).toBeLessThanOrEqual(3);
    expect(done.filter((w) => w.ms < 2000).length).toBeGreaterThanOrEqual(4);
    expect(await leases()).toBe(0);
  });

  it('a closed client ends its wait at once, one taker per request, a later wait takes over, and a revoked connection stops it', async () => {
    const { drafts, SLOW, wait, sleep, leases } = await waitHarness();
    // The same bound holds across sessions; the client closing ends its wait early and frees its lease.
    const held = [
      wait({ draft_id: drafts[1] }, { wait: SLOW }),
      wait({ draft_id: drafts[2] }, { wait: SLOW }),
    ];
    const third = wait({ draft_id: drafts[3] }, { wait: SLOW, abortAfterMs: 400 });
    await sleep(200);
    const busy = await wait({ draft_id: drafts[4] });
    expect(busy.result.isError).toBe(true);
    const closed = await third;
    expect(closed.result.structuredContent).toMatchObject({ request: null });
    expect(closed.ms).toBeLessThan(1500);
    expect((await wait({ draft_id: drafts[4] })).result.isError).toBeFalsy();
    await Promise.all(held);
    expect(await leases()).toBe(0);

    // Two waits at once on one asked session: exactly one of them takes the request.
    const target = drafts[4];
    const asked = await ownRoute(users.v, target, {
      method: 'POST',
      body: { parentId: null, prompt: '架空の頼み' },
    });
    expect(asked!.status).toBe(200);
    const requestId = JSON.parse(asked!.body).request.id;
    const both = await Promise.all([wait({ draft_id: target }), wait({ draft_id: target })]);
    expect(both.map((w) => w.result.structuredContent?.request?.id ?? null).sort()).toEqual(
      [requestId, null].sort(),
    );
    expect(
      await (
        await mf.getD1Database('DB')
      )
        .prepare('SELECT taken_at_ms FROM writing_chat_requests WHERE id=?')
        .bind(requestId)
        .first(),
    ).toEqual({ taken_at_ms: NOW });

    // A later wait on the same session (another terminal, a reopened Claude) takes over at once.
    const first = wait({ draft_id: target }, { wait: SLOW });
    await sleep(150);
    expect((await wait({ draft_id: target })).result.isError).toBeFalsy();
    const replaced = await first;
    expect(replaced.result.structuredContent).toMatchObject({ request: null });
    expect(replaced.ms).toBeLessThan(1500);

    // Revoking the connection during a wait stops it at the next look, not after the whole wait.
    const revoked = wait({ draft_id: target }, { wait: SLOW });
    await sleep(150);
    await (
      await mf.getD1Database('DB')
    )
      .prepare('UPDATE agent_grants SET revoked_at_ms=? WHERE account_id=?')
      .bind(NOW, 'account-v')
      .run();
    const stopped = await revoked;
    expect(stopped.status).toBe(401);
    expect(stopped.ms).toBeLessThan(1500);
  });

  it("lists one's own sessions; never waits on, reads, asks or answers another student's session; refuses outside enrollment", async () => {
    const mine = await connect('r');
    const other = await connect('m');
    const draftId = (
      await tool(mine.access_token, 'create_draft', { title: '架空の一覧の題', body: '架空' })
    ).structuredContent!.draft.id as string;
    const bare = (
      await tool(mine.access_token, 'create_draft', { title: '会話の無い下書き', body: '架空' })
    ).structuredContent!.draft.id as string;
    await tool(mine.access_token, 'add_writing_turn', {
      draft_id: draftId,
      prompt: '架空の一言目',
      reply: '架空の返事',
    });
    const list = await tool(mine.access_token, 'list_writing_sessions', {});
    expect(list.isError).toBeFalsy();
    const ids = list.structuredContent!.sessions.map((s: { draftId: string }) => s.draftId);
    expect(ids).toContain(draftId);
    expect(ids).not.toContain(bare);
    expect(
      list.structuredContent!.sessions.find((x: { draftId: string }) => x.draftId === draftId),
    ).toEqual({
      draftId,
      title: '架空の一覧の題',
      lastAt: NOW,
      articleUrl: null,
      editUrl: `${ORIGIN}/drafts?chat=${draftId}`,
    });
    expect(
      (
        await rpc(mine.access_token, 'tools/call', {
          name: 'list_writing_sessions',
          arguments: { x: 1 },
        })
      ).json.error,
    ).toBeTruthy();
    expect(
      (await tool(other.access_token, 'list_writing_sessions', {})).structuredContent!.sessions,
    ).toEqual([]);

    // Another student's AI cannot wait on it, and their screen cannot read, ask or withdraw.
    const theirs = await tool(other.access_token, 'wait_for_writing_request', {
      draft_id: draftId,
    });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text).toContain('見つかりません');
    expect((await ownRoute(users.m, draftId))!.status).toBe(404);
    expect(
      (await ownRoute(users.m, draftId, {
        method: 'POST',
        body: { parentId: null, prompt: '架空' },
      }))!.status,
    ).toBe(404);
    const request = JSON.parse(
      (await ownRoute(users.r, draftId, {
        method: 'POST',
        body: { parentId: null, prompt: '架空の頼み' },
      }))!.body,
    ).request;
    expect(
      (await ownRoute(users.m, draftId, { method: 'DELETE', requestId: request.id }))!.status,
    ).toBe(404);
    const answer = await tool(other.access_token, 'add_writing_turn', {
      draft_id: draftId,
      request_id: request.id,
      reply: '架空',
    });
    expect(answer.isError).toBe(true);
    // The other student's own wait on their own (empty) account finds no session.
    expect(
      (await tool(other.access_token, 'wait_for_writing_request', {})).content[0].text,
    ).toContain('待ち受ける書くセッションがありません');
    const db = await mf.getD1Database('DB');
    expect(
      await db
        .prepare('SELECT owner_account_id,grant_id FROM writing_chat_listeners WHERE draft_id=?')
        .bind(draftId)
        .first(),
    ).toBeNull();
    // Forged rows are refused by the triggers.
    await expect(
      db
        .prepare(
          "INSERT INTO writing_chat_requests(id,draft_id,owner_account_id,prompt,created_at_ms) VALUES('00000000-0000-4000-8000-000000000001',?,'account-m','架空',1)",
        )
        .bind(draftId)
        .run(),
    ).rejects.toThrow(/unavailable/);
    await expect(
      db
        .prepare("UPDATE writing_chat_requests SET prompt='書き換え' WHERE id=?")
        .bind(request.id)
        .run(),
    ).rejects.toThrow(/unavailable/);
    await expect(
      db
        .prepare(
          "INSERT INTO writing_chat_listeners(draft_id,owner_account_id,agent_name,seen_at_ms,until_ms) VALUES(?,'account-m','架空',1,1)",
        )
        .bind(draftId)
        .run(),
    ).rejects.toThrow(/unavailable/);

    // Outside enrollment the AI cannot wait (it would write the waiting row).
    const outside = await connect('e');
    const e = await tool(outside.access_token, 'wait_for_writing_request', { draft_id: draftId });
    expect(e.isError).toBe(true);
    expect(e.content[0].text).toContain('在籍期間');

    // The screen's route: sign-in, methods and the exact shape.
    expect(
      (await call<Http>({
        action: 'writingChat',
        url: `${ORIGIN}/api/private/writing-chat/${draftId}/own`,
      }))!.status,
    ).toBe(401);
    const put = await ownRoute(users.r, draftId, { method: 'PUT', body: {} });
    expect(put!.status).toBe(405);
    expect(put!.headers.allow).toBe('GET, POST');
    expect((await ownRoute(users.r, draftId, { query: '?x=1' }))!.status).toBe(404);
    expect(
      (await ownRoute(users.r, draftId, {
        method: 'POST',
        body: { parentId: null, prompt: '架空', extra: 1 },
      }))!.status,
    ).toBe(422);
    expect(
      (await call<Http>({
        action: 'writingChat',
        url: `${ORIGIN}/api/private/writing-chat/${draftId}/own/x/y`,
        headers: browser(users.r),
      }))!.status,
    ).toBe(404);
  });
});
