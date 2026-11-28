import { readBoundedJson } from '../shared/http-client';
import {
  BOOKMARK_CAPACITY,
  BOOKMARK_PAGE,
  isBookmarkReference,
  type BookmarkPage,
  type BookmarkReference,
} from './types';
export class BookmarkClientError extends Error {
  constructor() {
    super('ブックマークを確認できませんでした。');
    this.name = 'BookmarkClientError';
  }
}
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).sort().join(',') === [...keys].sort().join(',');
function validPage(v: unknown): v is BookmarkPage {
  if (
    !exact(v, ['entries', 'nextOffset']) ||
    !Array.isArray(v.entries) ||
    v.entries.length > BOOKMARK_PAGE ||
    !(
      v.nextOffset === null ||
      (Number.isInteger(v.nextOffset) &&
        Number(v.nextOffset) >= BOOKMARK_PAGE &&
        Number(v.nextOffset) <= BOOKMARK_CAPACITY)
    )
  )
    return false;
  const seen = new Set<string>();
  return v.entries.every((r) => {
    if (
      !exact(r, ['kind', 'contentId', 'title']) ||
      !isBookmarkReference({ kind: r.kind, contentId: r.contentId }) ||
      !(
        r.title === null ||
        (typeof r.title === 'string' &&
          r.title.length <= 400 &&
          Array.from(r.title).length <= 200 &&
          !r.title.includes('\0'))
      )
    )
      return false;
    const key = r.kind + ':' + r.contentId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
const validSaved = (v: unknown): v is { saved: boolean } =>
  exact(v, ['saved']) && typeof v.saved === 'boolean';
export function createBookmarkClient(csrfToken: string, fetcher: typeof fetch = fetch) {
  async function request<T>(
    query: string,
    validate: (value: unknown) => value is T,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    let result: unknown;
    try {
      result = await readBoundedJson('/api/private/bookmarks' + query, {
        fetcher,
        credentials: 'same-origin',
        method: body === undefined ? 'GET' : 'PUT',
        maxBytes: 65536,
        signal,
        ...(body === undefined ? {} : { body, csrf: csrfToken }),
      });
    } catch {
      throw new BookmarkClientError();
    }
    if (!validate(result)) throw new BookmarkClientError();
    return result;
  }
  return {
    list: (offset = 0, signal?: AbortSignal) =>
      request(offset ? '?offset=' + offset : '', validPage, undefined, signal),
    saved: async (ref: BookmarkReference, signal?: AbortSignal) => {
      if (!isBookmarkReference(ref)) throw new BookmarkClientError();
      const q = new URLSearchParams({ kind: ref.kind, contentId: ref.contentId });
      return (await request('?' + q.toString(), validSaved, undefined, signal)).saved;
    },
    set: async (ref: BookmarkReference, saved: boolean, signal?: AbortSignal) => {
      if (!isBookmarkReference(ref)) throw new BookmarkClientError();
      return (await request('', validSaved, { ...ref, saved }, signal)).saved;
    },
  };
}
