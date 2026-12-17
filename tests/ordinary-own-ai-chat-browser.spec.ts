import AxeBuilder from '@axe-core/playwright';
import { expectBody, bodyValue } from './helpers/body-editor';
import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { createProfileOnAccount } from './helpers/profile';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { test, expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test';

// AI と話して書く を自分の AI で（DECISIONS 2026-12-09「重い生成は利用者自身の AI」）。
// 学生が「自分の AI をつなぐ」→ 道具のカード → 接続を許可 → 自分の AI が MCP の add_writing_turn で会話と提案を足すと、
// 開いている画面に再読み込みなしで出て、受け入れる／戻すを選べる。自分の AI はこの spec が MCP の手順で演じる（架空の文だけ）。
const ORIGIN = 'https://127.0.0.1:8790';
const REDIRECT = 'http://127.0.0.1:33418/callback';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;
const SHOTS = process.env.AI_SHOTS;
const b64 = (buf: Buffer) => buf.toString('base64url');
async function shot(page: Page, info: TestInfo, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}-${info.project.name}.png` });
}

async function register(page: Page, info: TestInfo) {
  const actor = `fictional-own-ai-${info.project.name}-${Date.now().toString(36)}`;
  await page.route(provider, async (route) => {
    const url = new URL(route.request().url());
    const state = url.searchParams.get('state')!;
    const nonce = url.searchParams.get('nonce')!;
    expect(
      (
        await page.request.get('/__control/token?' + new URLSearchParams({ state, nonce, actor }))
      ).status(),
    ).toBe(200);
    await fulfillGoogleFormPost(route, ORIGIN, { state, code: state });
  });
  await page.goto('/signup');
  await page.getByLabel('入学', { exact: true }).selectOption('2026');
  await page.getByLabel('卒業予定', { exact: true }).selectOption('2028');
  await page.getByRole('button', { name: '学校Googleで登録', exact: true }).click();
  await expect(page).toHaveURL(ORIGIN + '/account');
  await page.unroute(provider);
  await createProfileOnAccount(page, '架空の自分の AI の書き手');
}
const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** 自分の AI の側：動的登録と PKCE の許可の依頼（MCP のクライアントがするとおり）。 */
async function startAgent(agent: APIRequestContext, clientName: string) {
  const registered = await agent.post('/api/oauth/register', {
    data: { client_name: clientName, redirect_uris: [REDIRECT] },
  });
  expect(registered.status()).toBe(201);
  const clientId = (await registered.json()).client_id as string;
  const verifier = b64(randomBytes(32));
  const authorize =
    '/api/oauth/authorize?' +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: b64(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      state: 'fictional-state',
      scope: 'drafts',
      resource: ORIGIN + '/api/mcp',
    });
  return { clientId, verifier, authorize };
}
async function mcp(agent: APIRequestContext, token: string, name: string, args: object) {
  const response = await agent.post('/api/mcp', {
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(response.status()).toBe(200);
  const result = (await response.json()).result;
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result as { content: { text: string }[]; structuredContent: Record<string, any> };
}

test('a student connects their own AI from the chat, talks with it, and the article grows on the open screen', async ({
  page,
  context,
  playwright,
}, info) => {
  test.setTimeout(240000);
  const mobile = info.project.name.includes('mobile');
  const agent = await playwright.request.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
  // The tool's own add screen opens in a new tab; the fixture does not leave for the real site.
  await context.route(/^https:\/\/(claude\.ai|chatgpt\.com)\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<p>fictional tool</p>' }),
  );
  await register(page, info);
  const clicks = { hub: 0 };
  const click = async (target: ReturnType<Page['getByRole']>) => {
    clicks.hub++;
    await target.click();
  };

  // 1. Before connecting: Hub の AI is the default (DECISIONS 2026-12-17); 自分の AI をつなぐ stays one press away.
  await page.goto('/drafts?start=chat');
  const chat = page.getByRole('region', { name: 'AI との会話' });
  const own = chat.getByRole('button', { name: /^自分の AI をつなぐ/ }).last();
  await expect(own).toBeVisible();
  await expect(page.getByLabel('AI への返事', { exact: true })).toBeVisible();
  expect(await noHorizontalScroll(page)).toBe(true);
  await shot(page, info, '01-before-connect');

  // 2. 自分の AI をつなぐ → one card per tool → Claude: copy the URL and open its add screen in one press.
  await click(own);
  const dialog = page.getByRole('dialog', { name: '自分の AI をつなぐ' });
  await expect(dialog).toBeVisible();
  for (const name of ['Claude', 'ChatGPT', 'Claude Code', 'Codex', 'Antigravity CLI', 'その他'])
    await expect(
      dialog.locator('.own-ai-tool-name', { hasText: new RegExp(`^${name}$`) }),
    ).toHaveCount(1);
  const claudeCard = dialog.locator('.own-ai-tool', { hasText: 'claude.ai・デスクトップ' });
  const [tab] = await Promise.all([
    context.waitForEvent('page'),
    click(claudeCard.getByRole('link', { name: /URL をコピーして開く/ })),
  ]);
  expect(tab.url()).toBe('https://claude.ai/customize/connectors');
  await tab.close();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ORIGIN + '/api/mcp');
  await expect(claudeCard).toContainText('次に：');
  if (!mobile) await shot(page, info, '02-connect-dialog');

  // 3. The AI app asks for permission (as Claude does after the URL is pasted); the student allows it in a tab.
  const { clientId, verifier, authorize } = await startAgent(agent, 'Claude');
  const consentTab = await context.newPage();
  let callback: URL | null = null;
  await consentTab.route(REDIRECT + '**', async (route) => {
    callback = new URL(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>fictional agent</p>' });
  });
  await consentTab.goto(authorize);
  await expect(consentTab.locator('.agent-consent')).toContainText(
    '「AI と話して書く」の会話を読む・足す',
  );
  await consentTab.getByRole('button', { name: '接続を許可する', exact: true }).click();
  await expect.poll(() => callback?.searchParams.get('code') ?? null).not.toBeNull();
  await consentTab.close();
  const tokenResponse = await agent.post('/api/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      code: callback!.searchParams.get('code')!,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: ORIGIN + '/api/mcp',
    },
  });
  expect(tokenResponse.status()).toBe(200);
  const token = (await tokenResponse.json()).access_token as string;

  // 4. Without reloading, the dialog sees the new connection and offers to start with it.
  await expect(
    dialog.getByRole('status').filter({ hasText: 'Claude がつながりました' }),
  ).toBeVisible({
    timeout: 10000,
  });
  await shot(page, info, '03-just-connected');
  await click(dialog.getByRole('button', { name: 'この AI で書き始める' }));
  await expect(dialog).toBeHidden();
  await expect(chat.locator('.chat-who')).toHaveText('Claude');
  const start = chat.getByRole('link', { name: /Claude で開く/ });
  await expect(start).toBeVisible({ timeout: 10000 });
  const href = new URL((await start.getAttribute('href'))!);
  expect(href.origin + href.pathname).toBe('https://claude.ai/new');
  const draftId = /セッション ([0-9a-f-]{36}) /.exec(href.searchParams.get('q')!)![1];
  // The line to paste (the same one Claude gets filled in) is on screen, with a copy button.
  const line = `Kobe Student Hub の書くセッション ${draftId} を待ち受けて`;
  await expect(chat.locator('.chat-own-line code')).toHaveText(line);
  expect(await noHorizontalScroll(page)).toBe(true);
  if (process.env.AI_CHAT_MEASURE)
    console.log(
      `MEASURE own-ai ${info.project.name} ${JSON.stringify({ hubClicks: clicks.hub, copies: 0, pastes: 1 })}`,
    );

  // 5. The AI (in Claude) talks with the student and sends the round trip with a proposal through MCP.
  const guide = await mcp(agent, token, 'get_writing_guide', {});
  expect(guide.content[0].text).toContain('聞き役');
  await mcp(agent, token, 'add_writing_turn', {
    draft_id: draftId,
    prompt: '架空のパズルゲームを Godot で作りました。',
    reply: '作ってみて、いちばん詰まったのはどこですか？',
    title: 'Godot で架空のパズルを作った',
    tags: ['Godot'],
    sections: [{ heading: '作ったもの', body: 'Godot で架空のパズルゲームを作りました。' }],
  });
  // The open screen shows it within seconds, marked as the student's own AI, with the change to keep or undo.
  await expect(chat).toContainText('いちばん詰まったのはどこですか', { timeout: 10000 });
  const ownMessage = chat.locator('.chat-msg--own').last();
  await expect(ownMessage.locator('.chat-speaker')).toHaveText('Claude');
  if (mobile) await page.getByRole('button', { name: /^記事/ }).click();
  const review = page.getByRole('region', { name: 'Claude の提案' });
  await expect(review).toBeVisible();
  await expect(review.getByRole('list', { name: '本文の変更' })).toContainText(
    '架空のパズルゲーム',
  );
  await expect(page.getByLabel('タイトル', { exact: true })).toHaveValue(
    'Godot で架空のパズルを作った',
  );
  const body = page.getByLabel('Markdown本文', { exact: true });
  await expectBody(body, /## 作ったもの/);
  await click(review.getByRole('button', { name: '受け入れる' }));
  await expect(review).toHaveCount(0);
  if (mobile) await page.getByRole('button', { name: '会話', exact: true }).click();

  // 6. A second turn: the student undoes this proposal on screen; the conversation keeps it.
  // It arrives while the student is typing (PC), so it waits until they stop instead of overwriting.
  const title = page.getByLabel('タイトル', { exact: true });
  if (!mobile) {
    await title.focus();
    await title.press('End');
    await title.press('Space');
    await title.press('Backspace');
  }
  await mcp(agent, token, 'add_writing_turn', {
    draft_id: draftId,
    prompt: '回転の判定でずれました。',
    reply: 'どう直しましたか？',
    sections: [{ heading: '詰まったところ', body: '回転の判定でずれました。' }],
  });
  await expect(chat).toContainText('どう直しましたか', { timeout: 10000 });
  if (!mobile) {
    await expect(review).toHaveCount(0);
    for (let i = 0; i < 4; i += 1) {
      await title.press('Space');
      await title.press('Backspace');
      await page.waitForTimeout(600);
    }
    await expect(review).toHaveCount(0);
    await expect(review).toBeVisible({ timeout: 10000 });
  }
  if (!mobile) await shot(page, info, '04-talking-with-own-ai');
  if (mobile) {
    await shot(page, info, '04-talking-with-own-ai');
    await page.getByRole('button', { name: /^記事/ }).click();
  }
  await click(review.getByRole('button', { name: '戻す' }));
  expect(await bodyValue(body)).not.toContain('## 詰まったところ');
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });

  // 7. Reopening the draft brings the conversation back without applying the proposals again.
  await page.goto(`/drafts?chat=${draftId}`);
  await expect(chat.locator('.chat-msg--me')).toHaveCount(2, { timeout: 15000 });
  await expect(chat.locator('.chat-who')).toHaveText('Claude');
  await expect(page.getByRole('region', { name: 'Claude の提案' })).toHaveCount(0);

  // 8. A proposal sent while the screen was closed shows up as a change to review when it opens.
  await page.goto('/drafts');
  await mcp(agent, token, 'add_writing_turn', {
    draft_id: draftId,
    prompt: '回転の中心を直したら直りました。',
    reply: 'よければ右の記事を読み直してください。',
    sections: [{ heading: 'どう直したか', body: '回転の中心を直したら直りました。' }],
  });
  await page.goto(`/drafts?chat=${draftId}`);
  await expect(chat).toContainText('よければ右の記事を読み直してください', { timeout: 15000 });
  if (mobile) await page.getByRole('button', { name: /^記事/ }).click();
  await expect(page.getByRole('region', { name: 'Claude の提案' })).toBeVisible({ timeout: 15000 });
  await expectBody(body, /## どう直したか/);
  if (mobile) await page.getByRole('button', { name: '会話', exact: true }).click();

  const axe = await new AxeBuilder({ page }).include('.chat-pane').analyze();
  expect(axe.violations).toEqual([]);
  expect(await noHorizontalScroll(page)).toBe(true);

  // 9. 待ち受け (DECISIONS 2026-12-17): the student pastes the line into their AI, which waits on the session.
  //    The screen shows it waiting; a request typed on screen reaches the AI, and its answer comes back.
  const who = chat.locator('.chat-who');
  await expect(who).toHaveAttribute('data-state', 'idle');
  await chat.getByRole('button', { name: '再開の 1 行をコピー' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(line);
  const waiting = mcp(agent, token, 'wait_for_writing_request', { draft_id: draftId });
  await expect(who).toHaveAttribute('data-state', 'waiting', { timeout: 10000 });
  await expect(chat.locator('.chat-own-line')).toHaveCount(0);
  const field = page.getByLabel('AI への返事', { exact: true });
  await field.fill('架空の頼み：遊び方の節を足してください。');
  await field.press('Enter');
  await expect(chat.locator('.chat-msg--pending')).toContainText('遊び方の節', {
    timeout: 10000,
  });
  const got = (await waiting).structuredContent;
  expect(got.request.prompt).toBe('架空の頼み：遊び方の節を足してください。');
  await expect(chat.locator('.chat-msg--wait')).toBeVisible({ timeout: 10000 });
  await shot(page, info, '05-own-ai-answering');
  await mcp(agent, token, 'add_writing_turn', {
    draft_id: draftId,
    request_id: got.request.id,
    reply: '遊び方の節を足しました。',
    sections: [{ heading: '遊び方', body: '架空のピースを回して揃えます。' }],
  });
  await expect(chat).toContainText('遊び方の節を足しました。', { timeout: 10000 });
  await expect(chat.locator('.chat-msg--pending')).toHaveCount(0);
  if (mobile) await page.getByRole('button', { name: /^記事/ }).click();
  await expect(page.getByRole('region', { name: 'Claude の提案' })).toBeVisible({
    timeout: 15000,
  });
  await expectBody(body, /## 遊び方/);
  if (mobile) await page.getByRole('button', { name: '会話', exact: true }).click();

  // 10. The AI stops waiting (closed, or another device): the screen says so and shows the line to resume.
  //     A request sent meanwhile is kept, and can go to the Hub AI instead.
  await expect(who).toHaveAttribute('data-state', 'away', { timeout: 45000 });
  await expect(who).toContainText('切れています');
  await expect(chat.locator('.chat-own-line code')).toHaveText(line);
  await field.fill('架空の頼み：まとめを書いてください。');
  await field.press('Enter');
  await expect(chat.locator('.chat-msg--pending')).toContainText('まとめ');
  await expect(field).toBeDisabled();
  await shot(page, info, '06-own-ai-away');
  const axeAway = await new AxeBuilder({ page }).include('.chat-pane').analyze();
  expect(axeAway.violations).toEqual([]);
  expect(await noHorizontalScroll(page)).toBe(true);
  await chat.getByRole('button', { name: 'Hub の AI に頼む' }).click();
  await expect(who).toHaveText('Hub の AI');
  await expect(chat.locator('.chat-msg--pending')).toHaveCount(0);
  await expect(chat.locator('.chat-msg--ai').last().locator('.chat-speaker')).toHaveText(
    'Hub の AI',
    { timeout: 20000 },
  );
  // The AI resumes with the same line: the screen goes back to it, and the handed-over request is not sent again.
  const resumed = mcp(agent, token, 'wait_for_writing_request', { draft_id: draftId });
  await expect(who).toHaveAttribute('data-state', 'waiting', { timeout: 15000 });
  await expect(who).toContainText('Claude');
  expect((await resumed).structuredContent.request).toBeNull();
  await agent.dispose();
});
