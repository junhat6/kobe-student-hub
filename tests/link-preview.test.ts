import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyFixtureMigrations } from './helpers/migrations';
import {
  LINK_PREVIEW_LIMITS,
  cleanText,
  createLinkPreviewHandler,
  fetchableUrl,
  imageType,
  parseHead,
  pruneLinkPreviews,
} from '../worker/link-preview';

// DECISIONS 2026-11-29「Zenn 式の記法とリンクカード」: the server fetches OGP for link cards with
// SSRF guards, time and size bounds, stores it in D1 and serves image copies from this origin.
const O = 'https://hub.example.invalid';
const NOW = 1_800_000_000_000;
let mf: Miniflare, db: D1Database;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("local")}}',
      compatibilityDate: '2026-11-03',
      d1Databases: ['DB'],
    }),
  );
  db = await mf.getD1Database('DB');
  await applyFixtureMigrations(db);
});
afterAll(() => mf.dispose());
beforeEach(async () => {
  await db.prepare('DELETE FROM link_previews').run();
});

type Calls = string[];
function site(pages: Record<string, () => Response>, calls: Calls) {
  return async (input: string, init: RequestInit) => {
    calls.push(input);
    expect(init.redirect).toBe('manual');
    const page = pages[input];
    if (!page) throw Error('Unexpected outbound ' + input);
    return page();
  };
}
const htmlPage =
  (body: string, type = 'text/html; charset=utf-8') =>
  () =>
    new Response(body, { headers: { 'Content-Type': type } });
const get = (path: string, init: RequestInit = {}) => new Request(O + path, init);
const ask = (url: string) => get('/api/link-preview?url=' + encodeURIComponent(url));

describe('fetchableUrl', () => {
  it('refuses private, internal, literal-IP, credentialed, odd-port and own-origin targets', () => {
    for (const url of [
      'http://localhost/',
      'http://LOCALHOST./',
      'http://app.localhost/',
      'http://127.0.0.1/',
      'http://2130706433/',
      'http://0x7f.1/',
      'http://10.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://printer.local/',
      'http://metadata.google.internal/',
      'http://router.home.arpa/',
      'http://intranet/',
      'https://user:pw@example.com/',
      'https://example.com:8443/',
      'ftp://example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      O + '/articles/x',
      // #365: more than one trailing dot, and empty labels.
      'http://localhost../',
      'http://metadata.google.internal../',
      'http://foo.local../',
      'https://hub.example.invalid../',
      'https://a..example.com/',
      // #365: short as written, over the bound once percent-encoded.
      'https://a.example.com/' + 'あ'.repeat(600),
      'https://example.com/' + 'a'.repeat(2100),
    ])
      expect(fetchableUrl(url, O), url).toBeNull();
    expect(fetchableUrl('https://example.com/a#frag', O)?.href).toBe('https://example.com/a');
    expect(fetchableUrl('http://www.example.org/', O)?.href).toBe('http://www.example.org/');
  });
});

describe('parseHead', () => {
  it('reads OGP before Twitter and <title>, decodes entities and strips control characters', () => {
    const parsed = parseHead(
      `<html><head><title>タイトル要素</title>
      <meta property="og:title" content="OGP &amp; タイトル">
      <meta name='twitter:title' content='twitter'>
      <meta content="説明&#x3002;\u202e逆向き" name="description">
      <meta property="og:site_name" content="例のサイト">
      <meta property="og:image" content="/img/card.png">
      </head><body><meta property="og:title" content="本文の中は読まない"></body></html>`,
      new URL('https://example.com/post/1'),
    );
    expect(parsed).toEqual({
      title: 'OGP & タイトル',
      description: '説明。 逆向き',
      siteName: '例のサイト',
      image: 'https://example.com/img/card.png',
    });
    expect(parseHead('<title> 予備 </title>', new URL('https://e.com/')).title).toBe('予備');
    expect(Array.from(cleanText('あ'.repeat(500), 200))).toHaveLength(200);
  });
  it('recognises only PNG, JPEG, GIF and WebP by their bytes', () => {
    expect(imageType(PNG)).toBe('image/png');
    expect(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(imageType(new TextEncoder().encode('GIF89a....'))).toBe('image/gif');
    expect(imageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(imageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">'))).toBe(
      null,
    );
  });
});

describe('/api/link-preview', () => {
  it('fetches once, caches in D1 and serves the stored image from this origin only', async () => {
    const calls: Calls = [];
    const handler = createLinkPreviewHandler(db, O, {
      clock: () => NOW,
      mayFetch: async () => true,
      fetcher: site(
        {
          'https://example.com/post': htmlPage(
            '<head><meta property="og:title" content="記事"><meta property="og:image" content="https://cdn.example.com/c.png"></head>',
          ),
          'https://cdn.example.com/c.png': () =>
            new Response(PNG, { headers: { 'Content-Type': 'image/png' } }),
        },
        calls,
      ),
    });
    const first = await handler(ask('https://example.com/post'));
    expect(first?.status).toBe(200);
    expect(first?.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await first!.json()) as { title: string; image: string };
    expect(body.title).toBe('記事');
    expect(body.image).toMatch(/^\/api\/link-preview\/image\/[0-9a-f]{64}$/);
    expect(calls).toEqual(['https://example.com/post', 'https://cdn.example.com/c.png']);

    const again = await handler(ask('https://example.com/post'));
    expect(((await again!.json()) as { title: string }).title).toBe('記事');
    expect(calls).toHaveLength(2);

    const image = await handler(get(body.image));
    expect(image?.status).toBe(200);
    expect(image?.headers.get('Content-Type')).toBe('image/png');
    expect(image?.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(image?.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await image!.arrayBuffer())).toEqual(PNG);
    expect((await handler(get('/api/link-preview/image/' + 'f'.repeat(64))))?.status).toBe(404);
  });

  it('re-checks every redirect hop and refuses one into a private address', async () => {
    const calls: Calls = [];
    const handler = createLinkPreviewHandler(db, O, {
      clock: () => NOW,
      mayFetch: async () => true,
      fetcher: site(
        {
          'https://short.example.com/x': () =>
            new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/admin' } }),
        },
        calls,
      ),
    });
    expect((await handler(ask('https://short.example.com/x')))?.status).toBe(204);
    expect(calls).toEqual(['https://short.example.com/x']);
  });

  it('does not keep SVG or non-HTML answers, and refuses oversized images', async () => {
    const calls: Calls = [];
    const big = new Uint8Array(LINK_PREVIEW_LIMITS.imageBytes + 1);
    big.set(PNG);
    const handler = createLinkPreviewHandler(db, O, {
      clock: () => NOW,
      mayFetch: async () => true,
      fetcher: site(
        {
          'https://a.example.com/': htmlPage(
            '<meta property="og:title" content="A"><meta property="og:image" content="https://a.example.com/i.svg">',
          ),
          'https://a.example.com/i.svg': () =>
            new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
              headers: { 'Content-Type': 'image/png' },
            }),
          'https://b.example.com/': htmlPage(
            '<meta property="og:title" content="B"><meta property="og:image" content="https://b.example.com/big.png">',
          ),
          'https://b.example.com/big.png': () => new Response(big),
          'https://c.example.com/file.zip': htmlPage('<title>zip</title>', 'application/zip'),
        },
        calls,
      ),
    });
    const a = (await (await handler(ask('https://a.example.com/')))!.json()) as {
      image: unknown;
    };
    expect(a.image).toBeNull();
    const b = (await (await handler(ask('https://b.example.com/')))!.json()) as {
      image: unknown;
    };
    expect(b.image).toBeNull();
    expect((await handler(ask('https://c.example.com/file.zip')))?.status).toBe(204);
  });

  it('does not fetch a URL that no public page links and no signed-in writer asks for', async () => {
    const calls: Calls = [];
    const handler = createLinkPreviewHandler(db, O, {
      clock: () => NOW,
      fetcher: site({}, calls),
    });
    expect((await handler(ask('https://example.com/unlinked')))?.status).toBe(204);
    expect(calls).toEqual([]);
  });

  it('answers only GET with exactly one url parameter, and forgets rows after 30 days', async () => {
    const handler = createLinkPreviewHandler(db, O, {
      clock: () => NOW,
      mayFetch: async () => true,
      fetcher: site({ 'https://example.com/': htmlPage('<title>t</title>') }, []),
    });
    expect((await handler(get('/api/link-preview?url=a&x=1')))?.status).toBe(400);
    expect((await handler(get('/api/link-preview', { method: 'POST' })))?.status).toBe(405);
    expect(await handler(get('/api/other'))).toBeNull();
    await handler(ask('https://example.com/'));
    await pruneLinkPreviews(db, NOW + LINK_PREVIEW_LIMITS.keepMs - 1);
    expect(
      (await db.prepare('SELECT COUNT(*) n FROM link_previews').first<{ n: number }>())?.n,
    ).toBe(1);
    await pruneLinkPreviews(db, NOW + LINK_PREVIEW_LIMITS.keepMs + 1);
    expect(
      (await db.prepare('SELECT COUNT(*) n FROM link_previews').first<{ n: number }>())?.n,
    ).toBe(0);
  });

  it('lets an anonymous reader fetch only a URL that stands on its own line in a public body (#365)', async () => {
    await db
      .prepare(
        "INSERT OR IGNORE INTO public_profiles(id,display_name,department,year_label,bio,initials) VALUES('lp-author','架空','','','','架')",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO content(id,kind,title,summary,body,tags_json,author_id,audience,prerequisite,outcome,updated_at,minutes,related_ids_json,status,is_sample) VALUES('lp-1','article','t','s',?,'[]','lp-author','','','','2026-11-29',1,'[]','published',0)",
      )
      .bind('前置き\nhttps://zenn.dev/someone/articles/abcdef  \n後ろ')
      .run();
    try {
      const calls: Calls = [];
      const handler = createLinkPreviewHandler(db, O, {
        clock: () => NOW,
        fetcher: site(
          { 'https://zenn.dev/someone/articles/abcdef': htmlPage('<title>記事</title>') },
          calls,
        ),
      });
      expect((await handler(ask('https://zenn.de')))?.status).toBe(204);
      expect((await handler(ask('https://zenn.dev/someone/articles/a')))?.status).toBe(204);
      // #365: another spelling of the same public URL is not a second fetch target.
      expect((await handler(ask('https://zenn.dev/someone/articles/%61bcdef')))?.status).toBe(204);
      expect(calls).toEqual([]);
      expect((await handler(ask('https://zenn.dev/someone/articles/abcdef')))?.status).toBe(200);
      expect(calls).toEqual(['https://zenn.dev/someone/articles/abcdef']);
    } finally {
      await db.prepare("DELETE FROM content WHERE id='lp-1'").run();
    }
  });
});
