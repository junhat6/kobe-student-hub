import AxeBuilder from '@axe-core/playwright';
import { completeGoogleFormPost } from './helpers/google-form-post';
import { test, expect, type Browser, type BrowserContext } from '@playwright/test';

// DECISIONS 2026-11-30 (Q&A): ask, answer, vote, choose the best answer and hear about it
// through the bell, all through the UI. Local signed-Google HTTPS fixture and real D1; every
// actor and text is fictional.
const ORIGIN = 'https://127.0.0.1:8790';
type Actor = { context: BrowserContext; csrf: string };

async function actor(browser: Browser, contexts: BrowserContext[], name: string): Promise<Actor> {
  const context = await browser.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true });
  contexts.push(context);
  const headers = { Origin: ORIGIN };
  expect((await context.request.post('/api/auth/bootstrap', { headers })).status()).toBe(204);
  const command = await context.request.post('/api/auth/command?action=self-registration', {
    headers,
  });
  const { commandToken } = await command.json();
  const start = await context.request.post('/api/auth/register', {
    headers: { ...headers, Authorization: 'Bearer command.' + commandToken },
    data: { admissionYear: 2026, graduationYear: 2028 },
  });
  const authorization = new URL((await start.json()).authorizationUrl);
  const state = authorization.searchParams.get('state')!;
  const nonce = authorization.searchParams.get('nonce')!;
  expect(
    (
      await context.request.get(
        '/__control/token?' +
          new URLSearchParams({ state, nonce, actor: 'fictional-qa-' + crypto.randomUUID() }),
      )
    ).status(),
  ).toBe(200);
  expect(
    (await completeGoogleFormPost(context.request, ORIGIN, { state, code: state })).status(),
  ).toBe(303);
  const { csrfToken } = await (await context.request.get('/api/private/session')).json();
  const profile = await context.request.post('/api/private/profile', {
    headers: { ...headers, Authorization: 'Bearer csrf.' + csrfToken },
    data: { displayName: name, department: '', yearLabel: '', bio: '', confirmPublic: true },
  });
  expect(profile.status()).toBe(201);
  return { context, csrf: csrfToken };
}

test('Q&A: ask, answer, vote, choose the best answer, and the bell', async ({ browser }, info) => {
  const contexts: BrowserContext[] = [];
  const key = 'qa-' + info.project.name + '-' + Date.now().toString(36);
  const viewport = info.project.use.viewport ?? { width: 1280, height: 800 };
  try {
    const asker = await actor(browser, contexts, '架空の質問者-' + key),
      helper = await actor(browser, contexts, '架空の回答者-' + key),
      voter = await actor(browser, contexts, '架空の読者-' + key);

    // The asker writes a question from the header's write menu target.
    const askerPage = await asker.context.newPage();
    await askerPage.setViewportSize(viewport);
    await askerPage.goto('/questions/new');
    await askerPage
      .getByRole('textbox', { name: '題' })
      .fill('架空の質問：WSL で npm が止まる ' + key);
    await askerPage
      .getByRole('textbox', { name: '本文（Markdown）' })
      .fill('試したこと：\n\n- キャッシュを消した\n- Node を入れ直した');
    await askerPage.getByRole('textbox', { name: /タグ/ }).fill('WSL Node.js');
    await askerPage.getByRole('button', { name: '公開する' }).click();
    await expect(askerPage).toHaveURL(/\/questions\/[0-9a-f-]{36}$/);
    const path = new URL(askerPage.url()).pathname;
    await expect(askerPage.getByRole('heading', { level: 1 })).toContainText('WSL で npm が止まる');

    // The list shows it as unanswered.
    await askerPage.goto('/questions?filter=unanswered');
    await expect(
      askerPage.getByRole('link', { name: new RegExp('WSL で npm が止まる ' + key) }),
    ).toBeVisible();

    // Another student answers.
    const helperPage = await helper.context.newPage();
    await helperPage.setViewportSize(viewport);
    await helperPage.goto(path);
    await helperPage
      .getByRole('textbox', { name: '回答（Markdown）' })
      .fill('`npm config get proxy` を確かめてみてください。');
    await helperPage.getByRole('button', { name: '回答する', exact: true }).click();
    const answer = helperPage.locator('.qa-answer').first();
    await expect(answer).toContainText('npm config get proxy');
    // You cannot vote on your own answer.
    await expect(answer.getByRole('button', { name: '役に立つ' })).toBeDisabled();

    // A reader votes.
    const voterPage = await voter.context.newPage();
    await voterPage.setViewportSize(viewport);
    await voterPage.goto(path);
    const voted = voterPage.locator('.qa-answer').first();
    await voted.getByRole('button', { name: '役に立つ' }).click();
    await expect(voted.getByLabel('投票の合計 1')).toBeVisible();
    await expect(voted.getByRole('button', { name: '役に立つ' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // The asker hears about the answer and chooses it as the best answer.
    await askerPage.goto('/');
    const bell = askerPage.getByRole('button', { name: 'お知らせ（新しいお知らせがあります）' });
    await expect(bell).toBeVisible();
    await bell.click();
    await askerPage
      .getByRole('link', { name: new RegExp('架空の回答者-' + key + 'さんが回答') })
      .click();
    await expect(askerPage).toHaveURL(new RegExp(path + '#answer-'));
    await askerPage.getByRole('button', { name: 'ベストアンサーにする' }).click();
    await expect(askerPage.locator('.qa-answer.is-accepted')).toContainText('ベストアンサー');

    // The answerer hears that their answer was chosen.
    await helperPage.goto('/');
    await helperPage.getByRole('button', { name: 'お知らせ（新しいお知らせがあります）' }).click();
    await expect(
      helperPage.getByRole('link', {
        name: new RegExp('架空の質問者-' + key + 'さんがベストアンサーに選びました'),
      }),
    ).toBeVisible();

    // Solved in the list; the page passes axe; screenshots for the record.
    const anon = await browser.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true, viewport });
    contexts.push(anon);
    const anonPage = await anon.newPage();
    await anonPage.goto('/questions?filter=solved');
    await expect(
      anonPage.getByRole('link', { name: new RegExp('WSL で npm が止まる ' + key) }),
    ).toBeVisible();
    await anonPage.screenshot({ path: info.outputPath('qa-list.png'), fullPage: true });
    await anonPage.goto(path);
    await expect(anonPage.getByRole('link', { name: 'ログインして回答' })).toBeVisible();
    await expect(anonPage.locator('.qa-answer.is-accepted')).toBeVisible();
    const axe = await new AxeBuilder({ page: anonPage }).analyze();
    expect(
      axe.violations.map((v) => [v.id, v.nodes.map((n) => n.html.slice(0, 160)).join(' | ')]),
    ).toEqual([]);
    await anonPage.screenshot({ path: info.outputPath('qa-question.png'), fullPage: true });
  } finally {
    for (const context of contexts) await context.close();
  }
});
