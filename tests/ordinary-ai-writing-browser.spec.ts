import { bodyValue, expectBody } from './helpers/body-editor';
import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { createProfileOnAccount } from './helpers/profile';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { mkdirSync } from 'node:fs';

// AI の書く手伝い（DECISIONS 2026-12-07）。fixture の AI は決まった架空の文を返す（tests/fixtures/fictional-ai.ts）。
const ORIGIN = 'https://127.0.0.1:8790';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;
// AI_SHOTS=<dir> のときだけ画面を保存する（報告用。架空データのローカル画面だけ）。
const SHOTS = process.env.AI_SHOTS;
async function shot(page: Page, info: TestInfo, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}-${info.project.name}.png` });
}

async function register(page: Page, info: TestInfo) {
  const actor = `fictional-ai-${info.project.name}-${Date.now().toString(36)}`;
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
  await createProfileOnAccount(page, '架空のAI利用者');
}
const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const storageEmpty = (page: Page) =>
  page.evaluate(() => window.sessionStorage.length === 0 && window.localStorage.length === 0);

test('a student drafts from a memo, takes suggestions, uses the slash menu, and a reader asks for an explanation', async ({
  page,
}, info) => {
  test.setTimeout(90000);
  await register(page, info);
  const aiCalls: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/private/ai-assist/')) aiCalls.push(new URL(r.url()).pathname);
  });

  await page.goto('/drafts');
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  // Nothing is sent to the AI until the student presses a button.
  const starter = page.getByRole('group', { name: 'AI と書き始める' });
  await expect(starter).toBeVisible();
  expect(aiCalls).toEqual([]);
  await shot(page, info, '01-starter');

  // 1. Memo → draft. The 「AI が生成」 mark is set, and the AI notes are flagged before publishing.
  await starter.getByRole('button', { name: 'メモから下書き', exact: true }).click();
  const panel = page.getByRole('region', { name: 'メモから下書きを作る' });
  await panel
    .getByLabel('メモ', { exact: true })
    .fill(
      'Unity 2D で壁に張り付く。velocity いじっても駄目。摩擦 0 の PhysicsMaterial2D を壁にだけ付けたら直った',
    );
  await expect(panel).toContainText('AI（Cloudflare Workers AI）に送られます');
  await shot(page, info, '02-memo');
  await panel.getByRole('button', { name: '下書きを作る', exact: true }).click();
  const body = page.getByLabel('Markdown本文', { exact: true });
  await expectBody(body, /## 起きたこと/);
  await expect(page.getByLabel('タイトル', { exact: true })).toHaveValue(
    'Unity 2D で壁に張り付く問題を、摩擦 0 のマテリアルで直した',
  );
  expect(aiCalls).toEqual(['/api/private/ai-assist/draft']);
  await expect(page.locator('.editor-ai-memo')).toContainText('2');
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
  expect(await noHorizontalScroll(page)).toBe(true);
  await shot(page, info, '03-draft');

  // 2. Slash menu: 「/」 at a line start offers Markdown; choosing one writes the notation itself.
  await body.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  const menu = page.getByRole('listbox', { name: '入れるもの' });
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('見出し（大）');
  await page.keyboard.type('code');
  await expect(menu.getByRole('option')).toHaveCount(1);
  await shot(page, info, '04-slash');
  await page.keyboard.press('Enter');
  await page.keyboard.type('npm run build');
  // The code block is put around the line and the cursor waits inside it (DECISIONS 2026-12-09 書き心地).
  await expectBody(body, /\n```\nnpm run build\n```$/);
  expect(aiCalls).toHaveLength(1);

  // 3. Publish panel: suggestions come only when asked, and each is put in by the student.
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
  await page
    .locator('.editor-main-heading')
    .getByRole('button', { name: '公開する', exact: true })
    .click();
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  await expect(composer.getByRole('radio', { name: /AI が生成/ })).toBeChecked();
  await composer.getByRole('button', { name: 'AI に提案してもらう', exact: true }).click();
  await expect(composer.getByText('X 用の紹介文')).toBeVisible();
  await composer.getByRole('button', { name: 'この概要を入れる', exact: true }).click();
  await expect(composer.getByLabel('記事の概要（300文字以内）')).toHaveValue(
    /^Unity の 2D アクションで/,
  );
  await composer.getByRole('button', { name: 'このタグを入れる', exact: true }).click();
  await expect(composer.getByLabel('公開されるタグ')).toContainText('Unity');
  await shot(page, info, '05-suggest');
  await composer
    .getByRole('button', {
      name: 'タイトルを「摩擦 0 のマテリアルで壁の引っかかりを解消する」にする',
    })
    .click();
  await expect(page.getByLabel('タイトル', { exact: true })).toHaveValue(
    '摩擦 0 のマテリアルで壁の引っかかりを解消する',
  );
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
  expect(await noHorizontalScroll(page)).toBe(true);
  await composer.getByRole('checkbox').check();
  await composer.getByRole('button', { name: '確認した保存済み版を公開', exact: true }).click();
  const publicLink = composer.getByRole('link', { name: 'ログインなしの読者画面を開く' });
  await expect(publicLink).toBeVisible();
  const articlePath = (await publicLink.getAttribute('href'))!;

  // 4. Reader: selecting a phrase in the article offers 「解説」; the answer appears beside it.
  await page.goto(articlePath);
  const prose = page.locator('.prose');
  await expect(prose).toContainText('PhysicsMaterial2D');
  const explain = page.getByRole('button', { name: '「PhysicsMaterial2D」を AI に解説してもらう' });
  // The reader listens for selectionchange from an effect; a selection made before it mounts is never
  // seen (CI rc/c678dde), so select again until the button appears.
  await expect(async () => {
    await prose.evaluate((root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const at = n.textContent!.indexOf('PhysicsMaterial2D');
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + 'PhysicsMaterial2D'.length);
        document.getSelection()!.removeAllRanges();
        document.getSelection()!.addRange(range);
        return;
      }
    });
    await expect(explain).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10000 });
  await explain.click();
  const card = page.getByRole('dialog', { name: '「PhysicsMaterial2D」の解説' });
  await expect(card).toContainText('物理の材質');
  await expect(card).toContainText('AI による解説です');
  expect(await noHorizontalScroll(page)).toBe(true);
  await shot(page, info, '07-explain');
  expect(aiCalls.at(-1)).toBe('/api/private/ai-assist/explain');
  expect(await storageEmpty(page)).toBe(true);
});

test('a student is interviewed by the AI and drafts from the answers', async ({ page }, info) => {
  test.setTimeout(60000);
  await register(page, info);
  await page.goto('/drafts');
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  await page
    .getByRole('group', { name: 'AI と書き始める' })
    .getByRole('button', { name: 'インタビューで書く', exact: true })
    .click();
  const panel = page.getByRole('region', { name: 'インタビューで書く' });
  await panel.getByLabel('何について書きますか？').fill('学園祭で Unity のゲームを展示した');
  await panel.getByRole('button', { name: '質問してもらう', exact: true }).click();
  const first = panel.getByLabel('展示したゲームは、どんなジャンルで何人で作りましたか？');
  await expect(first).toBeFocused();
  await first.fill('2D のアクションを 3 人で作った');
  await panel.getByLabel('制作の途中で、いちばんつまずいたのはどこですか？').fill('当たり判定');
  expect(await noHorizontalScroll(page)).toBe(true);
  await shot(page, info, '06-interview');
  await panel.getByRole('button', { name: '回答から下書きを作る', exact: true }).click();
  const body = page.getByLabel('Markdown本文', { exact: true });
  await expectBody(body, /## 起きたこと/);
  expect(await bodyValue(body)).toContain('（AIメモ：');
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
});
