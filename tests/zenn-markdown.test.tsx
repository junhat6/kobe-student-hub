import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownRenderer from '../src/MarkdownRenderer';
import { prepareZennContainers } from '../src/shared/zenn-containers';
import { linkCardTarget, readLinkPreview } from '../src/shared/link-preview';
import { MARKDOWN_NOTATION, writingGuide } from '../worker/agent/guide';

// DECISIONS 2026-11-29「Zenn 式の記法とリンクカード」: one renderer for the editor preview and the
// public article, and the MCP writing guide describes the same notation.
const html = (body: string) => renderToStaticMarkup(<MarkdownRenderer body={body} />);

describe(':::message / :::details', () => {
  it('wraps a message, an alert and details, with or without blank lines', () => {
    const out = html(
      [
        ':::message',
        '補足の**本文**',
        ':::',
        '',
        '::: message alert',
        '- 注意1',
        '- 注意2',
        ':::',
        ':::details 開くと読める',
        '中身',
        '```js',
        ':::',
        '```',
        ':::',
        '後ろの段落',
      ].join('\n'),
    );
    expect(out).toContain(
      '<aside class="msg msg-message" aria-label="メモ"><div class="msg-content"><p>補足の<strong>本文</strong></p></div></aside>',
    );
    expect(out).toContain(
      '<aside class="msg msg-alert" aria-label="注意"><div class="msg-content"><ul>',
    );
    expect(out).toMatch(/<li>注意2<\/li>\s*<\/ul><\/div><\/aside>/);
    expect(out).toContain(
      '<details class="msg-details"><summary>開くと読める</summary><div class="details-content"><p>中身</p>',
    );
    // A ":::" inside a code fence is code, not the end of the container.
    expect(out).toMatch(
      /<code class="hljs language-js">:::\n<\/code><\/pre><\/div><\/div><\/details>\s*<p>後ろの段落<\/p>/,
    );
  });

  it('nests with more colons outside, and keeps footnotes resolving across containers', () => {
    const out = html(
      [
        '::::details 外',
        ':::message',
        '内側[^1]',
        ':::',
        '外の続き',
        '::::',
        '',
        '[^1]: 脚注の本文',
      ].join('\n'),
    );
    expect(out).toMatch(
      /<details class="msg-details"><summary>外<\/summary><div class="details-content"><aside class="msg msg-message"[^>]*><div class="msg-content"><p>内側<sup>/,
    );
    expect(out).toMatch(/<\/aside><p>外の続き<\/p><\/div><\/details>/);
    expect(out).toContain('脚注の本文');
  });

  it('leaves stray or unknown fences as text and escapes the details title', () => {
    expect(html(':::\n本文')).toBe('<p>:::\n本文</p>');
    expect(html(':::note\n本文\n:::')).not.toContain('<aside');
    const out = html(':::details <img src=x onerror=alert(1)> **太字**\n中身\n:::');
    expect(out).toContain('<summary>&lt;img src=x onerror=alert(1)&gt; **太字**</summary>');
    expect(out).not.toContain('<img');
  });

  it('runs an unclosed container to the end, as Zenn does', () => {
    expect(html(':::message\n最後まで')).toContain(
      '<aside class="msg msg-message" aria-label="メモ"><div class="msg-content"><p>最後まで</p></div></aside>',
    );
  });

  it('only adds blank lines outside code fences', () => {
    expect(prepareZennContainers('a\n:::message\nb\n:::\nc')).toBe(
      'a\n\n:::message\n\nb\n\n:::\n\nc',
    );
    expect(prepareZennContainers('```\n:::message\n```')).toBe('```\n:::message\n```');
    expect(prepareZennContainers('本文だけ')).toBe('本文だけ');
  });
});

describe('code block file names', () => {
  it('shows ```lang:path as a file name and keeps the language for highlighting', () => {
    const out = html('```js:src/app.js\nconst a = 1;\n```');
    expect(out).toContain('<div class="code-filename">src/app.js</div>');
    expect(out).toContain('aria-label="コード src/app.js"');
    expect(out).toContain('class="hljs language-js"');
    expect(html('```:Dockerfile\nFROM node\n```')).toContain(
      '<div class="code-filename">Dockerfile</div>',
    );
    expect(html('```js\nx\n```')).not.toContain('code-filename');
  });
});

describe('link cards', () => {
  it('turns a bare URL line into a card that always shows the domain', () => {
    const out = html('https://example.com/post?id=1');
    expect(out).toContain(
      '<a class="link-card" href="https://example.com/post?id=1" target="_blank" rel="nofollow noopener noreferrer">',
    );
    expect(out).toContain('<span class="link-card-host">');
    expect(out).toContain('example.com</span>');
    expect(out).not.toContain('<img');
  });

  it('makes one card per URL line, and none for inline, labelled or listed links', () => {
    expect(html('https://a.example.com\nhttps://b.example.com').match(/link-card"/g)).toHaveLength(
      2,
    );
    for (const body of [
      '前置き https://example.com',
      '[説明](https://example.com)',
      '<https://example.com>',
      '- https://example.com',
      '> https://example.com',
      ':::message\nhttps://example.com\n:::',
    ])
      expect(html(body), body).not.toContain('link-card');
    expect(html(':::details 参考\nhttps://example.com\n:::')).toContain('class="link-card"');
  });

  it('uses the GitHub card for a repository and the click-to-load player for YouTube', () => {
    const github = html('https://github.com/zenn-dev/zenn-editor');
    expect(github).toContain('class="link-card link-card-github"');
    expect(github).toContain('<span class="link-card-title">zenn-dev/zenn-editor</span>');
    expect(html('https://github.com/settings/profile')).not.toContain('link-card-github');
    const youtube = html('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(youtube).toContain('external-embed-youtube');
    expect(youtube).not.toContain('<iframe');
    expect(youtube).not.toContain('link-card');
  });

  it('accepts only same-origin stored image paths from the preview API', () => {
    const key = 'a'.repeat(64);
    expect(readLinkPreview({ title: 't', image: '/api/link-preview/image/' + key })?.image).toBe(
      '/api/link-preview/image/' + key,
    );
    expect(readLinkPreview({ title: 't', image: 'https://evil.example/x.png' })?.image).toBeNull();
    expect(
      readLinkPreview({ title: 't', image: '/api/link-preview/image/../x' })?.image,
    ).toBeNull();
    expect(linkCardTarget('javascript:alert(1)')).toBeNull();
    expect(linkCardTarget('https://user:pw@example.com/')).toBeNull();
  });
});

it('the MCP writing guide describes the same notation', () => {
  const guide = writingGuide('https://hub.example.invalid');
  for (const line of MARKDOWN_NOTATION) expect(guide).toContain(line);
  for (const word of [':::message', ':::message alert', ':::details タイトル', '```js:src/app.js'])
    expect(guide).toContain(word);
});
