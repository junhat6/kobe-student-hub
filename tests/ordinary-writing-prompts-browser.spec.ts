import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { bodyValue, expectBody } from './helpers/body-editor';
import { weeklyTopic } from '../src/shared/writing-prompts';

// DECISIONS 2026-12-01: 今週のお題 on the top page and 書き出しのひな形 over an empty body, walked
// on the HTTPS fixture with a fictional student.

const ORIGIN = 'https://127.0.0.1:8790';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;
const body = (page: Page) => page.getByLabel('Markdown本文', { exact: true });

async function registerWithProfile(page: Page, info: TestInfo, tag: string) {
  const actor = `fictional-prompts-${tag}-${info.project.name}-${Date.now().toString(36)}`;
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
  await profile.getByLabel('表示名', { exact: true }).fill('架空のお題の学生');
  await profile.getByRole('button', { name: '公開する', exact: true }).click();
  await expect(page.getByRole('button', { name: 'プロフィールを編集', exact: true })).toBeVisible();
}

test('the top page topic starts a draft with its headings and offers its tag at publishing', async ({
  page,
}, info) => {
  const topic = weeklyTopic(Date.now());
  await page.goto('/');
  const band = page.getByRole('region', { name: topic.title });
  await expect(band).toBeVisible();
  // Signed out, writing leads to registration; the tag link gathers what was written.
  await expect(band.getByRole('link', { name: 'このお題で書く' })).toHaveAttribute(
    'href',
    '/signup',
  );
  await expect(band.getByRole('link', { name: `# ${topic.tag} の記事 →` })).toHaveAttribute(
    'href',
    `/search?type=article&tag=${encodeURIComponent(topic.tag)}`,
  );

  await registerWithProfile(page, info, 'topic');
  await page.goto('/');
  await band.getByRole('link', { name: 'このお題で書く' }).click();
  await expect(page).toHaveURL(ORIGIN + '/drafts');
  // The body shows the heading without its 「## 」 (DECISIONS 2026-12-09 書き心地); the text keeps it.
  await expect.poll(() => bodyValue(body(page))).toContain(`## ${topic.headings[0]}`);
  // The body has text now, so the chips have left.
  await expect(page.getByRole('group', { name: 'テンプレートから書き始める' })).toHaveCount(0);
  await page.getByLabel('タイトル', { exact: true }).fill('架空のお題ノート');
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page
    .locator('.editor-main-heading')
    .getByRole('button', { name: '公開する', exact: true })
    .click();
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  await expect(composer.getByText(topic.tag, { exact: true })).toBeVisible();
});

test('a template fills an empty body only, and leaves once the body has text', async ({
  page,
}, info) => {
  await registerWithProfile(page, info, 'template');
  await page.getByRole('link', { name: '記事の管理', exact: true }).click();
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  const picker = page.getByRole('group', { name: 'テンプレートから書き始める' });
  await expect(picker).toBeVisible();
  await expect(
    picker.getByRole('button', { name: `今週のお題「${weeklyTopic(Date.now()).title}」で書く` }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath('template-picker.png') });
  await picker.getByRole('button', { name: '作品の振り返り', exact: true }).click();
  await expect(picker).toHaveCount(0);
  // The cursor waits on the empty line under the first heading.
  await page.keyboard.type('架空の作品');
  await expectBody(
    body(page),
    /^## つくったもの\n\n架空の作品\n## 工夫したところ\n\n\n## 大変だったこと/,
  );
  // Saved through the usual autosave/save path like any typed text.
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});
