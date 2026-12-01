import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { test, expect, type Page, type TestInfo } from '@playwright/test';

// DECISIONS 2026-12-01: 今週のお題 on the top page and 書き出しのひな形 over an empty body, walked
// on the HTTPS fixture with a fictional student.

const ORIGIN = 'https://127.0.0.1:8790';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;

async function registerWithProfile(page: Page, info: TestInfo, tag: string) {
  const actor = `fictional-cheer-${tag}-${info.project.name}-${Date.now().toString(36)}`;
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
  const profile = page.getByRole('region', { name: 'プロフィールをつくる' });
  await profile.getByLabel('表示名', { exact: true }).fill('架空のお祝いの学生');
  await profile.getByRole('button', { name: '公開する', exact: true }).click();
  await expect(page.getByRole('button', { name: 'プロフィールを編集', exact: true })).toBeVisible();
}

async function publishArticle(page: Page, title: string, first: boolean) {
  if (first) {
    await page.getByRole('link', { name: '記事の管理', exact: true }).click();
    await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
    await page.getByLabel('タイトル', { exact: true }).fill(title);
  }
  await page
    .getByLabel('Markdown本文', { exact: true })
    .fill(first ? '## 架空\n\n架空の公開記録です。' : '## 架空\n\n架空の公開記録を直しました。');
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page
    .locator('.editor-main-heading')
    .getByRole('button', { name: '公開する', exact: true })
    .click();
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  if (first) await composer.getByLabel('記事の概要（300文字以内）').fill('お祝いの確認');
  await composer.getByRole('checkbox').check();
  await composer
    .getByRole('button', {
      name: first ? '確認した保存済み版を公開' : '確認した保存済み版で公開記事を更新',
      exact: true,
    })
    .click();
  await expect(
    composer.getByRole('region', { name: first ? '記事を公開しました' : '記事を更新しました' }),
  ).toBeVisible();
  return composer;
}

test('publishing shows the plain card with the count, updating does not count', async ({
  page,
}, info) => {
  await registerWithProfile(page, info, 'article');
  const composer = await publishArticle(page, '架空のお祝いノート', true);
  const card = composer.getByRole('region', { name: '記事を公開しました' });
  await expect(card).toBeVisible();
  await expect(card).toContainText('初投稿おめでとうございます！');
  // No countdown to the next milestone right after publishing.
  await expect(card).not.toContainText('あと');
  await expect(card.getByRole('heading', { name: '記事を公開しました' })).toBeFocused();
  await expect(card.getByRole('group', { name: 'この記事を共有' })).toBeVisible();
  const open = card.getByRole('link', { name: '記事を見る', exact: true });
  expect(await open.getAttribute('href')).toMatch(/^\/articles\/[0-9a-f-]{36}$/);
  // The record stays for screen readers only while the card says it in plain words.
  await expect(composer.locator('.publication-message')).toHaveClass(/sr-only/);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: info.outputPath('publish-cheer.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  // An update of the same article says so and counts nothing.
  await publishArticle(page, '架空のお祝いノート', false);
  const updated = composer.getByRole('region', { name: '記事を更新しました' });
  await expect(updated).toBeVisible();
  await expect(updated).not.toContainText('本目');
  await expect(updated).not.toContainText('おめでとう');
});

test('publishing a project shows the same card for the second piece', async ({ page }, info) => {
  await registerWithProfile(page, info, 'project');
  await publishArticle(page, '架空のお祝いノート', true);
  await page.goto('/works/new');
  await page.getByLabel('作品タイトル', { exact: true }).fill('架空のお祝い作品');
  await page.getByLabel('作品の説明', { exact: true }).fill('授業の課題で作った架空の作品です。');
  await page.getByRole('button', { name: '作品を保存', exact: true }).click();
  await expect(page.getByText('保存済みです。', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '作品を公開する', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '作品を公開する', exact: true }).click();
  const card = page.getByRole('region', { name: '作品を公開しました' });
  await expect(card).toBeVisible();
  await expect(card).toContainText('2本目の公開です。');
  expect(await card.getByRole('link', { name: '作品を見る' }).getAttribute('href')).toMatch(
    /^\/projects\/[0-9a-f-]{36}$/,
  );
  await expect(card.getByRole('group', { name: 'この作品を共有' })).toBeVisible();
});
