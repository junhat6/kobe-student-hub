import { fulfillGoogleFormPost } from './helpers/google-form-post';
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page, type TestInfo } from '@playwright/test';

// #362 (G17): the 「AI による生成」 mark. The owner picks one of three levels next to the tags in
// the publication panel, and the public article page shows a sparkle and a short label near the
// title at once, while the article stays public. Local signed-Google fixture, real D1.
const O = 'https://127.0.0.1:8790';
async function register(page: Page, info: TestInfo) {
  const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/,
    actor = `fictional-ai-${info.project.name}-${Date.now().toString(36)}`;
  await page.route(provider, async (route) => {
    const u = new URL(route.request().url()),
      state = u.searchParams.get('state')!,
      nonce = u.searchParams.get('nonce')!;
    expect(
      (
        await page.request.get('/__control/token?' + new URLSearchParams({ state, nonce, actor }))
      ).status(),
    ).toBe(200);
    await fulfillGoogleFormPost(route, O, { state, code: state });
  });
  await page.goto('/signup');
  await page.getByLabel('入学', { exact: true }).selectOption('2026');
  await page.getByLabel('卒業予定', { exact: true }).selectOption('2028');
  await page.getByRole('button', { name: '学校Googleで登録', exact: true }).click();
  await expect(page).toHaveURL(O + '/account');
  await page.unroute(provider);
  const profile = page.getByRole('region', { name: 'プロフィールをつくる' });
  await profile.getByLabel('表示名', { exact: true }).fill('架空のAI表示の書き手');
  await profile.getByRole('button', { name: '公開する', exact: true }).click();
  await expect(page.getByRole('button', { name: 'プロフィールを編集', exact: true })).toBeVisible();
}

test('the owner marks an article 「AI で手伝った」 and the public page shows it near the title (#362)', async ({
  page,
  browser,
}, info) => {
  await register(page, info);
  await page.getByRole('link', { name: '記事の管理', exact: true }).click();
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  await page.getByLabel('タイトル', { exact: true }).fill('架空のAI表示の記事');
  await page
    .getByLabel('Markdown本文', { exact: true })
    .fill('## 架空の本文\n\nAI の表示を確かめる架空の記事です。');
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page
    .locator('.editor-main-heading')
    .getByRole('button', { name: '公開する', exact: true })
    .click();
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  const chooser = composer.getByRole('group', { name: 'AI の利用', exact: true });
  // A draft written by hand starts at 「なし」.
  await expect(chooser.getByRole('radio', { name: /^なし/ })).toBeChecked();
  await expect(chooser.getByRole('radio')).toHaveCount(3);
  await composer.getByLabel('記事の概要（300文字以内）').fill('AI の表示を確かめる保存版');
  await composer.getByRole('checkbox').check();
  await composer.getByRole('button', { name: '確認した保存済み版を公開', exact: true }).click();
  const open = composer.getByRole('link', { name: 'ログインなしの読者画面を開く' });
  await expect(open).toBeVisible();
  const href = (await open.getAttribute('href'))!;
  const readerContext = await browser.newContext({
    baseURL: O,
    ignoreHTTPSErrors: true,
    viewport: page.viewportSize(),
  });
  const reader = await readerContext.newPage();
  try {
    await reader.goto(href);
    await expect(reader.getByRole('heading', { level: 1 })).toHaveText('架空のAI表示の記事');
    await expect(reader.locator('.ai-disclosure-mark')).toHaveCount(0);

    // Changed while the article stays public: the reader sees it on the next read.
    await chooser.getByRole('radio', { name: /^AI で手伝った/ }).click();
    await expect(chooser.getByRole('radio', { name: /^AI で手伝った/ })).toBeChecked();
    await expect(chooser.locator('.ai-disclosure-status')).toHaveText('AI の利用を保存しました。');
    await composer.screenshot({ path: info.outputPath('ai-disclosure-chooser.png') });
    const axe = await new AxeBuilder({ page }).include('.ai-disclosure-chooser').analyze();
    expect(axe.violations).toEqual([]);

    await reader.reload();
    const mark = reader.locator('.ai-disclosure-mark');
    await expect(mark).toHaveText('AI で手伝った');
    await expect(mark.locator('svg')).toHaveCount(1);
    // Near the title, apart from the tags.
    const title = await reader.getByRole('heading', { level: 1 }).boundingBox();
    const box = await mark.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(title!.y + title!.height - 1);
    expect(box!.y - (title!.y + title!.height)).toBeLessThan(40);
    expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const readerAxe = await new AxeBuilder({ page: reader }).include('.detail-header').analyze();
    expect(readerAxe.violations).toEqual([]);
    await reader
      .locator('.detail-header')
      .screenshot({ path: info.outputPath('ai-disclosure-mark.png') });

    await chooser.getByRole('radio', { name: /^なし/ }).click();
    await expect(chooser.getByRole('radio', { name: /^なし/ })).toBeChecked();
    await reader.reload();
    await expect(reader.getByRole('heading', { level: 1 })).toHaveText('架空のAI表示の記事');
    await expect(reader.locator('.ai-disclosure-mark')).toHaveCount(0);
  } finally {
    await readerContext.close();
  }
});
