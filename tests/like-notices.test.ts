import { describe, expect, it } from 'vitest';
import { likeLine, readLikeNotices } from '../src/shell/like-notices';

const a = '00000000-0000-4000-8000-00000000000a';
const reply = (body: unknown) =>
  (async () =>
    new Response(JSON.stringify(body), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

describe('like notices in the bell (DECISIONS 2026-12-01)', () => {
  it('says who liked it last and how many others', () => {
    expect(likeLine({ latestName: '三', others: 2 })).toBe('三さんほか2人がいいねしました');
    expect(likeLine({ latestName: '二', others: 0 })).toBe('二さんがいいねしました');
  });
  it('accepts a title of 200 characters with emoji, and rejects anything else in the shape', async () => {
    const title = '🌱'.repeat(200);
    const good = { articleId: a, title, latestName: '一', others: 1, createdAt: 5 };
    expect(await readLikeNotices(reply({ notices: [good] }))).toEqual([good]);
    for (const bad of [
      { ...good, articleId: 'x' },
      { ...good, title: title + '🌱' },
      { ...good, others: -1 },
      { ...good, latestName: '' },
    ])
      await expect(readLikeNotices(reply({ notices: [bad] }))).rejects.toThrow();
    await expect(readLikeNotices(reply({ notices: Array(11).fill(good) }))).rejects.toThrow();
  });
});
