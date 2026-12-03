import { test, expect, type Page } from '@playwright/test';

// Owner request 2026-12-03: the viewer picks how many cards sit side by side, per screen. The list
// is fictional (fulfilled here) so the layout can be measured without publishing anything.
const author = {
  id: 'profile-00000000-0000-4000-8000-000000000001',
  name: '架空の投稿者',
  department: '架空学科',
  year: '2年',
  initials: '架',
};
const card = (n: number) => ({
  entry: {
    id: `00000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`,
    title: `架空の記事 ${n}：列数を切り替えても題名と作者が崩れないかを確かめるための少し長い題名`,
    summary: '架空の要約',
    tags: ['架空'],
    audience: '',
    prerequisite: '',
    outcome: '',
    updatedAt: '2026-12-01',
    publishedAt: '2026-12-01T00:00:00.000Z',
    minutes: 3,
  },
  author,
});

async function fictionalHome(page: Page) {
  await page.route(
    (url) => url.pathname === '/api/discovery',
    (route) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          recent: Array.from({ length: 8 }, (_, i) => card(i + 1)),
          popular: [],
        }),
      }),
  );
}

/** How many cards share the first row: distinct left edges among cards on the top line. */
async function columns(page: Page) {
  const boxes = await page
    .locator('.card-columns > article')
    .evaluateAll((cards) => cards.map((c) => c.getBoundingClientRect()));
  return boxes.filter((b) => Math.abs(b.top - boxes[0].top) < 2).length;
}

const picker = (page: Page) => page.getByRole('group', { name: '一覧の列数' });

test('the column choice applies, is remembered per screen, and fits the width', async ({
  page,
}, info) => {
  await fictionalHome(page);
  await page.goto('/');
  await expect(page.locator('.card-columns > article')).toHaveCount(8);
  const mobile = info.project.name.includes('mobile');
  const group = picker(page);
  if (mobile) {
    // A phone offers 1 or 2; four cards across a phone would be unreadable.
    await expect(group.getByRole('button')).toHaveCount(2);
    await expect(group.getByRole('button', { name: '4列' })).toBeHidden();
    await expect(group.getByRole('button', { name: '1列' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await columns(page)).toBe(1);
    await group.getByRole('button', { name: '2列' }).click();
    expect(await columns(page)).toBe(2);
  } else {
    await expect(group.getByRole('button')).toHaveCount(3);
    await expect(group.getByRole('button', { name: '3列' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await columns(page)).toBe(3);
    // Keyboard: Tab reaches the buttons and Enter picks one.
    await group.getByRole('button', { name: '4列' }).focus();
    await page.keyboard.press('Enter');
    await expect(group.getByRole('button', { name: '4列' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(group.getByRole('button', { name: '3列' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(await columns(page)).toBe(4);
  }
  for (const button of await group.getByRole('button').all()) {
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Remembered after a reload, already on the first paint of the list.
  await page.reload();
  await expect(page.locator('.card-columns > article')).toHaveCount(8);
  expect(await columns(page)).toBe(mobile ? 2 : 4);

  // Another screen keeps its own choice (works starts at its own default, not the home one).
  expect(await page.evaluate(() => localStorage.getItem('ksh:card-columns:works'))).toBeNull();
});

test('a broken or blocked storage falls back to the default columns', async ({ page }, info) => {
  await fictionalHome(page);
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new Error('blocked');
    };
    Storage.prototype.setItem = () => {
      throw new Error('blocked');
    };
  });
  await page.goto('/');
  await expect(page.locator('.card-columns > article')).toHaveCount(8);
  const mobile = info.project.name.includes('mobile');
  expect(await columns(page)).toBe(mobile ? 1 : 3);
  await picker(page).getByRole('button', { name: '2列' }).click();
  expect(await columns(page)).toBe(2);
});
