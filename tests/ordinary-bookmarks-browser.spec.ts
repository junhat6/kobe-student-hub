import { completeGoogleFormPost } from './helpers/google-form-post';
import { accountMenu } from './helpers/header';
import { test, expect, type Browser, type BrowserContext } from '@playwright/test';

// 2026-11-29: owner-only bookmarks. An icon-only toggle on articles and works, a title-only list,
// no count anywhere, and nothing visible to another reader. Local signed-Google fixture, real D1.
const ORIGIN = 'https://127.0.0.1:8790';
type Actor = { context: BrowserContext; csrf: string };

async function actor(
  browser: Browser,
  contexts: BrowserContext[],
  name: string,
  viewport?: { width: number; height: number } | null,
) {
  const context = await browser.newContext({
    baseURL: ORIGIN,
    ignoreHTTPSErrors: true,
    ...(viewport ? { viewport } : {}),
  });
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
          new URLSearchParams({
            state,
            nonce,
            actor: 'fictional-bookmarks-' + crypto.randomUUID(),
          }),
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
  return { context, csrf: csrfToken as string };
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
    body: '## 架空の公開本文\n\nブックマークの確認に使う架空の記事です。',
  });
  const published = await write(owner, '/api/private/publications/' + draft.id, {
    expectedVersion: draft.version,
    confirmPublic: true,
    summary: 'ブックマークの確認に使う架空の記事',
    tags: ['AI'],
    minutes: 1,
    audience: '',
    prerequisite: '',
    outcome: '',
  });
  return published.contentId as string;
}
async function project(owner: Actor, title: string) {
  const draft = await write(owner, '/api/private/project-drafts', {
    title,
    description: 'ブックマークの確認に使う架空の作品',
    githubUrl: '',
    demoUrl: '',
  });
  const published = await write(owner, '/api/private/project-publications/' + draft.id, {
    expectedVersion: draft.version,
    confirmPublic: true,
  });
  return published.projectId as string;
}

test('bookmark an article and a work, list them title-only, remove in place, and keep them private', async ({
  browser,
}, info) => {
  const contexts: BrowserContext[] = [];
  try {
    const viewport = info.project.use.viewport ?? undefined;
    const author = await actor(browser, contexts, '架空の書き手');
    const reader = await actor(browser, contexts, '架空の読み手', viewport);
    const articleTitle = 'ブックマークする架空の記事 ' + info.project.name;
    const workTitle = 'ブックマークする架空の作品 ' + info.project.name;
    const articleId = await article(author, articleTitle);
    const workId = await project(author, workTitle);

    const page = await reader.context.newPage();
    await page.goto('/articles/' + articleId);
    await expect(page.getByRole('heading', { level: 1, name: articleTitle })).toBeVisible();
    const toggle = page.getByRole('button', { name: 'ブックマーク', exact: true });
    // Icon only: no visible word, the pressed state says whether it is saved.
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(toggle).toHaveText('');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    await page.screenshot({ path: info.outputPath('article-bookmarked.png') });
    await page.goto('/projects/' + workId);
    await expect(page.getByRole('heading', { level: 1, name: workTitle })).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    await accountMenu(page, 'ブックマーク');
    await expect(page).toHaveURL(ORIGIN + '/bookmarks');
    const list = page.getByRole('region', { name: '自分のブックマーク', exact: true });
    await expect(list.getByText('自分だけに表示', { exact: true })).toBeVisible();
    const cards = list.locator('.bookmark-item');
    await expect(cards).toHaveCount(2);
    // Newest first; title only (no author, time or kind chip); the picture's shape says the kind.
    await expect(cards.nth(0).getByRole('link', { name: workTitle, exact: true })).toBeVisible();
    await expect(cards.nth(1).getByRole('link', { name: articleTitle, exact: true })).toBeVisible();
    await expect(cards.nth(0).locator('svg.card-art-project')).toHaveCount(1);
    await expect(cards.nth(1).locator('svg.card-art-article')).toHaveCount(1);
    await expect(list.locator('.content-card-foot, .content-card-kind')).toHaveCount(0);
    await expect(list).not.toContainText('架空の書き手');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    await page.screenshot({ path: info.outputPath('bookmarks.png'), fullPage: true });

    const remove = list.getByRole('button', { name: workTitle + 'をブックマーク', exact: true });
    await expect(remove).toHaveAttribute('aria-pressed', 'true');
    await remove.click();
    await expect(remove).toHaveAttribute('aria-pressed', 'false');
    await page.reload();
    await expect(cards).toHaveCount(1);
    await expect(cards.first().getByRole('link', { name: articleTitle })).toBeVisible();

    // Nobody else sees a count or the reader's list.
    const other = await author.context.newPage();
    await other.goto('/articles/' + articleId);
    await expect(other.getByRole('button', { name: 'ブックマーク', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(other.locator('main')).not.toContainText(/ブックマーク\s*\d/);
    await other.goto('/bookmarks');
    await expect(other.getByText('ブックマークはまだありません。', { exact: true })).toBeVisible();

    // Signed out: the same icon leads to login and nothing is written.
    const guest = await browser.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true });
    contexts.push(guest);
    const anon = await guest.newPage();
    const writes: string[] = [];
    anon.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/private/bookmarks') writes.push(r.method());
    });
    await anon.goto('/articles/' + articleId);
    const login = anon.getByRole('link', { name: 'ブックマーク（ログイン）', exact: true });
    await expect(login).toHaveAttribute('href', '/login');
    await anon.goto('/bookmarks');
    await expect(
      anon.getByRole('link', { name: 'ログインしてブックマークを見る', exact: true }),
    ).toBeVisible();
    expect(writes).toEqual([]);
  } finally {
    for (const context of contexts) await context.close();
  }
});
