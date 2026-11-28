import AxeBuilder from '@axe-core/playwright';
import { completeGoogleFormPost } from './helpers/google-form-post';
import { test, expect, type Browser, type BrowserContext } from '@playwright/test';

// DECISIONS 2026-11-29: comments through the article UI — post, reply (one level), the author's
// bell, hide/restore by the author, delete by the commenter and report by another reader.
// Uses the local signed-Google HTTPS fixture and real D1; every actor is fictional.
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
          new URLSearchParams({ state, nonce, actor: 'fictional-comments-' + crypto.randomUUID() }),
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
    body: '## 架空の公開本文\n\nコメントの確認に使う架空の記事です。',
  });
  const published = await write(owner, '/api/private/publications/' + draft.id, {
    expectedVersion: draft.version,
    confirmPublic: true,
    summary: 'コメントの確認に使う架空の記事',
    tags: ['AI'],
    minutes: 1,
    audience: '',
    prerequisite: '',
    outcome: '',
  });
  return published.contentId as string;
}

test('comments: post, the author is notified and replies, hides and restores; delete and report', async ({
  browser,
}, info) => {
  const contexts: BrowserContext[] = [];
  const key = 'comments-' + info.project.name + '-' + Date.now().toString(36);
  const viewport = info.project.use.viewport ?? { width: 1280, height: 800 };
  try {
    const owner = await actor(browser, contexts, '架空書き手-' + key),
      reader = await actor(browser, contexts, '架空読者-' + key),
      other = await actor(browser, contexts, '架空第三者-' + key);
    const id = await article(owner, 'コメント確認の記事-' + key);
    const path = '/articles/' + id;

    // Signed out: the list is readable and the composer is replaced by the login link.
    const anon = await browser.newContext({ baseURL: ORIGIN, ignoreHTTPSErrors: true, viewport });
    contexts.push(anon);
    const anonPage = await anon.newPage();
    await anonPage.goto(path);
    const anonSection = anonPage.getByRole('region', { name: 'コメント' });
    await expect(anonSection.getByRole('link', { name: 'ログインしてコメント' })).toBeVisible();
    await expect(anonSection.getByRole('textbox')).toHaveCount(0);

    // The reader posts a comment with a link; the link keeps its text and is nofollow/ugc.
    const readerPage = await reader.context.newPage();
    await readerPage.setViewportSize(viewport);
    await readerPage.goto(path);
    const section = readerPage.getByRole('region', { name: 'コメント' });
    const send = section.getByRole('button', { name: '送信', exact: true });
    await expect(send).toBeDisabled();
    await section
      .getByRole('textbox', { name: 'コメント' })
      .fill('参考になりました https://example.com/notes');
    await send.click();
    const readerComment = section.locator('.comment-thread').first();
    await expect(readerComment).toContainText('参考になりました');
    await expect(readerComment).toContainText('架空読者-' + key);
    const link = readerComment.getByRole('link', { name: 'https://example.com/notes' });
    await expect(link).toHaveAttribute('rel', 'nofollow ugc noopener noreferrer');
    await expect(link).toHaveAttribute('target', '_blank');

    // The author's bell shows the new comment and leads back to it.
    const ownerPage = await owner.context.newPage();
    await ownerPage.setViewportSize(viewport);
    await ownerPage.goto('/');
    const bell = ownerPage.getByRole('button', { name: 'お知らせ（新しいお知らせがあります）' });
    await expect(bell).toBeVisible();
    await bell.click();
    const notice = ownerPage.getByRole('link', {
      name: new RegExp('架空読者-' + key + 'さんがコメント'),
    });
    await expect(notice).toBeVisible();
    await notice.click();
    await expect(ownerPage).toHaveURL(new RegExp(path + '#comment-'));
    await expect(ownerPage.locator('.comment.is-target')).toContainText('参考になりました');

    // The author replies (one level: a reply has no reply button of its own thread level).
    const ownerSection = ownerPage.getByRole('region', { name: 'コメント' });
    await ownerSection.getByRole('button', { name: '返信', exact: true }).first().click();
    await ownerSection.getByRole('textbox', { name: '返信' }).fill('ありがとう！');
    await ownerSection.getByRole('button', { name: '送信', exact: true }).last().click();
    await expect(ownerSection.locator('.comment-reply')).toContainText('ありがとう！');

    // The author hides the reader's comment, finds it under 非表示 and restores it.
    await ownerSection
      .locator('.comment-thread')
      .first()
      .getByRole('button', { name: 'このコメントのその他の操作' })
      .first()
      .click();
    await ownerPage.getByRole('menuitem', { name: '非表示にする' }).click();
    await expect(ownerSection.getByRole('status')).toHaveText('コメントを非表示にしました。');
    const hiddenToggle = ownerSection.getByRole('button', { name: '非表示 1' });
    await expect(hiddenToggle).toBeVisible();
    const publicList = async () =>
      (await (await anon.request.get('/api/comments/article/' + id)).json()) as {
        comments: { body?: string }[];
      };
    expect((await publicList()).comments.some((c) => c.body?.startsWith('参考になりました'))).toBe(
      false,
    );
    await hiddenToggle.click();
    await ownerSection.getByRole('button', { name: '表示に戻す' }).click();
    await expect(ownerSection.getByRole('status')).toHaveText('コメントを表示に戻しました。');
    expect((await publicList()).comments.some((c) => c.body?.startsWith('参考になりました'))).toBe(
      true,
    );

    // Another reader reports the author's reply with a fixed reason.
    const otherPage = await other.context.newPage();
    await otherPage.setViewportSize(viewport);
    await otherPage.goto(path);
    const otherSection = otherPage.getByRole('region', { name: 'コメント' });
    await otherSection
      .locator('.comment-reply')
      .getByRole('button', { name: 'このコメントのその他の操作' })
      .click();
    await otherPage.getByRole('menuitem', { name: '通報する' }).click();
    const dialog = otherPage.getByRole('dialog', { name: 'コメントの通報' });
    await dialog.getByRole('radio', { name: '宣伝・スパム' }).check();
    await dialog.getByRole('button', { name: '通報する' }).click();
    await expect(otherSection.getByRole('status')).toHaveText('通報を受け付けました。');

    // The reader deletes their comment; the thread keeps a placeholder for the reply.
    await readerPage.reload();
    await section
      .locator('.comment-thread')
      .first()
      .getByRole('button', { name: 'このコメントのその他の操作' })
      .first()
      .click();
    await readerPage.getByRole('menuitem', { name: '削除する' }).click();
    await expect(section.getByText('削除されました')).toBeVisible();
    await expect(section.locator('.comment-reply')).toContainText('ありがとう！');

    for (const page of [readerPage, ownerPage]) {
      const axe = await new AxeBuilder({ page }).include('.comments').analyze();
      expect(
        axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious'),
      ).toEqual([]);
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(width).toBeLessThanOrEqual(page.viewportSize()!.width);
    }
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
