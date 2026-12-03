/**
 * How many columns a card list uses, chosen by the viewer per screen (owner request 2026-12-03).
 *
 * The choice is a display preference only, so it stays in this browser (no account needed) and
 * holds no content or identity. A wide list offers 2/3/4 and a narrow one (phones, or the profile
 * column beside the person card) offers 1/2; each width keeps its own choice, so picking 2 columns
 * on a phone does not shrink the PC list. Which set applies is decided by CSS container queries on
 * the list's own width, so the first paint already has the right columns and no JS measures size.
 */
export type CardScreen = 'home' | 'works' | 'search' | 'student' | 'bookmarks';
export const wideColumns = [2, 3, 4] as const;
export const narrowColumns = [1, 2] as const;
export type WideColumns = (typeof wideColumns)[number];
export type NarrowColumns = (typeof narrowColumns)[number];
export type CardColumns = { wide: WideColumns; narrow: NarrowColumns };

/** Close to each list before the choice existed (home 3, works 2, bookmarks 4; phones 1). */
export const defaultColumns: Record<CardScreen, CardColumns> = {
  home: { wide: 3, narrow: 1 },
  works: { wide: 2, narrow: 1 },
  search: { wide: 2, narrow: 1 },
  student: { wide: 2, narrow: 1 },
  bookmarks: { wide: 4, narrow: 1 },
};

const storageKey = (screen: CardScreen) => `ksh:card-columns:${screen}`;

const isWide = (value: unknown): value is WideColumns =>
  (wideColumns as readonly unknown[]).includes(value);
const isNarrow = (value: unknown): value is NarrowColumns =>
  (narrowColumns as readonly unknown[]).includes(value);

export function readCardColumns(screen: CardScreen): CardColumns {
  const fallback = defaultColumns[screen];
  try {
    const raw = window.localStorage.getItem(storageKey(screen));
    if (!raw) return fallback;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return fallback;
    const { wide, narrow } = value as Record<string, unknown>;
    return {
      wide: isWide(wide) ? wide : fallback.wide,
      narrow: isNarrow(narrow) ? narrow : fallback.narrow,
    };
  } catch {
    // Blocked storage or a broken value: the screen's default still lays the list out.
    return fallback;
  }
}

export function writeCardColumns(screen: CardScreen, value: CardColumns) {
  try {
    window.localStorage.setItem(storageKey(screen), JSON.stringify(value));
  } catch {
    // Private windows may refuse storage; the choice then lasts only while the page is open.
  }
}
