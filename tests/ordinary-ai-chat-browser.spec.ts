import { expectBody, bodyValue } from './helpers/body-editor';
import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { createProfileOnAccount } from './helpers/profile';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';

// AI と話して書く（DECISIONS 2026-12-09）。fixture の AI は決まった架空の文を返す（tests/fixtures/fictional-ai.ts）。
// 白紙から公開まで 1 画面で通ることと、操作の数（AI_CHAT_MEASURE=1 のとき標準出力に出す）を確かめる。
const ORIGIN = 'https://127.0.0.1:8790';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;
const SHOTS = process.env.AI_SHOTS;
async function shot(page: Page, info: TestInfo, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}-${info.project.name}.png` });
}

async function register(page: Page, info: TestInfo) {
  const actor = `fictional-chat-${info.project.name}-${Date.now().toString(36)}`;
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
  await createProfileOnAccount(page, '架空の会話の書き手');
}
const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const storageEmpty = (page: Page) =>
  page.evaluate(() => window.sessionStorage.length === 0 && window.localStorage.length === 0);

test('a student talks with the AI, the article grows beside it, and it is published from the same screen', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(120000);
  const mobile = info.project.name.includes('mobile');
  await register(page, info);
  const sent: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() !== 'GET' && /^\/api\/private\/(writing-chat|drafts)/.test(path))
      sent.push(r.method() + ' ' + path.replace(/[0-9a-f-]{36}/, ':id'));
  });
  const actions = { clicks: 0, keys: 0, typed: 0 };
  const click = async (target: ReturnType<Page['getByRole']>) => {
    actions.clicks++;
    await target.click();
  };
  const answer = async (words: string) => {
    actions.typed++;
    actions.keys++;
    await page.getByLabel('AI への返事', { exact: true }).fill(words);
    await page.getByLabel('AI への返事', { exact: true }).press('Enter');
  };
  const started = Date.now();

  // 1. The entry: 書く → 「AI と話して書く」 comes first.
  await click(page.getByRole('button', { name: '書く' }));
  const items = page.getByRole('menuitem');
  await expect(items.first()).toContainText('AI と話して書く');
  await click(items.first());
  const chat = page.getByRole('region', { name: 'AI との会話' });
  await expect(chat).toBeVisible();
  // Hub の AI が既定（DECISIONS 2026-12-17）：選ばずに入力欄から話せる。自分の AI はつなぐボタンから。
  await expect(chat.getByRole('button', { name: '自分の AI をつなぐ' })).toBeVisible();
  await expect(page.getByLabel('AI への返事', { exact: true })).toBeEnabled();
  await expect(chat).toContainText('何を作りましたか');
  // The session is not made yet: the address says 「new」 and nothing was sent.
  await expect(page).toHaveURL(/\/drafts\?chat=new$/);
  // Opening the screen alone sends nothing and makes no draft.
  expect(sent).toEqual([]);
  expect(await noHorizontalScroll(page)).toBe(true);
  await shot(page, info, '01-chat-start');

  // 2. First answer: the draft is made, the AI asks one question, the article starts.
  await answer('架空の 2D アクションゲームを Unity で作りました');
  await expect(chat).toContainText('いちばん詰まったのはどこですか', { timeout: 15000 });
  expect(sent).toEqual(['POST /api/private/drafts', 'POST /api/private/writing-chat/:id']);
  const lastAi = chat.locator('.chat-msg--ai').last();
  await expect(lastAi).not.toContainText('？.*？');
  if (mobile) {
    await expect(page.getByRole('button', { name: /記事/ }).locator('.chat-tab-dot')).toBeVisible();
    await click(page.getByRole('button', { name: /^記事/ }));
  }
  const title = page.getByLabel('タイトル', { exact: true });
  await expect(title).toHaveValue('Unity で 2D アクションを作って、壁に張り付く問題を直した');
  const body = page.getByLabel('Markdown本文', { exact: true });
  await expectBody(body, /## 作ったもの/);
  await expect(page.getByRole('group', { name: 'タグ' })).toContainText('Unity');
  const review = page.getByRole('region', { name: 'AI が直した所' });
  await expect(review).toBeVisible();
  await expect(review.getByRole('list', { name: '本文の変更' })).toContainText('Unity で 2D');
  await shot(page, info, '02-article-grows');
  if (mobile) await click(page.getByRole('button', { name: '会話', exact: true }));

  // 3. Second answer, then 別の答え: both answers stay and can be switched.
  await answer('壁に張り付いて落ちてこなくなった');
  await expect(chat).toContainText('どうやって直しましたか', { timeout: 15000 });
  await click(chat.getByRole('button', { name: '別の答え' }));
  await expect(chat.getByRole('navigation', { name: '同じ指示への答え' })).toContainText('2/2', {
    timeout: 15000,
  });
  await expect(chat).toContainText('（言い方を変えると）');
  await click(chat.getByRole('button', { name: '前の答え' }));
  await expect(chat.getByRole('navigation', { name: '同じ指示への答え' })).toContainText('1/2');
  await click(chat.getByRole('button', { name: '次の答え' }));
  // The regenerated answer replaced the first one's change instead of adding the section twice.
  if (mobile) await click(page.getByRole('button', { name: /^記事/ }));
  expect((await bodyValue(body)).match(/## 詰まったところ/g)).toHaveLength(1);
  if (mobile) await click(page.getByRole('button', { name: '会話', exact: true }));

  // 4. Third answer, undo it, answer again and keep it.
  await answer('摩擦 0 の PhysicsMaterial2D を壁にだけ付けたら直った');
  await expect(chat).toContainText('よければ公開できます', { timeout: 15000 });
  if (mobile) await click(page.getByRole('button', { name: /^記事/ }));
  await expectBody(body, /## どう直したか/);
  await click(review.getByRole('button', { name: '戻す' }));
  await expect(review).toHaveCount(0);
  expect(await bodyValue(body)).not.toContain('## どう直したか');
  if (mobile) await click(page.getByRole('button', { name: '会話', exact: true }));
  await answer('摩擦 0 の PhysicsMaterial2D を壁にだけ付けたら直った');
  await expect(chat.locator('.chat-msg--ai').last()).toContainText('公開できます', {
    timeout: 15000,
  });
  if (mobile) await click(page.getByRole('button', { name: /^記事/ }));
  await click(review.getByRole('button', { name: '受け入れる' }));
  await expect(review).toHaveCount(0);
  await expectBody(body, /## どう直したか/);
  await shot(page, info, '03-article-ready');

  // 5. Full screen each way (phones switch with the tabs instead).
  if (!mobile) {
    await click(chat.getByRole('button', { name: '会話を全画面にする' }));
    await expect(body).toBeHidden();
    await click(chat.getByRole('button', { name: '会話を元の幅に戻す' }));
    await click(page.getByRole('button', { name: '記事を全画面にする' }));
    await expect(chat).toBeHidden();
    await click(page.getByRole('button', { name: '記事を元の幅に戻す' }));
    await expect(chat).toBeVisible();
  }

  // 6. Publish from the same screen. The tags the conversation gathered are already in.
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
  const pathBefore = new URL(page.url()).pathname;
  await click(
    page.locator('.editor-main-heading').getByRole('button', { name: '公開する', exact: true }),
  );
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  await expect(composer).toBeVisible();
  await expect(
    composer
      .getByRole('group', { name: 'AI の利用', exact: true })
      .getByRole('radio', { name: /^AI が生成/ }),
  ).toBeChecked();
  await expect(composer).toContainText('Unity');
  await shot(page, info, '04-publish');
  actions.clicks++;
  await composer.getByRole('checkbox').check();
  await click(composer.getByRole('button', { name: '確認した保存済み版を公開', exact: true }));
  const open = composer.getByRole('link', { name: 'ログインなしの読者画面を開く' });
  await expect(open).toBeVisible({ timeout: 15000 });
  expect(new URL(page.url()).pathname).toBe(pathBefore);
  const seconds = Math.round((Date.now() - started) / 1000);

  const reader = await (
    await browser.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true })
  ).newPage();
  await reader.goto((await open.getAttribute('href'))!);
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText(
    'Unity で 2D アクションを作って、壁に張り付く問題を直した',
  );
  await expect(reader.locator('.ai-disclosure-mark')).toBeVisible();
  await reader.context().close();

  // 7. Coming back to the draft brings the conversation back, with both answers to message 2.
  // The undone answer stays in the conversation (only the article went back), so 4 messages.
  await page.goto('/drafts');
  await page.getByRole('button', { name: /Unity で 2D アクションを作って/ }).click();
  await page.getByRole('button', { name: 'AI と話す' }).click();
  await expect(chat.locator('.chat-msg--me')).toHaveCount(4);
  await expect(chat.getByRole('navigation', { name: '同じ指示への答え' })).toHaveCount(1);

  const axe = await new AxeBuilder({ page }).include('.chat-pane').analyze();
  expect(axe.violations).toEqual([]);
  expect(await noHorizontalScroll(page)).toBe(true);
  expect(await storageEmpty(page)).toBe(true);
  if (process.env.AI_CHAT_MEASURE)
    console.log(
      `MEASURE chat ${info.project.name} ${JSON.stringify({ ...actions, seconds, pages: 1 })}`,
    );
});

test('when the day is used up, the chat says so and the article stays writable by hand', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  await register(page, info);
  await page.route('**/api/private/writing-chat/*', async (route) => {
    if (route.request().method() === 'POST')
      await route.fulfill({ status: 409, json: { error: 'ai_limit' } });
    else await route.continue();
  });
  await page.goto('/drafts?start=chat');
  const chat = page.getByRole('region', { name: 'AI との会話' });
  await page.getByLabel('AI への返事', { exact: true }).fill('架空のゲームを作った');
  await page.getByLabel('AI への返事', { exact: true }).press('Enter');
  await expect(chat.getByRole('alert')).toContainText(
    '今日の AI はここまでです。午前 9 時からまた話せます。',
  );
  // 上限に達したら、自分の AI をつなぐ道へ案内する。
  await chat.getByRole('alert').getByRole('button', { name: '自分の AI をつなぐ' }).click();
  await expect(page.getByRole('dialog', { name: '自分の AI をつなぐ' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '閉じる' }).click();
  await expect(page.getByLabel('AI への返事', { exact: true })).toBeDisabled();
  if (info.project.name.includes('mobile'))
    await page.getByRole('button', { name: /^記事/ }).click();
  await page.getByLabel('タイトル', { exact: true }).fill('自分で書く架空の題');
  await expect(page.getByLabel('タイトル', { exact: true })).toHaveValue('自分で書く架空の題');
  await shot(page, info, '05-limit');
});

test('「/AI にここを直してもらう」 and 「/AI に続きを聞いてもらう」 in the body send to the chat beside it', async ({
  page,
}, info) => {
  test.setTimeout(90000);
  const mobile = info.project.name.includes('mobile');
  await register(page, info);
  await page.goto('/drafts');
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  const body = page.getByLabel('Markdown本文', { exact: true });
  await body.click();
  await page.keyboard.type('## 作ったもの\n\nUnity で架空のゲームを作った\n');
  await page.keyboard.type('/なおす');
  const list = page.getByRole('listbox', { name: '入れるもの' });
  await expect(list.getByRole('option')).toHaveText(['AI にここを直してもらうAI']);
  await page.keyboard.press('Enter');
  const chat = page.getByRole('region', { name: 'AI との会話' });
  await expect(chat).toBeVisible();
  await expect(chat.locator('.chat-msg--me').first()).toContainText(
    '「作ったもの」の節の、次の所を',
  );
  await expect(chat.locator('.chat-msg--me').first()).toContainText('Unity で架空のゲームを作った');
  // The answer comes back as a change to review, like any other chat answer.
  if (mobile) await page.getByRole('button', { name: /^記事/ }).click();
  await expect(page.getByRole('region', { name: 'AI が直した所' })).toBeVisible();
  await page.getByRole('button', { name: '受け入れる', exact: true }).click();
  await expectBody(body, /## 作ったもの\n\nUnity で 2D のアクションゲームを作りました。/);
  await body.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/つづき');
  await page.keyboard.press('Enter');
  await expect(chat.locator('.chat-msg--me')).toHaveCount(2);
  await expect(chat.locator('.chat-msg--me').nth(1)).toContainText(
    '次に書くとよいことを 1 つだけ質問',
  );
  await expect(chat.locator('.chat-msg--ai').last()).toContainText('どうやって直しましたか');
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('a writing session survives leaving the page and reloading, earlier sessions open from the list, and an AI version comes back', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const mobile = info.project.name.includes('mobile');
  await register(page, info);
  const chat = page.getByRole('region', { name: 'AI との会話' });
  const said = chat.locator('.chat-msg--me');
  const body = page.getByLabel('Markdown本文', { exact: true });
  const toArticle = async () => {
    if (mobile) await page.getByRole('button', { name: /^記事/ }).click();
  };
  const toChat = async () => {
    if (mobile) await page.getByRole('button', { name: '会話', exact: true }).click();
  };
  const answer = async (words: string) => {
    await page.getByLabel('AI への返事', { exact: true }).fill(words);
    await page.getByLabel('AI への返事', { exact: true }).press('Enter');
  };
  const writeMenu = async () => {
    await page.getByRole('button', { name: '書く' }).click();
    await page.getByRole('menuitem').first().click();
  };

  // 1. A first session: the address names it once the first answer made the draft.
  await page.goto('/');
  await writeMenu();
  await expect(page).toHaveURL(/\/drafts\?chat=new$/);
  await answer('架空の横スクロールのゲームを作りました');
  await expect(chat).toContainText('いちばん詰まったのはどこですか', { timeout: 15000 });
  await expect(page).toHaveURL(/\/drafts\?chat=[0-9a-f-]{36}$/);
  const first = new URL(page.url()).searchParams.get('chat')!;
  await answer('壁にぶつかると止まってしまった');
  await expect(chat).toContainText('どうやって直しましたか', { timeout: 15000 });
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });

  // 2. Another page, then 「AI と話して書く」 again: the same session, not a blank one, with its tags.
  await page.goto('/');
  await writeMenu();
  await expect(page).toHaveURL(new RegExp(`\\?chat=${first}$`));
  await expect(said).toHaveCount(2);
  await toArticle();
  await expect(page.getByLabel('タイトル', { exact: true })).toHaveValue(
    'Unity で 2D アクションを作って、壁に張り付く問題を直した',
  );
  await expectBody(body, /## 詰まったところ/);
  await expect(page.getByRole('group', { name: 'タグ' })).toContainText('ゲーム制作');
  await shot(page, info, '06-session-back');

  // 3. A reload keeps it too (nothing is kept on the device; the server has the session).
  await page.reload();
  await expect(said).toHaveCount(2);
  expect(await storageEmpty(page)).toBe(true);

  // 4. An AI version comes back after it was undone, as a change that can be undone again.
  await toChat();
  await answer('壁の摩擦を 0 にしたら直った');
  await expect(chat).toContainText('よければ公開できます', { timeout: 15000 });
  await toArticle();
  const review = page.getByRole('region', { name: 'AI が直した所' });
  await review.getByRole('button', { name: '戻す' }).click();
  expect(await bodyValue(body)).not.toContain('## どう直したか');
  await toChat();
  await chat.locator('.chat-turn').last().getByRole('button', { name: 'この版に戻す' }).click();
  await toArticle();
  await expectBody(body, /## どう直したか/);
  await expect(review).toBeVisible();
  await toChat();

  // 5. 新しく書く starts an empty session; the list shows both and opens the earlier one.
  await chat.getByRole('button', { name: '新しく書く' }).click();
  await expect(page).toHaveURL(/\?chat=new$/);
  await expect(said).toHaveCount(0);
  // While the AI answers, the list can be read but not opened (like ＋), instead of a click that does nothing.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/private/writing-chat/*', async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.continue();
  });
  await answer('架空の天気アプリを Flutter で作った');
  await expect(said).toHaveCount(1);
  await chat.getByRole('button', { name: 'これまでの会話' }).click();
  const list = chat.getByRole('navigation', { name: 'これまでの会話' });
  await expect(list.locator('.chat-session')).toHaveCount(1, { timeout: 15000 });
  await expect(list.locator('.chat-session')).toBeDisabled();
  await chat.getByRole('button', { name: 'これまでの会話' }).click();
  await expect(list).toHaveCount(0);
  release();
  await expect(chat.locator('.chat-msg--ai').last()).toContainText('いちばん詰まった', {
    timeout: 15000,
  });
  await page.unroute('**/api/private/writing-chat/*');
  await expect(page).toHaveURL(/\?chat=[0-9a-f-]{36}$/);
  expect(new URL(page.url()).searchParams.get('chat')).not.toBe(first);
  await chat.getByRole('button', { name: 'これまでの会話' }).click();
  await expect(list.getByRole('button')).toHaveCount(2, { timeout: 15000 });
  // The fictional AI names both sessions alike; the open one is marked, the earlier one is not.
  const earlier = list.locator('.chat-session:not([aria-current])');
  await expect(earlier).toHaveCount(1);
  await expect(earlier).toContainText('Unity で 2D アクションを作って');
  await shot(page, info, '07-session-list');
  const axe = await new AxeBuilder({ page }).include('.chat-pane').analyze();
  expect(axe.violations).toEqual([]);
  expect(await noHorizontalScroll(page)).toBe(true);
  await earlier.click();
  await expect(page).toHaveURL(new RegExp(`\\?chat=${first}$`));
  await expect(said).toHaveCount(3);
});

test('opening the chat right after a draft is made names the session without asking to leave', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  await register(page, info);
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  // 今週のお題からの下書き：テンプレートが入った直後（自動保存を待つ間）に会話を開く。
  await page.goto('/drafts?start=topic');
  await expectBody(page.getByLabel('Markdown本文', { exact: true }), /## /);
  await page.getByRole('button', { name: 'AI と話す' }).click();
  await expect(page).toHaveURL(/\/drafts\?chat=[0-9a-f-]{36}$/);
  await expect(page.getByLabel('AI への返事', { exact: true })).toBeVisible();
  expect(dialogs).toEqual([]);
});
