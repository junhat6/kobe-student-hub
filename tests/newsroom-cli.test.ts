import { describe, expect, it } from 'vitest';
import {
  allowedOrigin,
  parseArgs,
  parseTags,
  splitTitle,
  summaryFrom,
  // @ts-expect-error plain ESM script without type declarations
} from '../scripts/newsroom.mjs';

describe('scripts/newsroom.mjs (Hub の AI 記者の道具)', () => {
  it('reads the command and --name value pairs, and refuses a flag without a value', () => {
    expect(parseArgs(['publish', '--body-file', 'a.md', '--tags', 'x,y'])).toEqual({
      command: 'publish',
      options: { 'body-file': 'a.md', tags: 'x,y' },
    });
    expect(() => parseArgs(['publish', '--title'])).toThrow();
    expect(() => parseArgs(['publish', 'stray'])).toThrow();
  });
  it('takes the leading # heading as the title and removes it from the body', () => {
    expect(splitTitle('# 今週のハブ\n\n本文です\n')).toEqual({
      title: '今週のハブ',
      body: '本文です\n',
    });
    expect(splitTitle('本文だけ')).toEqual({ title: null, body: '本文だけ' });
    expect(splitTitle('## 小見出し\n本文').title).toBeNull();
  });
  it('makes a summary from the first prose paragraph, skipping headings, code and lists', () => {
    expect(
      summaryFrom(
        '## 見出し\n\n```js\nx\n```\n\n- 箇条\n\n最初の **段落** と [リンク](https://e.invalid)。',
      ),
    ).toBe('最初の 段落 と リンク。');
    expect(Array.from(summaryFrom('あ'.repeat(300))!).length).toBe(120);
    expect(summaryFrom('## だけ')).toBeNull();
  });
  it('sends the key only to production or a local dev server', () => {
    expect(allowedOrigin('https://hub.junhat6.com')).toBe(true);
    expect(allowedOrigin('http://localhost:8787')).toBe(true);
    expect(allowedOrigin('http://127.0.0.1:8787')).toBe(true);
    expect(allowedOrigin('https://evil.example')).toBe(false);
    expect(allowedOrigin('http://hub.junhat6.com')).toBe(false);
    expect(allowedOrigin('https://hub.junhat6.com.evil.example')).toBe(false);
    expect(allowedOrigin('http://localhost.evil.example')).toBe(false);
  });
  it('splits tags on commas, trimmed and without duplicates', () => {
    expect(parseTags(' AI, ハブ ,AI,,')).toEqual(['AI', 'ハブ']);
    expect(parseTags(undefined)).toEqual([]);
  });
});
