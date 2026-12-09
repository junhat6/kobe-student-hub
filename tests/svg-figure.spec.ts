import { test, expect } from '@playwright/test';
import { BRANCH_FIGURE, FLOW_FIGURE, HOSTILE_FIGURE } from './fixtures/svg-figures';

// 本文に貼った SVG（DECISIONS 2026-12-09）：見本の記事の本文に試験の図を足して、実際のブラウザで確かめる。
// 幅（PC・スマホ）は playwright.config の 2 つの project が受け持つ。暗い配色は colorScheme で試す。
const body = [
  '## 図の例',
  FLOW_FIGURE,
  '背景を持たない図：',
  BRANCH_FIGURE,
  '```svg\n<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>\n```',
  HOSTILE_FIGURE,
].join('\n\n');

for (const scheme of ['light', 'dark'] as const) {
  test(`draws pasted SVG inside the article width, readable in ${scheme}`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    const outside: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('example.com')) outside.push(r.url());
    });
    await page.route('**/api/catalog', async (route) => {
      const response = await route.fetch();
      const catalog = await response.json();
      catalog.entries = catalog.entries.map((e: { id: string; body: string }) =>
        e.id === 'git-branches' ? { ...e, body } : e,
      );
      await route.fulfill({ response, json: catalog });
    });
    await page.goto('/articles/git-branches');
    const figures = page.locator('.prose figure.svg-figure');
    await expect(figures).toHaveCount(3);
    await expect(page.getByRole('img', { name: '記事ができるまでの流れ' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'ブランチを分けて試す' })).toBeVisible();
    // コードブロックの中は文字のまま。
    await expect(page.locator('.code-block pre').first()).toContainText('<svg viewBox="0 0 1 1">');
    // 危ないものは DOM に無い。外への読み込みもダイアログも起きない。
    const svgHtml = await figures.evaluateAll((list) => list.map((f) => f.innerHTML).join(''));
    expect(svgHtml).not.toMatch(/script|foreignObject|<image|on[a-z]+=|javascript|example\.com/i);
    expect(await page.title()).not.toContain('記事ができるまで');

    // 横にはみ出さない：図は記事の幅に収まり、縦横比 680:440 を保つ。
    const prose = (await page.locator('.prose').boundingBox())!;
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(pageWidth).toBeLessThanOrEqual(page.viewportSize()!.width);
    for (const name of ['記事ができるまでの流れ', 'ブランチを分けて試す']) {
      const svg = (await page.getByRole('img', { name }).boundingBox())!;
      expect(svg.x).toBeGreaterThanOrEqual(prose.x - 0.5);
      expect(svg.x + svg.width).toBeLessThanOrEqual(prose.x + prose.width + 0.5);
      expect(Math.abs(svg.height / svg.width - 440 / 680)).toBeLessThan(0.01);
    }
    // 直書きの width="640" より広げない。
    const flow = (await page.getByRole('img', { name: '記事ができるまでの流れ' }).boundingBox())!;
    expect(flow.width).toBeLessThanOrEqual(640.5);

    // 暗い配色でも、図は明るい地の枠に載り、地の色を持たない図の文字（currentColor）は濃い色のまま。
    const colors = await page.getByRole('img', { name: 'ブランチを分けて試す' }).evaluate((svg) => {
      const frame = getComputedStyle(svg.parentElement!);
      return { background: frame.backgroundColor, text: getComputedStyle(svg).color };
    });
    expect(colors.background).toBe('rgb(255, 255, 255)');
    expect(colors.text).toBe('rgb(20, 26, 34)');

    await figures.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`svg-${scheme}.png`), fullPage: true });
    expect(dialogs).toEqual([]);
    expect(outside).toEqual([]);
  });
}
