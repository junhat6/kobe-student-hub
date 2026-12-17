import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { createProfileOnAccount } from './helpers/profile';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';

// AI と話して書くのキャンバス（DECISIONS 2026-12-10）。fixture の AI は決まった架空の文を返す（tests/fixtures/fictional-ai.ts）。
// 会話の木と記事が 1 枚に並び、選んだカードから枝が伸び、記事へ線が引かれ、全画面と Esc で行き来でき、
// 動かした位置を下書きごとに覚えることを確かめる。PC だけ（スマホは会話と記事の 2 枚のまま）。
const ORIGIN = 'https://127.0.0.1:8790';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;
const SHOTS = process.env.AI_SHOTS;
async function shot(page: Page, info: TestInfo, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}-${info.project.name}.png` });
}

async function register(page: Page, info: TestInfo) {
  const actor = `fictional-canvas-${info.project.name}-${Date.now().toString(36)}`;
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
  await createProfileOnAccount(page, '架空のキャンバスの書き手');
}
async function startChat(page: Page) {
  await page.getByRole('button', { name: '書く' }).click();
  await page.getByRole('menuitem').first().click();
  const chat = page.getByRole('region', { name: 'AI との会話' });
  // Hub の AI が既定（DECISIONS 2026-12-17）：開けばすぐ入力欄から話せる。
  await expect(page.getByLabel('AI への返事', { exact: true })).toBeVisible();
  return chat;
}
async function answer(page: Page, words: string) {
  await page.getByLabel('AI への返事', { exact: true }).fill(words);
  await page.getByLabel('AI への返事', { exact: true }).press('Enter');
}

test('the conversation tree and the article lie on one canvas: branch, lines, full screen and back', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const mobile = info.project.name.includes('mobile');
  const csp: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy/.test(m.text()))
      csp.push(m.text().slice(0, 160));
  });
  await register(page, info);
  let draftId = '';
  page.on('request', (r) => {
    const m = /\/api\/private\/writing-chat\/([0-9a-f-]{36})$/.exec(new URL(r.url()).pathname);
    if (m && r.method() === 'POST') draftId = m[1];
  });
  const chat = await startChat(page);
  await answer(page, '架空の 2D アクションゲームを Unity で作りました');
  await expect(chat).toContainText('いちばん詰まったのはどこですか', { timeout: 15000 });
  if (mobile) {
    // Phones keep the two panes; the canvas is for PCs.
    await expect(page.getByRole('group', { name: '見方' })).toBeHidden();
    return;
  }
  await answer(page, '壁に張り付いて落ちてこなくなった');
  await expect(chat).toContainText('どうやって直しましたか', { timeout: 15000 });

  // 1. The canvas: two turn cards and the article card, one line between the turns, lines to the article.
  const views = page.getByRole('group', { name: '見方' });
  await views.getByRole('button', { name: 'キャンバス' }).click();
  const canvas = page.getByRole('region', { name: '会話と記事のキャンバス' });
  await expect(canvas).toBeVisible();
  await expect(chat).toBeHidden();
  const cards = canvas.locator('.canvas-turn');
  await expect(cards).toHaveCount(2);
  await expect(canvas.locator('.canvas-article')).toContainText('## 作ったもの');
  await expect(canvas.locator('.canvas-article')).toContainText('## 詰まったところ');
  await expect(canvas.locator('.react-flow__edge')).toHaveCount(3);
  await expect(canvas.locator('.canvas-turn').first()).toContainText('Hub の AI');
  await shot(page, info, '10-canvas');

  // 2. A heading of the article leads back to the turn that proposed it.
  await canvas.getByRole('button', { name: '「作ったもの」を提案した会話へ' }).click();
  await expect(cards.first()).toHaveAttribute('data-selected', 'true');
  await expect(canvas.locator('.canvas-edge--lit')).toHaveCount(1);

  // 3. A branch grows from the first card: the second answer stays, the new one is its sibling.
  await canvas
    .getByLabel('選んだカードの続きを Hub の AI に聞く')
    .fill('別の切り口で、作った理由から話したい');
  await canvas.getByLabel('選んだカードの続きを Hub の AI に聞く').press('Enter');
  await expect(cards).toHaveCount(3, { timeout: 15000 });
  await expect(canvas.locator('.canvas-branch')).toHaveCount(2);
  await expect(canvas.locator('.canvas-branch').first()).toHaveText(/\/2$/);
  expect(draftId).toMatch(/^[0-9a-f-]{36}$/);
  const turns = await page.evaluate(async (id) => {
    const r = await fetch('/api/private/writing-chat/' + id, { credentials: 'same-origin' });
    return ((await r.json()) as { turns: { id: string; parentId: string | null }[] }).turns;
  }, draftId);
  expect(turns).toHaveLength(3);
  expect(turns[1].parentId).toBe(turns[0].id);
  expect(turns[2].parentId).toBe(turns[0].id);
  await shot(page, info, '11-canvas-branch');

  // 4. Double-click a card: it opens full screen; Esc goes back to the canvas.
  await cards.first().dblclick();
  const full = page.getByRole('dialog', { name: /との 1 往復/ });
  await expect(full).toBeVisible();
  await expect(full).toContainText('架空の 2D アクションゲームを Unity で作りました');
  await expect(full.getByRole('region', { name: '記事への提案' })).toContainText('## 作ったもの');
  await shot(page, info, '12-card-full');
  await page.keyboard.press('Escape');
  await expect(full).toBeHidden();
  await expect(canvas).toBeVisible();

  // 5. The article full screen is the editor itself; Esc comes back to the canvas.
  await canvas.locator('.canvas-article').dblclick();
  await expect(canvas).toBeHidden();
  const title = page.getByLabel('タイトル', { exact: true });
  await expect(title).toBeVisible();
  await expect(page.getByRole('button', { name: 'キャンバスに戻る' })).toBeVisible();
  await page.locator('.editor-main-heading h2').click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: '会話と記事のキャンバス' })).toBeVisible();

  // 6. A moved card stays where it was put, for this draft (saved on the server, nothing in the browser).
  const layoutSaved = page.waitForResponse(
    (r) => r.url().endsWith('/layout') && r.request().method() === 'PUT',
  );
  const box = (await cards.first().boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + 30, box.y + 160, { steps: 8 });
  await page.mouse.up();
  expect((await layoutSaved).status()).toBe(200);
  const layout = await page.evaluate(async (id) => {
    const r = await fetch(`/api/private/writing-chat/${id}/layout`, { credentials: 'same-origin' });
    return (await r.json()) as { positions: Record<string, [number, number]> };
  }, draftId);
  expect(Object.keys(layout.positions)).toEqual([turns[0].id]);
  expect(await page.evaluate(() => sessionStorage.length + localStorage.length)).toBe(0);

  // 7. Back to the two panes: the conversation shows the branch just grown.
  await views.getByRole('button', { name: '会話と記事' }).click();
  await expect(chat).toBeVisible();
  await expect(chat).toContainText('別の切り口で、作った理由から話したい');

  const axe = await new AxeBuilder({ page }).include('.chat-views').analyze();
  expect(axe.violations).toEqual([]);
  expect(csp).toEqual([]);
});

test('a title is proposed from the conversation when the article has none', async ({
  page,
}, info) => {
  test.skip(info.project.name.includes('mobile'), 'same screen on phones');
  test.setTimeout(90000);
  await register(page, info);
  const chat = await startChat(page);
  await answer(page, '架空の 2D アクションゲームを Unity で作りました');
  await expect(chat).toContainText('いちばん詰まったのはどこですか', { timeout: 15000 });
  const title = page.getByLabel('タイトル', { exact: true });
  await expect(title).toHaveValue('Unity で 2D アクションを作って、壁に張り付く問題を直した');
  // The AI's title came in; with the title emptied, ideas are offered from the article.
  await title.fill('');
  const ideas = page.getByRole('group', { name: '題の案' });
  await ideas.getByRole('button', { name: '題の案を出す' }).click();
  await ideas
    .getByRole('button', { name: '摩擦 0 のマテリアルで壁の引っかかりを解消する' })
    .click();
  await expect(title).toHaveValue('摩擦 0 のマテリアルで壁の引っかかりを解消する');
  await expect(ideas).toHaveCount(0);
  // The badge says it is saving while autosave waits, then saved (not 「未保存」).
  await expect(page.locator('.editor-save-state')).toHaveText(/保存中…|保存済み/);
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
});

test('a hundred cards stay light: the canvas code loads only when opened, off-screen cards are not drawn', async ({
  page,
}, info) => {
  test.skip(info.project.name.includes('mobile'), 'the canvas is for PCs');
  test.setTimeout(120000);
  await register(page, info);
  let draftId = '';
  page.on('request', (r) => {
    const m = /\/api\/private\/writing-chat\/([0-9a-f-]{36})$/.exec(new URL(r.url()).pathname);
    if (m && r.method() === 'POST') draftId = m[1];
  });
  const chat = await startChat(page);
  await answer(page, '架空の 2D アクションゲームを Unity で作りました');
  await expect(chat).toContainText('いちばん詰まったのはどこですか', { timeout: 15000 });
  // A made-up conversation of 100 turns (the limit per draft): a trunk with a branch every 5 turns.
  const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
  const turns = Array.from({ length: 100 }, (_, i) => ({
    id: uuid(i + 1),
    parentId: i === 0 ? null : i % 5 === 0 ? uuid(i - 1) : uuid(i),
    prompt: `架空の発言 ${i + 1}。`.repeat(3),
    reply: `架空の返事 ${i + 1}。次は何を聞きましょう？`,
    edits:
      i % 10 === 0
        ? { title: '', tags: [], sections: [{ heading: `節 ${i}`, body: '架空の本文。' }] }
        : { title: '', tags: [], sections: [] },
    createdAt: 1800000000000 + i,
    speaker: i % 2 ? 'own' : 'hub',
    agent: i % 2 ? 'Claude Code' : null,
  }));
  await page.route(/\/api\/private\/writing-chat\/[0-9a-f-]{36}(\?since=\d+)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const since = new URL(route.request().url()).searchParams.get('since');
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ turns: since ? [] : turns }),
    });
  });
  const scripts: string[] = [];
  page.on('request', (r) => {
    if (r.resourceType() === 'script') scripts.push(new URL(r.url()).pathname);
  });
  await page.goto('/drafts?chat=' + draftId);
  await expect(page.getByRole('region', { name: 'AI との会話' })).toContainText('架空の返事 100', {
    timeout: 15000,
  });
  const before = scripts.length;
  const started = Date.now();
  await page
    .getByRole('group', { name: '見方' })
    .getByRole('button', { name: 'キャンバス' })
    .click();
  const canvas = page.getByRole('region', { name: '会話と記事のキャンバス' });
  await expect(canvas.locator('.canvas-turn').first()).toBeVisible({ timeout: 15000 });
  const opened = Date.now() - started;
  // The canvas chunk came only now.
  expect(scripts.length).toBeGreaterThan(before);
  // Only cards on screen are in the DOM.
  const drawn = await canvas.locator('.canvas-turn').count();
  expect(drawn).toBeGreaterThan(0);
  expect(drawn).toBeLessThan(100);
  // Fit the whole tree, then pan: frames keep coming (no long freeze).
  await canvas.getByRole('button', { name: '全体を見る' }).click();
  await shot(page, info, '13-canvas-100');
  const box = (await canvas.boundingBox())!;
  const frames = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let n = 0;
        const start = performance.now();
        const tick = () => {
          n++;
          if (performance.now() - start < 1000) requestAnimationFrame(tick);
          else resolve(n);
        };
        requestAnimationFrame(tick);
      }),
  );
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 400, box.y + 120, { steps: 20 });
  await page.mouse.up();
  console.log(`canvas 100 cards: opened ${opened} ms, drawn ${drawn}, ${frames} frames/s idle`);
  expect(opened).toBeLessThan(5000);
  expect(frames).toBeGreaterThan(20);
});
