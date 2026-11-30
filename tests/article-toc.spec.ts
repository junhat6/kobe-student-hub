import { test, expect } from '@playwright/test';

// #354：見出しが 3 つ以上の記事だけ目次を出す。PC は本文の横、モバイルは本文の前の折りたたみ。
// サンプルの git-branches は h2 ×2・h3 ×3、tiny-notes は h2 ×2。

test('the table of contents jumps to a heading and puts its id in the URL', async ({
  page,
  isMobile,
}, info) => {
  await page.goto('/articles/git-branches');
  const heading = page.getByRole('heading', { name: '3. 変更を確認して記録する' });
  await expect(heading).toHaveAttribute('id', '3-変更を確認して記録する');
  const toc = page.getByRole('navigation', { name: '目次' });
  if (isMobile) {
    // Folded before the body, so the first screen stays the article.
    await expect(toc).toBeHidden();
    const fold = page.locator('summary', { hasText: '目次' });
    const box = (await fold.boundingBox())!;
    const body = (await page.locator('.prose').boundingBox())!;
    expect(box.y).toBeLessThan(body.y);
    await fold.click();
  } else {
    await expect(page.locator('.article-toc-inline')).toBeHidden();
    // Beside the body: the body keeps its PC width (DECISIONS 2026-11-26 6).
    const width = await page.locator('.prose').evaluate((e) => e.getBoundingClientRect().width);
    expect(width).toBeGreaterThanOrEqual(720);
    const side = (await toc.boundingBox())!;
    const body = (await page.locator('.prose').boundingBox())!;
    expect(side.x).toBeGreaterThan(body.x + body.width);
  }
  await expect(toc.getByRole('link')).toHaveText([
    '練習用のリポジトリで試す',
    '1. ブランチを作る',
    '2. README.mdを編集して保存する',
    '3. 変更を確認して記録する',
    '気をつけること',
  ]);
  await toc.getByRole('link', { name: '3. 変更を確認して記録する' }).click();
  await expect(page).toHaveURL(/#3-%E5%A4%89/);
  await expect(heading).toBeInViewport();
  // The sticky header does not cover the heading.
  const top = await heading.evaluate((e) => e.getBoundingClientRect().top);
  const header = await page
    .locator('.site-header, header')
    .first()
    .evaluate((e) => e.getBoundingClientRect().bottom);
  expect(top).toBeGreaterThanOrEqual(header);
  await page.screenshot({ path: info.outputPath('toc.png'), scale: 'css' });
});

test('a link with #id opens at that heading', async ({ page }) => {
  await page.goto('/articles/git-branches#' + encodeURIComponent('気をつけること'));
  const heading = page.getByRole('heading', { name: '気をつけること' });
  await expect(heading).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
});

test('a body with two headings shows no table of contents', async ({ page }) => {
  await page.goto('/projects/tiny-notes');
  await expect(page.getByRole('heading', { name: '工夫したいところ' })).toBeVisible();
  await expect(page.locator('.article-toc')).toHaveCount(0);
});
