import { expectBody } from './helpers/body-editor';
import { fulfillGoogleFormPost } from './helpers/google-form-post';
import { createProfileOnAccount } from './helpers/profile';
import { test, expect, type Page, type TestInfo } from '@playwright/test';

// 前後の比較（DECISIONS 2026-12-09）：今までの書く画面で同じ用事（AI に聞かれて答え、1 本公開する）を
// 測る。AI_CHAT_MEASURE=1 のときだけ動き、操作の数を標準出力に出す。架空の AI・架空の文だけを使う。
const ORIGIN = 'https://127.0.0.1:8790';
const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/;
test.skip(!process.env.AI_CHAT_MEASURE, 'measurement only');

async function register(page: Page, info: TestInfo) {
  const actor = `fictional-before-${info.project.name}-${Date.now().toString(36)}`;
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
  await createProfileOnAccount(page, '架空の比較の書き手');
}

test('before: the same errand on the writing screen without the conversation', async ({
  page,
}, info) => {
  test.setTimeout(90000);
  await register(page, info);
  const actions = { clicks: 0, keys: 0, typed: 0 };
  const stops: string[] = [];
  const click = async (target: ReturnType<Page['getByRole']>) => {
    actions.clicks++;
    await target.click();
  };
  const started = Date.now();
  await click(page.getByRole('button', { name: '書く' }));
  await click(page.getByRole('menuitem', { name: /記事を書く/ }));
  await click(page.getByRole('button', { name: '新しい下書き', exact: true }));
  stops.push('白紙の下書き：題・本文・テンプレート・AI の入口が並び、どれから始めるかを自分で選ぶ');
  await click(
    page
      .getByRole('group', { name: 'AI と書き始める' })
      .getByRole('button', { name: 'インタビューで書く', exact: true }),
  );
  const panel = page.getByRole('region', { name: 'インタビューで書く' });
  stops.push('「何について書きますか？」を自分で言葉にする');
  actions.typed++;
  await panel.getByLabel('何について書きますか？').fill('学園祭で Unity のゲームを展示した');
  await click(panel.getByRole('button', { name: '質問してもらう', exact: true }));
  const fields = panel.locator('textarea[id^="ai-answer-"]');
  await expect(fields.first()).toBeVisible({ timeout: 15000 });
  stops.push(`質問が ${await fields.count()} 個まとめて出る（全部に答えてから下書き）`);
  for (let i = 0; i < (await fields.count()); i++) {
    actions.typed++;
    await fields.nth(i).fill('架空の答え ' + (i + 1));
  }
  await click(panel.getByRole('button', { name: '回答から下書きを作る', exact: true }));
  const body = page.getByLabel('Markdown本文', { exact: true });
  await expectBody(body, /## /);
  stops.push('下書きは一度に全部できあがり、「（AIメモ：…）」の穴を自分で探して埋める');
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み', { timeout: 15000 });
  await click(
    page.locator('.editor-main-heading').getByRole('button', { name: '公開する', exact: true }),
  );
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  actions.clicks++;
  await composer.getByRole('checkbox').check();
  await click(composer.getByRole('button', { name: '確認した保存済み版を公開', exact: true }));
  await expect(composer.getByRole('link', { name: 'ログインなしの読者画面を開く' })).toBeVisible({
    timeout: 15000,
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(
    `MEASURE before ${info.project.name} ${JSON.stringify({ ...actions, seconds, stops })}`,
  );
});
