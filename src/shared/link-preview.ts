// リンクカード（DECISIONS 2026-11-29「Zenn 式の記法とリンクカード」）の、ブラウザとサーバーで共有する形。

/** What /api/link-preview returns. All text is the other site's data, shown as plain text only. */
export type LinkPreview = {
  title: string;
  description: string;
  siteName: string;
  /** Same-origin path of the stored copy of the page's image, or null. Never the other site's URL. */
  image: string | null;
};

export const LINK_PREVIEW_PATH = '/api/link-preview';
export const LINK_PREVIEW_IMAGE_PATH = '/api/link-preview/image/';
export const LINK_PREVIEW_URL_MAX = 2048;

export type LinkCardTarget = {
  href: string;
  /** Shown on every card so the reader sees which site the link leaves for (punycode for IDN). */
  host: string;
  github: { owner: string; repo: string } | null;
};

// github.com の第一階層のうち、ユーザー・組織ではないもの（リポジトリのカードにしない）。
const GITHUB_RESERVED = new Set([
  'about',
  'apps',
  'collections',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'settings',
  'signup',
  'sponsors',
  'topics',
  'trending',
]);

function githubRepo(url: URL): LinkCardTarget['github'] {
  if (url.hostname !== 'github.com' || url.search || url.hash) return null;
  const m = /^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(
    url.pathname,
  );
  if (!m || GITHUB_RESERVED.has(m[1].toLowerCase()) || /^\.+$/.test(m[2])) return null;
  return { owner: m[1], repo: m[2] };
}

/** An http(s) URL a card may point at, or null (the line then stays an ordinary link). */
export function linkCardTarget(value: unknown): LinkCardTarget | null {
  if (typeof value !== 'string' || value.length > LINK_PREVIEW_URL_MAX) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return { href: url.href, host: url.host, github: githubRepo(url) };
  } catch {
    return null;
  }
}

/** Narrows an API answer to the public shape; anything else is treated as no preview. */
export function readLinkPreview(value: unknown): LinkPreview | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const text = (x: unknown, max: number) => (typeof x === 'string' ? x.slice(0, max) : '');
  const image =
    typeof v.image === 'string' &&
    v.image.startsWith(LINK_PREVIEW_IMAGE_PATH) &&
    /^[0-9a-f]{64}$/.test(v.image.slice(LINK_PREVIEW_IMAGE_PATH.length))
      ? v.image
      : null;
  return {
    title: text(v.title, 200),
    description: text(v.description, 300),
    siteName: text(v.siteName, 80),
    image,
  };
}
