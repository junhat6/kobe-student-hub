import { completeGoogleFormPost } from './helpers/google-form-post';
import { test, expect, type Browser, type BrowserContext } from '@playwright/test';

// DECISIONS 2026-12-01: likes on one's own article reach the header bell, one line per article,
// and the bell can stop them. Fictional students on the local signed-Google HTTPS fixture.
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
            actor: 'fictional-like-notices-' + crypto.randomUUID(),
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

async function like(liker: Actor, id: string) {
  const response = await liker.context.request.put('/api/private/article-likes/' + id, {
    headers: { Origin: ORIGIN, Authorization: 'Bearer csrf.' + liker.csrf },
    data: { liked: true, confirmPublic: true },
  });
  expect(response.status()).toBe(200);
}

test('likes on your article reach the bell as one line, and the bell can stop them', async ({
  browser,
}, info) => {
  const contexts: BrowserContext[] = [];
  const key = 'notice-' + info.project.name + '-' + Date.now().toString(36);
  try {
    const owner = await actor(browser, contexts, '架空の書き手'),
      first = await actor(browser, contexts, '架空の読者A'),
      second = await actor(browser, contexts, '架空の読者B');
    const id = await article(owner, '架空のいいね記事-' + key);
    await like(first, id);
    await like(second, id);
    // The owner's own like is not news to them.
    await like(owner, id);

    const page = await owner.context.newPage();
    await page.setViewportSize(
      info.project.name.includes('mobile')
        ? { width: 390, height: 844 }
        : { width: 1280, height: 800 },
    );
    await page.goto('/');
    // Likes are quiet: they never light the dot, and show when the bell is opened.
    const bell = page.getByRole('button', { name: 'お知らせ', exact: true });
    await expect(bell).toBeVisible();
    await bell.click();
    const panel = page.getByRole('dialog', { name: 'お知らせ' });
    const line = panel.getByRole('link', { name: /架空の読者Bさんほか1人がいいねしました/ });
    await expect(line).toBeVisible();
    await expect(line).toContainText('架空のいいね記事-' + key);
    await expect(line).toHaveAttribute('href', '/articles/' + id);
    await expect(panel).not.toContainText('架空の書き手さん');
    await page.waitForTimeout(400);
    await page.screenshot({ path: info.outputPath('like-notices.png') });

    // Turning them off hides the lines at once and is remembered on this device.
    await panel.getByRole('button', { name: 'いいねのお知らせをオフにする' }).click();
    await expect(line).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'いいねのお知らせをオンにする' })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: /^お知らせ/ }).click();
    await expect(page.getByRole('dialog', { name: 'お知らせ' })).toContainText(
      'お知らせはまだありません',
    );
    await page
      .getByRole('dialog', { name: 'お知らせ' })
      .getByRole('button', { name: 'いいねのお知らせをオンにする' })
      .click();
    await expect(
      page.getByRole('dialog', { name: 'お知らせ' }).getByRole('link', { name: /いいねしました/ }),
    ).toBeVisible();
  } finally {
    for (const context of contexts) await context.close();
  }
});
