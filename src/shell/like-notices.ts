import { BoundedReadError, readBoundedJson } from '../shared/http-client';
import type { LikeNotice } from '../like-notice-types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Likes on one's own public articles, from others (DECISIONS 2026-12-01). */
export async function readLikeNotices(fetcher: typeof fetch = fetch): Promise<LikeNotice[]> {
  const v = await readBoundedJson('/api/private/like-notices', {
    fetcher,
    credentials: 'same-origin',
    maxBytes: 64 * 1024,
  });
  if (!obj(v) || !Array.isArray(v.notices) || v.notices.length > 10) throw new BoundedReadError();
  for (const n of v.notices)
    if (
      !obj(n) ||
      typeof n.articleId !== 'string' ||
      !UUID.test(n.articleId) ||
      typeof n.title !== 'string' ||
      Array.from(n.title).length > 200 ||
      typeof n.latestName !== 'string' ||
      !n.latestName ||
      Array.from(n.latestName).length > 80 ||
      !Number.isSafeInteger(n.others) ||
      (n.others as number) < 0 ||
      !Number.isSafeInteger(n.createdAt) ||
      (n.createdAt as number) < 0
    )
      throw new BoundedReadError();
  return v.notices as LikeNotice[];
}

export const likeLine = (n: Pick<LikeNotice, 'latestName' | 'others'>) =>
  n.others > 0
    ? `${n.latestName}さんほか${n.others}人がいいねしました`
    : `${n.latestName}さんがいいねしました`;

// The reader can turn the like lines off from the bell. It is a display preference on this
// device, like the 「既読」 time beside it (notice-seen.ts); nothing is sent anywhere.
const offKey = 'ksh:like-notices-off';
export function likeNoticesOff(): boolean {
  try {
    return window.localStorage.getItem(offKey) === '1';
  } catch {
    return false;
  }
}
export function setLikeNoticesOff(off: boolean) {
  try {
    if (off) window.localStorage.setItem(offKey, '1');
    else window.localStorage.removeItem(offKey);
  } catch {
    // Storage unavailable: the choice lasts until the page is reloaded.
  }
}
