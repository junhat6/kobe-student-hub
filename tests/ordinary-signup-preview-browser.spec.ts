import { completeGoogleFormPost } from './helpers/google-form-post';
import { test, expect, type Browser, type BrowserContext } from '@playwright/test';
import { weeklyTopic } from '../src/shared/writing-prompts';

// DECISIONS 2026-12-01: the invite link lands on /signup, which shows this week's topic and the
// newest public articles before asking for the school Google account. Fictional data only.
const ORIGIN = 'https://127.0.0.1:8790';
type Actor = { context: BrowserContext; csrf: string; profileId: string | null };

async function actor(
  browser: Browser,
  contexts: BrowserContext[],
  name: string | null,
): Promise<Actor> {
  const context = await browser.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true });
  contexts.push(context);
  const headers = { Origin: ORIGIN };
  expect((await context.request.post('/api/auth/bootstrap', { headers })).status()).toBe(204);
  const command = await context.request.post('/api/auth/command?action=self-registration', {
    headers,
  });
  expect(command.status()).toBe(200);
  const { commandToken } = await command.json();
  const start = await context.request.post('/api/auth/register', {
    headers: { ...headers, Authorization: 'Bearer command.' + commandToken },
    data: { admissionYear: 2026, graduationYear: 2028 },
  });
  expect(start.status()).toBe(200);
  const authorization = new URL((await start.json()).authorizationUrl);
  const state = authorization.searchParams.get('state')!;
  const nonce = authorization.searchParams.get('nonce')!;
  expect(
    (
      await context.request.get(
        '/__control/token?' +
          new URLSearchParams({
            state,
            nonce,
            actor: 'fictional-signup-preview-' + crypto.randomUUID(),
          }),
      )
    ).status(),
  ).toBe(200);
  const callback = await completeGoogleFormPost(context.request, ORIGIN, { state, code: state });
  expect(callback.status()).toBe(303);
  const session = await context.request.get('/api/private/session');
  expect(session.status()).toBe(200);
  const { csrfToken } = await session.json();
  if (name === null) return { context, csrf: csrfToken, profileId: null };
  const profile = await context.request.post('/api/private/profile', {
    headers: { ...headers, Authorization: 'Bearer csrf.' + csrfToken },
    data: { displayName: name, department: '', yearLabel: '', bio: '', confirmPublic: true },
  });
  expect(profile.status()).toBe(201);
  return { context, csrf: csrfToken, profileId: (await profile.json()).profile.id };
}

async function write(owner: Actor, path: string, data: object) {
  const response = await owner.context.request.post(path, {
    headers: { Origin: ORIGIN, Authorization: 'Bearer csrf.' + owner.csrf },
    data,
  });
  expect(response.status()).toBe(201);
  return response.json();
}

async function article(owner: Actor, title: string) {
  const draft = await write(owner, '/api/private/drafts', {
    title,
    body: '## 架空の公開本文\n\nいいねの確認に使う架空の記事です。',
  });
  const published = await write(owner, '/api/private/publications/' + draft.id, {
    expectedVersion: draft.version,
    confirmPublic: true,
    summary: 'いいねの確認に使う架空の記事',
    tags: ['AI'],
    minutes: 1,
    audience: '',
    prerequisite: '',
    outcome: '',
  });
  return published.contentId as string;
}

test('the invite link shows the topic and the newest articles under the signup form', async ({
  page,
  browser,
}, info) => {
  const contexts: BrowserContext[] = [];
  const key = 'signup-' + info.project.name + '-' + Date.now().toString(36);
  try {
    const owner = await actor(browser, contexts, '架空の先輩');
    const id = await article(owner, '架空の招待で見える記事-' + key);
    const topic = weeklyTopic(Date.now());
    await page.goto('/signup?utm_medium=invite&utm_campaign=test');
    await expect(page.getByRole('button', { name: '学校Googleで登録', exact: true })).toBeVisible();
    const preview = page.getByRole('region', { name: '登録する前に見る' });
    await expect(preview.getByText(topic.title, { exact: true })).toBeVisible();
    const link = preview.getByRole('link', { name: '架空の招待で見える記事-' + key });
    await expect(link).toHaveAttribute('href', '/articles/' + id);
    await expect(preview.getByRole('link', { name: 'ログインせずに読む →' })).toHaveAttribute(
      'href',
      '/',
    );
    await page.screenshot({ path: info.outputPath('signup-preview.png'), fullPage: true });
    // Reading one needs no account.
    await link.click();
    await expect(page).toHaveURL(ORIGIN + '/articles/' + id);
    // The login page stays as it was.
    await page.goto('/login');
    await expect(page.getByRole('region', { name: '登録する前に見る' })).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  } finally {
    for (const context of contexts) await context.close();
  }
});
