import { isReadingReference, type ReadingReference } from '../history/types';

/** A bookmark points at the same public references as reading history. */
export type BookmarkReference = ReadingReference;
export const isBookmarkReference = isReadingReference;
export const BOOKMARK_CAPACITY = 500;
export const BOOKMARK_PAGE = 30;
export interface BookmarkEntry extends BookmarkReference {
  /** null when the target is no longer public; the owner can still remove it. */
  title: string | null;
}
export interface BookmarkPage {
  entries: BookmarkEntry[];
  nextOffset: number | null;
}
export function isBookmarkChange(value: unknown): value is BookmarkReference & { saved: boolean } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    Object.keys(v).sort().join(',') === 'contentId,kind,saved' &&
    typeof v.saved === 'boolean' &&
    isBookmarkReference({ kind: v.kind, contentId: v.contentId })
  );
}
