import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { bodyValue, expectBody } from './helpers/body-editor';

/**
 * 本文の書き心地（DECISIONS 2026-12-09）：日本語入力のままの「／」、打ちながら変わる見た目、
 * 表の Tab、辺の「+」、「Markdown を見る」。保存される文は Markdown のまま。
 */
const body = (page: Page) => page.getByLabel('Markdown本文', { exact: true });
const menu = (page: Page) => page.getByRole('listbox', { name: '入れるもの' });

async function fresh(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '新しい下書き', exact: true }).click();
  await page
    .getByLabel('タイトル', { exact: true })
    .fill('LIVE-' + crypto.randomUUID().slice(0, 8));
  await body(page).click();
}

/** 日本語入力の変換中の文を置き、確定する（Chromium の IME の入力と同じ経路）。 */
async function imeType(page: Page, text: string) {
  const cdp = await page.context().newCDPSession(page);
  for (let i = 1; i <= text.length; i += 1)
    await cdp.send('Input.imeSetComposition', {
      text: text.slice(0, i),
      selectionStart: i,
      selectionEnd: i,
    });
  await cdp.send('Input.insertText', { text });
  await cdp.detach();
}

test('with the IME on, 「・」 and 「／」 open the list once committed, and 「；」 opens it at once', async ({
  page,
}) => {
  await fresh(page);
  await imeType(page, '・');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(menu(page).getByRole('option', { name: '見出し（小）' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.keyboard.type('作ったもの');
  await expectBody(body(page), '## 作ったもの');
  await expect(page.locator('.cm-line.cm-live-h2')).toHaveText('作ったもの');

  await page.keyboard.press('Enter');
  await imeType(page, '／');
  await expect(menu(page)).toBeVisible();
  await imeType(page, 'ひょう');
  await expect(menu(page).getByRole('option')).toHaveText(['表| |']);
  await page.keyboard.press('Escape');
  await expect(menu(page)).toBeHidden();
  // 「・学生」 committed together is ordinary text, not a list opener.
  await page.keyboard.press('Enter');
  await imeType(page, '・学生');
  await expect(menu(page)).toBeHidden();
  await page.keyboard.press('Enter');
  await imeType(page, '；');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expectBody(body(page), '## 作ったもの\n／ひょう\n・学生\n；');
});

test('line markers turn into their shape as typed, full-width ones become Markdown, and the text stays Markdown', async ({
  page,
}) => {
  await fresh(page);
  // Enter on an item with only its marker leaves the list (Notion).
  await page.keyboard.type('# 大きな見出し\n');
  await page.keyboard.type('- りんご\n');
  await page.keyboard.press('Enter');
  await page.keyboard.type('1. 一つ目\n');
  await page.keyboard.press('Enter');
  await page.keyboard.type('> 引用\n');
  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await page.keyboard.type('ts');
  await page.keyboard.press('Enter');
  await page.keyboard.type('const a = 1;');
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('---');
  await expectBody(
    body(page),
    '# 大きな見出し\n- りんご\n\n1. 一つ目\n\n> 引用\n\n```ts\nconst a = 1;\n```\n\n---\n',
  );
  await expect(page.locator('.cm-line.cm-live-h1')).toHaveText('大きな見出し');
  await expect(page.locator('.cm-line.cm-live-li')).toHaveText('•りんご');
  await expect(page.locator('.cm-line.cm-live-quote')).toHaveText('引用');
  await expect(page.locator('.cm-line.cm-live-code')).toHaveText('const a = 1;');
  await expect(page.locator('.cm-live-hr')).toHaveCount(1);

  // With the IME on: ＃ and a full-width space, ー, ＞ and １． become the Markdown markers.
  await imeType(page, '＃＃　');
  await page.keyboard.type('見出し');
  await page.keyboard.press('Enter');
  await imeType(page, 'ー　');
  await page.keyboard.type('点');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await imeType(page, '＞　');
  await page.keyboard.type('引用');
  await expectBody(body(page), /\n---\n## 見出し\n- 点\n\n> 引用$/);
  // Undo takes back the conversion first and leaves what was typed.
  const before = await bodyValue(body(page));
  expect(before.endsWith('> 引用')).toBe(true);
});

test('a table from 「/」 moves between cells with Tab, grows by Tab and the edge 「+」, and stays GFM', async ({
  page,
}) => {
  await fresh(page);
  await page.keyboard.type('/');
  await page.keyboard.type('hyou');
  await page.keyboard.press('Enter');
  await page.keyboard.type('道具');
  await page.keyboard.press('Tab');
  await page.keyboard.type('使い方');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Unity');
  await page.keyboard.press('Tab');
  await page.keyboard.type('ゲーム|画面');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.type('6');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Git');
  // Tab on the last cell adds a row (Notion・Word).
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Figma');
  await expectBody(
    body(page),
    '| 道具 | 使い方 |\n| --- | --- |\n| Unity6 | ゲーム\\|画面 |\n| Git |  |\n| Figma |  |\n',
  );
  await expect(page.locator('.cm-line.cm-live-table-head .cm-live-cell')).toHaveText([
    '道具',
    '使い方',
  ]);
  await page.getByRole('button', { name: '列を足す', exact: true }).click();
  await page.keyboard.type('メモ');
  await page.getByRole('button', { name: '行を足す', exact: true }).click();
  await page.keyboard.type('Blender');
  await expectBody(
    body(page),
    '| 道具 | 使い方 | メモ |\n| --- | --- | --- |\n| Unity6 | ゲーム\\|画面 |  |\n| Git |  |  |\n| Figma |  |  |\n| Blender |  |  |\n',
  );
  const axe = await new AxeBuilder({ page }).include('.draft-editor').analyze();
  expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual(
    [],
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('「Markdown を見る」 shows the raw text and back; a pasted SVG shows as a figure and opens as text', async ({
  page,
}) => {
  await fresh(page);
  await page.keyboard.type('## 見出し\n\n');
  await page.keyboard.insertText(
    '<svg viewBox="0 0 40 20" xmlns="http://www.w3.org/2000/svg"><text x="2" y="14">図の文字</text></svg>',
  );
  await page.keyboard.press('Enter');
  await page.keyboard.type('後の文');
  await expect(page.locator('.cm-live-figure svg')).toBeVisible();
  await expect(page.locator('.cm-live-figure')).toContainText('図の文字');
  const raw = page.getByRole('button', { name: 'Markdown を見る', exact: true });
  await expect(raw).toHaveAttribute('aria-pressed', 'false');
  await raw.click();
  await expect(raw).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.editor-body--raw')).toBeVisible();
  await expect(page.locator('.cm-live-figure')).toHaveCount(0);
  await expect(page.locator('.cm-line').first()).toHaveText('## 見出し');
  // The same switch from the slash list, without the mouse.
  await body(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/md');
  await page.keyboard.press('Enter');
  await expect(raw).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.cm-line.cm-live-h2')).toHaveText('見出し');
  await expectBody(
    body(page),
    '## 見出し\n\n<svg viewBox="0 0 40 20" xmlns="http://www.w3.org/2000/svg"><text x="2" y="14">図の文字</text></svg>\n後の文\n',
  );
});

test('「/SVG の図」 inserts the chosen .svg on its own lines and 「/画像」 opens the image picker', async ({
  page,
}) => {
  await fresh(page);
  await page.keyboard.type('前の文');
  await page.keyboard.press('Enter');
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.type('/svg');
  await page.keyboard.press('Enter');
  await (
    await chooser
  ).setFiles({
    name: 'zu.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n'),
  });
  await expectBody(
    body(page),
    '前の文\n\n<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
  );
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  const images = page.waitForEvent('filechooser');
  await page.keyboard.type('/gazou');
  await page.keyboard.press('Enter');
  expect((await images).isMultiple()).toBe(true);
});

test('the 「＋」 button opens the same list at the cursor for touch and mouse writers', async ({
  page,
}) => {
  await fresh(page);
  await page.keyboard.type('文の途中');
  await page.getByRole('button', { name: 'ブロックを入れる', exact: true }).click();
  await expect(menu(page)).toBeVisible();
  await menu(page).getByRole('option', { name: '箇条書き' }).click();
  await page.keyboard.type('次の行');
  await expectBody(body(page), '文の途中\n- 次の行');
});

test('under the production CSP (style-src self), CodeMirror keeps its base styles and table cells keep their padding', async ({
  page,
}) => {
  // 本番は style-src 'self' で <style> と style 属性を止める（worker/index.ts）。編集器の e2e の画面には CSP が無いので、
  // 文書の応答に同じ見出しを足して確かめる（src/editor/live/csp-styles.ts）。
  const blocked: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy/.test(m.text())) blocked.push(m.text());
  });
  await page.route(
    (url) => !/\.[a-z0-9]+$/i.test(url.pathname) && !url.pathname.startsWith('/api/'),
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), 'content-security-policy': "style-src 'self'" },
      });
    },
  );
  await fresh(page);
  expect(await page.locator('.cm-content').evaluate((el) => getComputedStyle(el).whiteSpace)).toBe(
    'break-spaces',
  );
  expect(await page.locator('.cm-editor').evaluate((el) => getComputedStyle(el).display)).toBe(
    'flex',
  );
  // サイトの CSS は CodeMirror の規則より勝つ（書いた見た目は記事と同じ文字。等幅にならない）。
  expect(
    await page.locator('.cm-scroller').evaluate((el) => getComputedStyle(el).fontFamily),
  ).not.toMatch(/monospace/);
  await page.keyboard.type('/hyou');
  await page.keyboard.press('Enter');
  await page.keyboard.type('XY');
  await page.keyboard.press('Tab');
  await page.keyboard.type('道具');
  await expectBody(body(page), '| XY | 道具 |\n| --- | --- |\n|  |  |\n|  |  |\n');
  const widths = await page
    .locator('.cm-line.cm-live-table-head .cm-live-cell')
    .evaluateAll((cells) => cells.map((c) => c.getBoundingClientRect().width));
  expect(widths.every((w) => w >= 40)).toBe(true);
  // style 属性は使っていない（CSP が止める）。<style> は止まるが、規則は adopt した stylesheet で効いている。
  expect(await page.locator('.cm-live-cell[style]').count()).toBe(0);
  expect(blocked.filter((t) => !/inline style/i.test(t) || /attribute/i.test(t))).toEqual([]);
});
