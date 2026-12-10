import { bodyValue, expectBody, selectBody } from './helpers/body-editor';
import { fulfillGoogleFormPost } from './helpers/google-form-post';
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { accountMenu } from './helpers/header';
import { encode as pngEncode } from 'fast-png';
import jpeg from 'jpeg-js';
import { readFileSync } from 'node:fs';
const O = 'https://127.0.0.1:8790';
function pixels(width: number, height: number) {
  return Uint8Array.from({ length: width * height * 4 }, (_, i) =>
    i % 4 === 3 ? 255 : (Math.floor(i / 4) % width) % 80 < 4 ? 35 : 235,
  );
}
const screen = Buffer.from(
  pngEncode({ width: 1000, height: 800, channels: 4, data: pixels(1000, 800) }),
);
const photo = Buffer.from(
  jpeg.encode({ width: 1200, height: 800, data: pixels(1200, 800) }, 75).data,
);
async function register(page: Page, info: TestInfo) {
  const provider = /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/,
    actor = `fictional-media-${info.project.name}-${Date.now().toString(36)}`;
  await page.route(provider, async (route) => {
    const u = new URL(route.request().url()),
      state = u.searchParams.get('state')!,
      nonce = u.searchParams.get('nonce')!;
    expect(u.searchParams.get('response_mode')).toBe('form_post');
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
  await profile.getByLabel('表示名', { exact: true }).fill('架空の画像投稿者');
  await profile.getByRole('button', { name: '公開する', exact: true }).click();
  await expect(page.getByRole('button', { name: 'プロフィールを編集', exact: true })).toBeVisible();
}
async function article(page: Page, info: TestInfo) {
  await register(page, info);
  await page.getByRole('link', { name: '記事の管理', exact: true }).click();
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  await page.getByLabel('タイトル', { exact: true }).fill('架空の画像付き記事');
  await page
    .getByLabel('Markdown本文', { exact: true })
    .fill('## 実験の画面\n\n保存した画面を説明します。');
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
}
async function attach(page: Page, mime: 'image/png' | 'image/jpeg', buffer: Buffer) {
  const response = page.waitForResponse(
    (r) =>
      r.request().method() === 'PUT' && new URL(r.url()).pathname.startsWith('/api/private/media/'),
  );
  await page.getByLabel('下書きへ画像を追加', { exact: true }).setInputFiles({
    name: mime === 'image/png' ? 'synthetic-screen.png' : 'synthetic-photo.jpg',
    mimeType: mime,
    buffer,
  });
  const r = await response;
  expect(r.status()).toBe(201);
  const receipt = (await r.json()) as { id: string; width: number; height: number };
  // The newest attachment; an earlier one may already be shown (strict mode would see two).
  await expect(page.locator('.media-attachments img[src^="blob:"]').last()).toBeVisible();
  return receipt;
}
test('real static CSP permits guarded private Blob images and explicit nocookie frames only after consent', async ({
  page,
}, info) => {
  await article(page, info);
  const headers = (await page.request.get('/drafts')).headers();
  const csp = readFileSync('.generation-preview/_headers', 'utf8')
    .split('\n')
    .find((line) => line.startsWith('  Content-Security-Policy: '))!
    .slice('  Content-Security-Policy: '.length);
  expect(headers['content-security-policy']).toBe(csp);
  await page.evaluate(() => {
    const directives: string[] = [];
    Object.defineProperty(window, '__fixtureCspDirectives', { value: directives });
    document.addEventListener('securitypolicyviolation', (event) => {
      directives.push(event.effectiveDirective);
    });
  });
  const externalRequests: string[] = [];
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:8790\/)/, async (route) => {
    externalRequests.push(route.request().url());
    expect(route.request().url()).toBe('https://www.youtube-nocookie.com/embed/AbCdEf12345');
    expect(route.request().headers()['referer']).toBe(O + '/');
    // Browser policy/navigation proof only. No request reaches a vendor or tests playback.
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': "default-src 'none'" },
      body: '<!doctype html><title>Synthetic embedded frame</title><p>Synthetic embedded frame</p>',
    });
  });
  await attach(page, 'image/png', screen);
  const attachment = page.locator('.media-attachments img[src^="blob:"]');
  await expect
    .poll(() =>
      attachment.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    )
    .toBe(true);
  const body = page.getByLabel('Markdown本文', { exact: true });
  await body.fill(
    (await bodyValue(body)) + '\n\n[架空の動画](https://youtu.be/AbCdEf12345?tracking=discarded)',
  );
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page.getByRole('button', { name: 'プレビュー', exact: true }).click();
  const preview = page.getByLabel('Markdownプレビュー', { exact: true });
  const image = preview.locator('img[src^="blob:"]');
  await expect(image).toHaveCount(1);
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  const consent = preview.getByRole('button', { name: 'YouTube動画を読み込む', exact: true });
  await expect(consent).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  expect(externalRequests).toEqual([]);
  await consent.click();
  await expect(
    preview.frameLocator('iframe').getByText('Synthetic embedded frame', { exact: true }),
  ).toBeVisible();
  expect(externalRequests).toEqual(['https://www.youtube-nocookie.com/embed/AbCdEf12345']);
  // A parent re-render (the session recheck on focus, a full-page screenshot) must not close the
  // loaded video or refetch the private image: the Markdown components keep their identity.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(500);
  await expect(preview.locator('iframe')).toHaveCount(1);
  await page.screenshot({
    path: info.outputPath('static-csp-private-image-and-consented-video.png'),
    fullPage: true,
  });
  await preview.getByRole('button', { name: '動画を閉じる', exact: true }).click();
  await expect(preview.locator('iframe')).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, '__fixtureCspDirectives'))).toEqual([]);
});
test('pasted Google マップ embed HTML and an Instagram URL become consent-gated sandboxed frames under the real CSP', async ({
  page,
}, info) => {
  await article(page, info);
  await page.evaluate(() => {
    const directives: string[] = [];
    Object.defineProperty(window, '__fixtureCspDirectives', { value: directives });
    document.addEventListener('securitypolicyviolation', (event) => {
      directives.push(event.effectiveDirective);
    });
  });
  const pb =
    '!1m18!1m12!1m3!1d3280.6!2d135.19!3d34.69!3m3!1m2!1s0x0%3A0x0!2z5Y+N5oi4=!5e0!3m2!1sja!2sjp';
  const map = 'https://www.google.com/maps/embed?pb=' + pb;
  const insta = 'https://www.instagram.com/p/AbC_12-x/embed/';
  const externalRequests: string[] = [];
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:8790\/)/, async (route) => {
    externalRequests.push(route.request().url());
    expect([map, insta]).toContain(route.request().url());
    expect(route.request().headers()['referer']).toBe(O + '/');
    // Synthetic frames only: no request reaches Google or Instagram.
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': "default-src 'none'" },
      body: '<!doctype html><title>Synthetic embedded frame</title><p>Synthetic embedded frame</p>',
    });
  });
  const body = page.getByLabel('Markdown本文', { exact: true });
  {
    const end = (await bodyValue(body)).length;
    await selectBody(body, end, end);
  }
  // What Google マップ「共有 → 地図を埋め込む」 copies. Raw HTML would be dropped, so it becomes one URL line.
  await body.evaluate((area: HTMLElement, html: string) => {
    const data = new DataTransfer();
    data.setData('text/plain', html);
    area.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, `<iframe src="${map}" width="600" height="450" style="border:0;" allowfullscreen="" loading="lazy"></iframe>`);
  await expectBody(body, '## 実験の画面\n\n保存した画面を説明します。\n\n' + map);
  await body.fill(
    (await bodyValue(body)) + '\n\nhttps://www.instagram.com/p/AbC_12-x/?igsh=tracking',
  );
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page.getByRole('button', { name: 'プレビュー', exact: true }).click();
  const preview = page.getByLabel('Markdownプレビュー', { exact: true });
  await expect(preview.getByRole('button', { name: '地図を読み込む', exact: true })).toBeVisible();
  await expect(preview.getByRole('link', { name: 'Instagramで開く', exact: true })).toHaveAttribute(
    'href',
    'https://www.instagram.com/p/AbC_12-x/',
  );
  await expect(page.locator('iframe')).toHaveCount(0);
  expect(externalRequests).toEqual([]);
  await preview.getByRole('button', { name: '地図を読み込む', exact: true }).click();
  await preview.getByRole('button', { name: 'Instagramの投稿を読み込む', exact: true }).click();
  for (const title of ['Google マップ', 'Instagramの投稿']) {
    const frame = preview.locator(`iframe[title="${title}"]`);
    await expect(frame).toHaveAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox',
    );
    await expect(
      preview
        .frameLocator(`iframe[title="${title}"]`)
        .getByText('Synthetic embedded frame', { exact: true }),
    ).toBeVisible();
  }
  expect(externalRequests.sort()).toEqual([map, insta].sort());
  await page.screenshot({
    path: info.outputPath('consented-map-and-instagram.png'),
    fullPage: true,
  });
  expect(await page.evaluate(() => Reflect.get(window, '__fixtureCspDirectives'))).toEqual([]);
});
test('a pasted screenshot is saved privately and its line goes where it was pasted; a dropped GIF is refused without sending (#351)', async ({
  page,
}, info) => {
  await article(page, info);
  const body = page.getByLabel('Markdown本文', { exact: true });
  await expect(page.locator('.media-attachments')).toHaveAttribute('aria-busy', 'false');
  const puts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT' && new URL(r.url()).pathname.startsWith('/api/private/media/'))
      puts.push(r.url());
  });
  // Hold the upload so the place keeps an icon, not a half-made line, while it is saved.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/private\/media\//, async (route) => {
    if (route.request().method() === 'PUT') await held;
    await route.fallback();
  });
  const before = '## 実験の画面\n\n';
  const rest = (await bodyValue(body)).slice(before.length);
  await selectBody(body, before.length, before.length);
  const saved = page.waitForResponse(
    (r) =>
      r.request().method() === 'PUT' && new URL(r.url()).pathname.startsWith('/api/private/media/'),
  );
  await body.evaluate((area: HTMLElement, bytes: number[]) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'image.png', { type: 'image/png' }));
    area.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, Array.from(screen));
  await expect(body.getByRole('img', { name: '画像を保存中', exact: true })).toBeVisible();
  // The pasted picture shows at once from a local object URL while it is saved.
  const pending = body.locator('.editor-upload-preview img[src^="blob:"]');
  await expect(pending).toBeVisible();
  // AI_SHOTS=<dir> saves the screen for a report (fictional local data only).
  if (process.env.AI_SHOTS)
    await page.screenshot({
      path: `${process.env.AI_SHOTS}/00-paste-preview-${test.info().project.name}.png`,
    });
  await expectBody(body, before + rest);
  await body.pressSequentially('前に');
  release();
  const r = await saved;
  expect(r.status()).toBe(201);
  const { id } = (await r.json()) as { id: string };
  await expectBody(body, `${before}前に\n\n![画像](/api/media/${id})\n\n${rest}`);
  await expect(body.getByRole('img', { name: '画像を保存中', exact: true })).toHaveCount(0);
  await expect(pending).toHaveCount(0);
  await expect(page.locator('.media-attachments img[src^="blob:"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'プレビュー', exact: true }).click();
  const image = page.getByLabel('Markdownプレビュー', { exact: true }).locator('img[src^="blob:"]');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  await page.getByRole('button', { name: '編集', exact: true }).click();
  // Not a supported format: refused with a reason, nothing sent, the body is unchanged.
  const text = await bodyValue(body);
  await body.evaluate((area: HTMLElement) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([71, 73, 70, 56])], 'a.gif', { type: 'image/gif' }));
    const box = area.getBoundingClientRect();
    area.dispatchEvent(
      new DragEvent('drop', {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
        clientX: box.left + 20,
        clientY: box.top + 20,
      }),
    );
  });
  await expect(page.locator('.editor-paste-error')).toHaveText('JPEGかPNGの画像だけ入れられます。');
  await expectBody(body, text);
  expect(puts).toHaveLength(1);
});
test('article image stays private until explicit saved-version publication and fresh acquisition stops with owner stop', async ({
  page,
  browser,
}, info) => {
  await article(page, info);
  const image = await attach(page, 'image/png', screen);
  expect(image.width * image.height).toBeLessThanOrEqual(1000000);
  // The bytes are in the private bucket (#12), yet a draft image is still not public.
  const objects = async () =>
    (
      (await (await page.request.get('/__control/media-object?id=' + image.id)).json()) as {
        objects: number;
      }
    ).objects;
  expect(await objects()).toBe(1);
  expect((await page.request.get('/api/media/' + image.id)).status()).toBe(404);
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page
    .locator('.editor-main-heading')
    .getByRole('button', { name: '公開する', exact: true })
    .click();
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  await expect(composer.getByRole('region', { name: '公開する画像の確認' })).toContainText('1枚');
  await composer.getByLabel('記事の概要（300文字以内）').fill('画像で説明する保存版');
  await composer.getByRole('checkbox').check();
  await composer.getByRole('button', { name: '確認した保存済み版を公開', exact: true }).click();
  const link = composer.getByRole('link', { name: 'ログインなしの読者画面を開く' });
  await expect(link).toBeVisible();
  const path = (await link.getAttribute('href'))!;
  const guest = await browser.newContext({
    baseURL: O,
    ignoreHTTPSErrors: true,
    viewport: page.viewportSize() ?? undefined,
  });
  try {
    const reader = await guest.newPage(),
      privateRequests: string[] = [];
    reader.on('request', (r) => {
      if (
        new URL(r.url()).pathname.startsWith('/api/private/') &&
        new URL(r.url()).pathname !== '/api/private/session'
      )
        privateRequests.push(r.url());
    });
    await reader.goto(path);
    const img = reader.locator('.prose img');
    await expect(img).toBeVisible();
    expect(await img.evaluate((e: HTMLImageElement) => e.complete && e.naturalWidth > 0)).toBe(
      true,
    );
    expect(privateRequests).toEqual([]);
    expect((await guest.request.get('/api/media/' + image.id)).headers()['cache-control']).toBe(
      'private, no-store',
    );
    expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await reader.screenshot({ path: info.outputPath('public-article-image.png'), fullPage: true });
    await accountMenu(page, 'マイページ');
    await page
      .getByRole('button', { name: '公開を止める：架空の画像付き記事', exact: true })
      .click();
    const stop = page.getByRole('alertdialog', { name: /の公開を止めますか/ });
    await stop.getByRole('button', { name: '公開を止める', exact: true }).click();
    await expect(stop).toBeHidden();
    await expect(page.getByText(/の公開を止めました/)).toBeVisible();
    expect((await guest.request.get('/api/media/' + image.id)).status()).toBe(404);
    // Still stored: the denial comes from the D1 publication check, not from a missing object.
    expect(await objects()).toBe(1);
  } finally {
    await guest.close();
  }
});
test('project JPEG is resized, privately previewed, explicitly published and then unavailable after owner stop', async ({
  page,
  browser,
}, info) => {
  await register(page, info);
  await page.getByRole('link', { name: '作品を登録', exact: true }).click();
  await page.getByLabel('作品タイトル', { exact: true }).fill('架空の画像作品');
  await page.getByLabel('作品の説明', { exact: true }).fill('画面の制作意図を説明します。');
  await page.getByRole('button', { name: '作品を保存', exact: true }).click();
  await expect(page.getByText('保存済みです。', { exact: false })).toBeVisible();
  const image = await attach(page, 'image/jpeg', photo);
  expect(image.width * image.height).toBeLessThanOrEqual(524288);
  expect(image.width).toBeLessThan(1200);
  expect((await page.request.get('/api/media/' + image.id)).status()).toBe(404);
  await page.getByRole('button', { name: '作品を保存', exact: true }).click();
  await expect(page.getByText('保存済みです。', { exact: false })).toBeVisible();
  // #235: the publish check runs by itself once the saved version matches the input.
  await expect(page.getByRole('button', { name: '作品を公開する', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '作品を公開する', exact: true }).click();
  const link = page.getByRole('link', { name: 'ログインなしで作品を見る' });
  await expect(link).toBeVisible();
  const path = (await link.getAttribute('href'))!;
  const guest = await browser.newContext({
    baseURL: O,
    ignoreHTTPSErrors: true,
    viewport: page.viewportSize() ?? undefined,
  });
  try {
    const reader = await guest.newPage();
    await reader.goto(path);
    const img = reader.locator('.project-description img');
    await expect(img).toBeVisible();
    expect(await img.evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(image.width);
    await reader.screenshot({ path: info.outputPath('public-project-image.png'), fullPage: true });
    await page.goto('/account');
    await page.getByRole('button', { name: '公開を止める：架空の画像作品', exact: true }).click();
    const stop = page.getByRole('alertdialog', { name: /の公開を止めますか/ });
    await stop.getByRole('button', { name: '公開を止める', exact: true }).click();
    await expect(stop).toBeHidden();
    await expect(page.getByText(/の公開を止めました/)).toBeVisible();
    expect((await guest.request.get('/api/media/' + image.id)).status()).toBe(404);
  } finally {
    await guest.close();
  }
});
test('lost upload response keeps the same command for explicit retry; session loss removes and revokes private Blob previews', async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    const original = URL.revokeObjectURL.bind(URL);
    (window as unknown as { revoked: string[] }).revoked = [];
    URL.revokeObjectURL = (url: string) => {
      (window as unknown as { revoked: string[] }).revoked.push(url);
      original(url);
    };
  });
  await article(page, info);
  let commands: string[] = [];
  await page.route('**/api/private/media/articles/*/*', async (route) => {
    commands.push(route.request().url());
    const response = await route.fetch();
    if (commands.length === 1) await route.abort('failed');
    else await route.fulfill({ response });
  });
  await page
    .getByLabel('下書きへ画像を追加', { exact: true })
    .setInputFiles({ name: 'synthetic-screen.png', mimeType: 'image/png', buffer: screen });
  // The existing guard hides all private controls after transport uncertainty.
  // A same-session recheck reveals the retained command; it never retries the upload itself.
  await expect(page.locator('.media-attachments')).toBeHidden();
  await page.getByRole('button', { name: 'ログイン状態を確認', exact: true }).click();
  await expect(
    page.getByText('結果未確定の画像があります。別の画像を送る前に確認してください。'),
  ).toBeVisible();
  expect(commands).toHaveLength(1);
  await page.getByRole('button', { name: '同じ画像の保存を確認・再送', exact: true }).click();
  await expect(page.locator('.media-attachments img[src^="blob:"]')).toBeVisible();
  expect(commands).toHaveLength(2);
  expect(commands[0]).toBe(commands[1]);
  const blob = (await page.locator('.media-attachments img').getAttribute('src'))!;
  await page
    .locator('.media-attachments')
    .screenshot({ path: info.outputPath('private-image-attachment.png') });
  await page.request.get('/__control/expire');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.media-attachments')).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(
        (url) => (window as unknown as { revoked: string[] }).revoked.includes(url),
        blob,
      ),
    )
    .toBe(true);
});
test('unsupported, oversized, unreadable and too-many-pixel images are refused with their own reason before any upload', async ({
  page,
}, info) => {
  await article(page, info);
  const uploads: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT' && new URL(r.url()).pathname.startsWith('/api/private/media/'))
      uploads.push(r.url());
  });
  const input = page.getByLabel('下書きへ画像を追加', { exact: true }),
    status = page.locator('.media-attachments p[aria-live="polite"]');
  await expect(page.locator('.media-attachments')).toHaveAttribute('aria-busy', 'false');
  const ihdr = (width: number, height: number) => {
    const b = Buffer.alloc(64);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).copy(b);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(width, 16);
    b.writeUInt32BE(height, 20);
    return b;
  };
  for (const [file, reason] of [
    [
      { name: 'synthetic.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') },
      'この形式の画像は添付できません。JPEGかPNGの画像を選んでください',
    ],
    [
      {
        name: 'synthetic-huge.png',
        mimeType: 'image/png',
        buffer: Buffer.concat([ihdr(800, 600), Buffer.alloc(12 * 1024 * 1024)]),
      },
      '画像が大きすぎます（12.0 MiB）。12 MiB以内の画像を選んでください。',
    ],
    [
      { name: 'synthetic-text.png', mimeType: 'image/png', buffer: Buffer.from('not an image') },
      '画像の中身をJPEG・PNGとして読み取れませんでした。',
    ],
    [
      { name: 'synthetic-wide.png', mimeType: 'image/png', buffer: ihdr(20000, 1000) },
      '画像の画素数が大きすぎます（20000 × 1000）。1600万画素以内の画像を選んでください。',
    ],
  ] as const) {
    await input.setInputFiles(file);
    await expect(status).toContainText(reason);
    // A refusal is final and local: no pending retry command and the picker stays usable.
    await expect(page.getByText('結果未確定の画像があります。', { exact: false })).toHaveCount(0);
    await expect(input).toBeEnabled();
  }
  expect(uploads).toEqual([]);
  await expect(page.locator('.media-grid figure')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page
    .locator('.media-attachments')
    .screenshot({ path: info.outputPath('refused-image-reason.png') });
});
test('a storage-limit refusal names the limit and leaves no resend command', async ({
  page,
}, info) => {
  await article(page, info);
  const status = page.locator('.media-attachments p[aria-live="polite"]');
  await expect(page.locator('.media-attachments')).toHaveAttribute('aria-busy', 'false');
  // The worker refusal shape is fixed by tests/media.test.ts; here the request is answered with it
  // before reaching the server, so nothing is saved and the UI must not offer a resend.
  await page.route('**/api/private/media/articles/*/*', (route) =>
    route.fulfill({ status: 409, json: { error: 'media_limit', limit: 'owner' } }),
  );
  await page
    .getByLabel('下書きへ画像を追加', { exact: true })
    .setInputFiles({ name: 'synthetic-screen.png', mimeType: 'image/png', buffer: screen });
  await expect(status).toHaveText(
    'あなたが保存できる画像の合計（512枚・64 MiB）に達しました。使っていない下書きの画像を削除してから追加してください。',
  );
  await expect(page.getByText('結果未確定の画像があります。', { exact: false })).toHaveCount(0);
  await expect(page.getByLabel('下書きへ画像を追加', { exact: true })).toBeEnabled();
  await expect(page.locator('.media-grid figure')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page
    .locator('.media-attachments')
    .screenshot({ path: info.outputPath('storage-limit-reason.png') });
});
test('the image panel reads its own list, shows only a short private label, and offers a retry only when the read fails', async ({
  page,
}, info) => {
  let failures = 1;
  await page.route('**/api/private/media/articles/*', (route) => {
    if (route.request().method() === 'GET' && failures > 0) {
      failures -= 1;
      return route.fulfill({ status: 503, body: '' });
    }
    return route.continue();
  });
  await article(page, info);
  const panel = page.locator('.media-attachments'),
    status = panel.locator('p[aria-live="polite"]');
  await expect(panel).toHaveAttribute('aria-busy', 'false');
  await expect(panel.getByText('公開するまで本人だけ', { exact: true })).toBeVisible();
  // Limits and storage rules are not printed up front; they appear only when a file is refused.
  await expect(panel).not.toContainText('512 KiB');
  await expect(panel).not.toContainText('メタデータ');
  await expect(page.getByText('JPEG・PNG画像に対応', { exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '保存済み画像を確認' })).toHaveCount(0);
  await expect(status).toHaveText('保存した画像を読み込めませんでした。');
  await panel.getByRole('button', { name: 'もう一度', exact: true }).click();
  await expect(status).toHaveText('');
  await expect(panel.getByRole('button', { name: 'もう一度', exact: true })).toHaveCount(0);
  await attach(page, 'image/png', screen);
  await expect(status).toHaveText('画像を保存して本文に入れました。位置情報などは消してあります。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await panel.screenshot({ path: info.outputPath('image-panel-after-retry.png') });
});
test('the picker waits for the first image list so a slow list cannot overwrite a just-saved image', async ({
  page,
}, info) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  await page.route('**/api/private/media/articles/*', async (route) => {
    if (route.request().method() === 'GET' && first) {
      first = false;
      await gate;
    }
    return route.continue();
  });
  await article(page, info);
  const panel = page.locator('.media-attachments'),
    input = page.getByLabel('下書きへ画像を追加', { exact: true });
  await expect(panel).toHaveAttribute('aria-busy', 'true');
  await expect(input).toBeDisabled();
  release();
  await expect(panel).toHaveAttribute('aria-busy', 'false');
  await expect(input).toBeEnabled();
  await attach(page, 'image/png', screen);
  await expect(panel.locator('.media-grid figure')).toHaveCount(1);
});
test('an image replaces the chosen 「（写真：…）」 marker, the next marker is chosen, and publishing warns while one is left (#303)', async ({
  page,
}, info) => {
  await article(page, info);
  const body = page.getByLabel('Markdown本文', { exact: true });
  await body.fill('## 店内\n\n（写真：カウンター席）\n\n本文。\n\n（図：待ち時間の比較）');
  const panel = page.locator('.media-attachments'),
    where = panel.getByLabel('入れる場所', { exact: true });
  await expect(where).toHaveValue('1:（写真：カウンター席）');
  await expect(panel).toContainText('写真・図の印が2か所');
  const axe = await new AxeBuilder({ page }).include('.media-attachments').analyze();
  expect(axe.violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await panel.screenshot({ path: info.outputPath('image-panel-marker-target.png') });
  const first = await attach(page, 'image/png', screen);
  await expectBody(
    body,
    `## 店内\n\n![カウンター席](/api/media/${first.id})\n\n本文。\n\n（図：待ち時間の比較）`,
  );
  await expect(panel.locator('p[aria-live="polite"]')).toHaveText(
    '画像を保存して「写真：カウンター席」の位置に入れました。位置情報などは消してあります。',
  );
  await expect(where).toHaveValue('1:（図：待ち時間の比較）');
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await expect(page.locator('.publication-photo-marker-notice')).toContainText('1か所');
  await panel.getByRole('button', { name: '本文へ参照を入れる', exact: true }).click();
  await expectBody(
    body,
    `## 店内\n\n![カウンター席](/api/media/${first.id})\n\n本文。\n\n![待ち時間の比較](/api/media/${first.id})`,
  );
  await expect(where).toHaveCount(0);
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await expect(page.locator('.publication-photo-marker-notice')).toHaveCount(0);
});
test('the public card shows the first body image, the owner picks another, and the frame keeps its ratio (#311)', async ({
  page,
  browser,
}, info) => {
  await article(page, info);
  const first = await attach(page, 'image/png', screen);
  const second = await attach(page, 'image/jpeg', photo);
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click();
  await expect(page.locator('.editor-save-state')).toHaveText('保存済み');
  await page
    .locator('.editor-main-heading')
    .getByRole('button', { name: '公開する', exact: true })
    .click();
  const composer = page.getByRole('region', { name: '保存済み版の公開', exact: true });
  await composer.getByLabel('記事の概要（300文字以内）').fill('カードの画像を選ぶ保存版');
  await composer.getByRole('checkbox').check();
  await composer.getByRole('button', { name: '確認した保存済み版を公開', exact: true }).click();
  await expect(composer.getByRole('link', { name: 'ログインなしの読者画面を開く' })).toBeVisible();
  const chooser = page.getByRole('group', { name: 'カードに出す画像', exact: true });
  await expect(chooser.getByRole('radio', { name: /既定/ })).toBeChecked();
  // #319: the default shows the picture the card gets (the first image), with no explanation.
  await expect(
    chooser.locator('.card-image-option', { hasText: '既定' }).locator('img.content-image'),
  ).toBeVisible();
  await expect(chooser).not.toContainText('選べます');
  const guest = await browser.newContext({
    baseURL: O,
    ignoreHTTPSErrors: true,
    viewport: page.viewportSize() ?? undefined,
  });
  try {
    const reader = await guest.newPage();
    const card = reader.locator('.content-card', { hasText: '架空の画像付き記事' }).first();
    const cardImage = card.locator('.content-card-band img');
    await reader.goto('/search');
    await expect(cardImage).toHaveAttribute('src', '/api/media/' + first.id);
    expect(await cardImage.getAttribute('loading')).toBe('lazy');
    await cardImage.scrollIntoViewIfNeeded();
    await expect
      .poll(() => cardImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBeGreaterThan(0);
    // The frame keeps the card's 2:1 ratio, and the image is cropped to it.
    const box = (await card.locator('.content-card-band').boundingBox())!;
    expect(Math.abs(box.width / box.height - 2)).toBeLessThan(0.05);
    expect(await cardImage.evaluate((img) => getComputedStyle(img).objectFit)).toBe('cover');
    expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    // The owner picks the second image; the public card follows without a new publication.
    const saved = page.waitForResponse(
      (r) =>
        r.request().method() === 'PUT' &&
        new URL(r.url()).pathname.startsWith('/api/private/card-images/articles/'),
    );
    await chooser.getByRole('radio', { name: '2枚目の画像' }).click();
    expect((await saved).status()).toBe(200);
    await expect(chooser.getByRole('radio', { name: '2枚目の画像' })).toBeChecked();
    await expect(chooser.getByRole('status')).toHaveText('カードに出す画像を保存しました。');
    // The success is a check mark; its words are only for screen readers (#319).
    await expect(chooser.getByRole('status').locator('svg')).toBeVisible();
    await expect(chooser.getByRole('status').locator('span')).toHaveClass('sr-only');
    expect(await new AxeBuilder({ page }).include('.card-image-chooser').analyze()).toHaveProperty(
      'violations',
      [],
    );
    await page.screenshot({ path: info.outputPath('card-image-chooser.png'), fullPage: true });
    await chooser.screenshot({ path: info.outputPath('card-image-chooser-detail.png') });
    await reader.reload();
    await expect(cardImage).toHaveAttribute('src', '/api/media/' + second.id);
    await cardImage.scrollIntoViewIfNeeded();
    await expect
      .poll(() => cardImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBeGreaterThan(0);
    await reader.screenshot({ path: info.outputPath('card-image-search.png') });
    // Back to the default.
    await chooser.getByRole('radio', { name: /既定/ }).click();
    await expect(chooser.getByRole('status')).toHaveText('既定に戻しました。');
    await reader.reload();
    await expect(cardImage).toHaveAttribute('src', '/api/media/' + first.id);
  } finally {
    await guest.close();
  }
});
