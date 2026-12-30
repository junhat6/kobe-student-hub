// リンクカードの OGP 取得（DECISIONS 2026-11-29「Zenn 式の記法とリンクカード」）。
//
// 守ること：
// - 取りに行く先は http(s) の既定ポートの名前つきホストだけ。IP リテラル・localhost・.local などの
//   内部向けの名前・このサイト自身には行かない。リダイレクトは手で追い、1 段ごとに同じ検査をする。
// - 時間切れ（ページ 5 秒・画像 4 秒）と大きさの上限（HTML 512KB・画像 1MB）を設ける。
// - 画像はこのサーバーで受け取り、PNG・JPEG・GIF・WebP の先頭バイトを確かめてから D1 に置き、
//   同じオリジンの /api/link-preview/image/<鍵> から sandbox の CSP つきで返す。読者のブラウザが
//   外部の画像を直に読むことはない（SVG は扱わない）。
// - 取ってきた文字は相手のサイトのデータで、画面には文字としてだけ出す。ログには出さない。

import {
  LINK_PREVIEW_IMAGE_PATH,
  LINK_PREVIEW_PATH,
  LINK_PREVIEW_URL_MAX,
  type LinkPreview,
} from '../src/shared/link-preview';

export const LINK_PREVIEW_LIMITS = {
  htmlBytes: 512 * 1024,
  imageBytes: 1_000_000,
  pageTimeoutMs: 5000,
  imageTimeoutMs: 4000,
  redirects: 3,
  okTtlMs: 7 * 24 * 60 * 60 * 1000,
  failedTtlMs: 24 * 60 * 60 * 1000,
  keepMs: 30 * 24 * 60 * 60 * 1000,
} as const;

const USER_AGENT = 'Mozilla/5.0 (compatible; KobeStudentHubLinkCard/1.0)';

// 内部向けにしか使われない名前（RFC 6761・6762・8375 など）。
const INTERNAL_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'home.arpa',
  'test',
  'invalid',
  'example',
  'onion',
];

/** The URL the server may fetch, or null. Never follows the user's port, credentials or IPs. */
export function fetchableUrl(raw: unknown, ownOrigin = ''): URL | null {
  if (typeof raw !== 'string' || raw.length > LINK_PREVIEW_URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (url.username || url.password || url.port) return null;
  // #365: every trailing dot goes ("localhost.." is localhost), and an empty label is refused.
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host.startsWith('[') || host.includes(':') || host.split('.').includes(''))
    return null;
  // Every IPv4 spelling (decimal, octal, hex, short) is normalised to dotted form by the URL parser.
  if (/^[0-9.]+$/.test(host)) return null;
  if (!host.includes('.')) return null;
  if (INTERNAL_SUFFIXES.some((s) => host === s || host.endsWith('.' + s))) return null;
  try {
    if (ownOrigin && host === new URL(ownOrigin).hostname.toLowerCase()) return null;
  } catch {
    return null;
  }
  url.hash = '';
  // #365: the normalised form (percent-encoded) is what is fetched and stored, so bound it too.
  return url.href.length > LINK_PREVIEW_URL_MAX ? null : url;
}

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

/** Follows redirects by hand so every hop passes `fetchableUrl` again. */
async function guardedFetch(
  url: URL,
  fetcher: Fetcher,
  ownOrigin: string,
  accept: string,
  signal: AbortSignal,
): Promise<{ response: Response; url: URL } | null> {
  let current = url;
  for (let hop = 0; hop <= LINK_PREVIEW_LIMITS.redirects; hop += 1) {
    const response = await fetcher(current.href, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { Accept: accept, 'User-Agent': USER_AGENT, 'Accept-Language': 'ja,en;q=0.8' },
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get('Location');
      let next: URL | null = null;
      try {
        next = location ? fetchableUrl(new URL(location, current).href, ownOrigin) : null;
      } catch {
        next = null;
      }
      if (!next) return null;
      current = next;
      continue;
    }
    return { response, url: current };
  }
  return null;
}

/** Reads at most `limit` bytes; `stop` may end early (e.g. once </head> has arrived). */
async function readBounded(
  response: Response,
  limit: number,
  stop?: (latin1: string) => boolean,
): Promise<Uint8Array | null> {
  const declared = response.headers.get('Content-Length');
  if (declared && /^\d+$/.test(declared) && Number(declared) > limit && !stop) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let seen = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = limit - size;
    if (value.byteLength > room) {
      if (!stop) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value.subarray(0, room));
      size += room;
      void reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
    if (stop) {
      seen = (seen.slice(-16) + new TextDecoder('latin1').decode(value)).toLowerCase();
      if (stop(seen)) {
        void reader.cancel().catch(() => {});
        break;
      }
    }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const label =
    /charset\s*=\s*["']?([A-Za-z0-9_.:-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([A-Za-z0-9_.:-]+)/i.exec(head)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8}|#39);/gi, (all, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x') || lower.startsWith('#')) {
      const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : '';
    }
    return ENTITIES[lower] ?? all;
  });
}

/** Plain one-line text: no control or bidi-override characters, collapsed spaces, bounded. */
export function cleanText(value: string, max: number): string {
  const text = decodeEntities(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (let m = re.exec(tag); m; m = re.exec(tag)) {
    const key = m[1].toLowerCase();
    if (!out.has(key)) out.set(key, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

export type ParsedHead = {
  title: string;
  description: string;
  siteName: string;
  image: string | null;
};

/** OGP / Twitter card / <title> from the start of an HTML document. */
export function parseHead(html: string, base: URL): ParsedHead {
  const end = html.search(/<\/head\s*>|<body[\s>]/i);
  const head = (end < 0 ? html : html.slice(0, end)).replace(/<!--[\s\S]*?-->/g, '');
  const meta = new Map<string, string>();
  for (const m of head.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = attributes(m[1]);
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    const content = attrs.get('content');
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] ?? '';
  const pick = (...keys: string[]) => keys.map((k) => meta.get(k)).find((v) => v?.trim()) ?? '';
  const imageRaw = pick('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image');
  let image: string | null = null;
  try {
    image = imageRaw ? new URL(decodeEntities(imageRaw.trim()), base).href : null;
  } catch {
    image = null;
  }
  return {
    title: cleanText(pick('og:title', 'twitter:title') || title, 200),
    description: cleanText(pick('og:description', 'twitter:description', 'description'), 300),
    siteName: cleanText(pick('og:site_name'), 80),
    image,
  };
}

/** The real image type from its first bytes. SVG and everything else are refused. */
export function imageType(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && String.fromCharCode(...b.subarray(0, 6)).match(/^GIF8[79]a$/))
    return 'image/gif';
  if (
    b.length >= 12 &&
    String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...b.subarray(8, 12)) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export type FetchedPreview = {
  title: string;
  description: string;
  siteName: string;
  image: { type: string; bytes: Uint8Array } | null;
};

/** Fetches one page and its image. Null when the page is not reachable HTML. Never throws. */
export async function fetchPreview(
  url: URL,
  fetcher: Fetcher,
  ownOrigin: string,
): Promise<FetchedPreview | null> {
  try {
    const page = await guardedFetch(
      url,
      fetcher,
      ownOrigin,
      'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      AbortSignal.timeout(LINK_PREVIEW_LIMITS.pageTimeoutMs),
    );
    if (!page || !page.response.ok) {
      void page?.response.body?.cancel().catch(() => {});
      return null;
    }
    const type = page.response.headers.get('Content-Type') ?? '';
    if (!/^\s*(text\/html|application\/xhtml\+xml)\b/i.test(type)) {
      void page.response.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readBounded(page.response, LINK_PREVIEW_LIMITS.htmlBytes, (seen) =>
      seen.includes('</head'),
    );
    if (!bytes) return null;
    const parsed = parseHead(decodeHtml(bytes, type), page.url);
    if (!parsed.title && !parsed.description) return null;
    let image: FetchedPreview['image'] = null;
    const imageUrl = parsed.image ? fetchableUrl(parsed.image, ownOrigin) : null;
    if (imageUrl) {
      try {
        const got = await guardedFetch(
          imageUrl,
          fetcher,
          ownOrigin,
          'image/png,image/jpeg,image/webp,image/gif;q=0.9',
          AbortSignal.timeout(LINK_PREVIEW_LIMITS.imageTimeoutMs),
        );
        if (got?.response.ok) {
          const body = await readBounded(got.response, LINK_PREVIEW_LIMITS.imageBytes);
          const real = body ? imageType(body) : null;
          if (body && real) image = { type: real, bytes: body };
        } else void got?.response.body?.cancel().catch(() => {});
      } catch {
        image = null;
      }
    }
    return {
      title: parsed.title,
      description: parsed.description,
      siteName: parsed.siteName,
      image,
    };
  } catch {
    return null;
  }
}

async function urlKey(href: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(href));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type Row = {
  status: 'ok' | 'failed';
  title: string;
  description: string;
  site_name: string;
  has_image: number;
  fetched_at_ms: number;
};

const securityHeaders = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      ...securityHeaders,
      'Cache-Control': 'private, no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

/** No preview for this URL (yet). 204, so a reader's console does not fill with errors. */
function none() {
  return new Response(null, {
    status: 204,
    headers: { ...securityHeaders, 'Cache-Control': 'private, no-store' },
  });
}

/**
 * The places a reader may meet the URL: a currently public article or project. Unpublished drafts
 * are previewed only by a signed-in account (the writer), checked separately.
 */
async function publiclyLinked(db: D1Database, raw: string, target: URL): Promise<boolean> {
  const forms = new Set([raw]);
  try {
    forms.add(decodeURI(raw));
  } catch {
    // keep the raw form only
  }
  for (const form of [...forms]) if (/^http:\/\/www\./i.test(form)) forms.add(form.slice(7));
  // #365: a substring match let any prefix of a public URL ("https://zenn.de") be fetched, and a
  // decoded match let one public URL be fetched under many spellings ("/%61bc"). Only a whole line
  // whose normalised URL is exactly the requested one counts: the line a card is drawn from.
  const sameUrl = (line: string) => {
    try {
      return new URL(/^www\./i.test(line) ? 'http://' + line : line).href === target.href;
    } catch {
      return false;
    }
  };
  const onItsOwnLine = (text: string) => text.split(/\r?\n/).some((line) => sameUrl(line.trim()));
  for (const form of forms) {
    const rows = await db
      .prepare(
        "SELECT body text FROM content WHERE status='published' AND is_sample=0 AND instr(body,?1)>0 UNION ALL SELECT description text FROM project_publications WHERE status='published' AND instr(description,?1)>0 LIMIT 50",
      )
      .bind(form)
      .all<{ text: string }>();
    if (rows.results.some((row) => onItsOwnLine(row.text))) return true;
  }
  return false;
}

export type LinkPreviewOptions = {
  fetcher?: Fetcher;
  clock?: () => number;
  /** Whether a cache miss may be fetched now. Defaults to: public content links it, or `signedIn`. */
  mayFetch?: (request: Request, raw: string, target: URL) => Promise<boolean>;
  /** A live session (the writer previewing a draft). See link-preview-gate.ts. */
  signedIn?: (request: Request) => Promise<boolean>;
};

/** GET /api/link-preview?url=… and GET /api/link-preview/image/<key>. Anonymous reads. */
export function createLinkPreviewHandler(
  db: D1Database,
  origin: string,
  options: LinkPreviewOptions = {},
) {
  const clock = options.clock ?? Date.now;
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  // Only "is a writer signed in" is asked of the session; nothing private is read or written here.
  const signedIn = options.signedIn ?? (async () => false);
  const mayFetch =
    options.mayFetch ??
    (async (request: Request, raw: string, target: URL) =>
      (await publiclyLinked(db, raw, target)) || (await signedIn(request)));

  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const imageRoute = url.pathname.startsWith(LINK_PREVIEW_IMAGE_PATH);
    if (url.pathname !== LINK_PREVIEW_PATH && !imageRoute) return null;
    if (request.method !== 'GET') {
      const response = json({ error: 'method_not_allowed' }, 405);
      response.headers.set('Allow', 'GET');
      return response;
    }
    try {
      if (imageRoute) {
        const key = url.pathname.slice(LINK_PREVIEW_IMAGE_PATH.length);
        if (!/^[0-9a-f]{64}$/.test(key) || url.search) return json({ error: 'not_found' }, 404);
        const row = await db
          .prepare(
            "SELECT image, image_type FROM link_previews WHERE url_key=? AND status='ok' AND image IS NOT NULL",
          )
          .bind(key)
          .first<{ image: ArrayBuffer | number[]; image_type: string }>();
        const bytes = row ? new Uint8Array(row.image as ArrayBuffer) : null;
        const type = bytes ? imageType(bytes) : null;
        if (!bytes || !type || type !== row!.image_type) return json({ error: 'not_found' }, 404);
        return new Response(bytes, {
          headers: {
            ...securityHeaders,
            'Content-Type': type,
            'Content-Disposition': 'inline',
            'Cache-Control': 'public, max-age=86400',
          },
        });
      }

      const params = [...url.searchParams.keys()];
      const raw = url.searchParams.get('url');
      if (params.length !== 1 || params[0] !== 'url' || !raw)
        return json({ error: 'invalid' }, 400);
      const target = fetchableUrl(raw, origin);
      if (!target) return none();
      const key = await urlKey(target.href);
      const now = clock();
      const row = await db
        .prepare(
          'SELECT status,title,description,site_name,image IS NOT NULL has_image,fetched_at_ms FROM link_previews WHERE url_key=?',
        )
        .bind(key)
        .first<Row>();
      const fresh =
        row &&
        now - row.fetched_at_ms <
          (row.status === 'ok' ? LINK_PREVIEW_LIMITS.okTtlMs : LINK_PREVIEW_LIMITS.failedTtlMs);
      const answer = (r: Row) =>
        r.status === 'ok'
          ? json({
              title: r.title,
              description: r.description,
              siteName: r.site_name,
              image: r.has_image ? LINK_PREVIEW_IMAGE_PATH + key : null,
            } satisfies LinkPreview)
          : none();
      if (row && fresh) return answer(row);
      if (!(await mayFetch(request, raw, target))) {
        return row ? answer(row) : none();
      }
      const got = await fetchPreview(target, fetcher, origin);
      const next: Row = got
        ? {
            status: 'ok',
            title: got.title,
            description: got.description,
            site_name: got.siteName,
            has_image: got.image ? 1 : 0,
            fetched_at_ms: now,
          }
        : {
            status: 'failed',
            title: '',
            description: '',
            site_name: '',
            has_image: 0,
            fetched_at_ms: now,
          };
      await db
        .prepare(
          'INSERT INTO link_previews(url_key,url,status,title,description,site_name,image,image_type,fetched_at_ms) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(url_key) DO UPDATE SET url=excluded.url,status=excluded.status,title=excluded.title,description=excluded.description,site_name=excluded.site_name,image=excluded.image,image_type=excluded.image_type,fetched_at_ms=excluded.fetched_at_ms',
        )
        .bind(
          key,
          target.href,
          next.status,
          next.title,
          next.description,
          next.site_name,
          got?.image ? got.image.bytes : null,
          got?.image ? got.image.type : null,
          now,
        )
        .run();
      return answer(next);
    } catch {
      return json({ error: 'not_available' }, 503);
    }
  };
}

/** Cron: forgets previews (and their image copies) not refreshed for 30 days. */
export async function pruneLinkPreviews(db: D1Database, now = Date.now()) {
  await db
    .prepare('DELETE FROM link_previews WHERE fetched_at_ms<?')
    .bind(now - LINK_PREVIEW_LIMITS.keepMs)
    .run();
}
