import { describe, expect, it } from 'vitest';
import { ChangeSet, Text } from '@codemirror/state';
import {
  applySlashItem,
  filterSlashItems,
  matchLeadingWideMarker,
  matchTypedMarkup,
  parseLines,
  SLASH_ITEMS,
  svgLineRanges,
} from '../src/editor/live/markdown-lines';
import {
  escapeTableInput,
  parseTableRow,
  tableColumnInsert,
  TABLE_TEMPLATE,
} from '../src/editor/live/table';
import { askPrompt } from '../src/editor/chat/ask-prompt';
import { WRITING_CHAT_LIMITS } from '../src/shared/writing-chat';

const kinds = (text: string) => parseLines(text.split('\n')).map((line) => line.kind);

describe('parseLines (本文の書き心地)', () => {
  it('reads headings, lists, quotes, rules, fences, tables, boxes, images and memos', () => {
    const text = [
      '## 見出し',
      '- 点',
      '1. 番号',
      '- [x] 済み',
      '> 引用',
      '---',
      '```ts',
      '# コメント',
      '```',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      ':::message',
      '中身',
      ':::',
      '![画像](/media/x.png)',
      '（AIメモ：ここは本人の言葉で）',
      '\\# 記号のまま',
      'ふつうの文',
    ].join('\n');
    expect(kinds(text)).toEqual([
      'heading',
      'bullet',
      'ordered',
      'todo',
      'quote',
      'rule',
      'fence',
      'code',
      'fence',
      'table',
      'table',
      'table',
      'box-edge',
      'box',
      'box-edge',
      'image',
      'memo',
      'escaped',
      'paragraph',
    ]);
  });

  it('leaves an unclosed fence and an unclosed box as text', () => {
    expect(kinds('```\n# 見出し')).toEqual(['paragraph', 'heading']);
    expect(kinds(':::message\n文')).toEqual(['paragraph', 'paragraph']);
  });

  it('marks the lines of a pasted SVG figure the same way the article splits them', () => {
    const text = '前\n<svg viewBox="0 0 10 10">\n<rect width="10" height="10"/>\n</svg>\n後';
    expect(svgLineRanges(text)).toEqual([{ first: 1, last: 3 }]);
    expect(kinds(text)).toEqual(['paragraph', 'svg', 'svg', 'svg', 'paragraph']);
    // Inside a code block an SVG stays text, as in the article.
    expect(kinds('```\n<svg>\n</svg>\n```')).toEqual(['fence', 'code', 'code', 'fence']);
  });
});

describe('matchTypedMarkup', () => {
  it('turns full-width markers typed with the IME on into Markdown', () => {
    expect(matchTypedMarkup('＃　')).toEqual({ from: 0, to: 2, insert: '# ', cursor: 2 });
    expect(matchTypedMarkup('＃＃　')).toMatchObject({ insert: '## ' });
    expect(matchTypedMarkup('ー　')).toMatchObject({ insert: '- ' });
    expect(matchTypedMarkup('・　')).toMatchObject({ insert: '- ' });
    expect(matchTypedMarkup('＞　')).toMatchObject({ insert: '> ' });
    expect(matchTypedMarkup('１．　')).toMatchObject({ insert: '1. ' });
    expect(matchTypedMarkup('「」　')).toMatchObject({ insert: '- [ ] ' });
    // A half-width marker with a full-width space only fixes the space.
    expect(matchTypedMarkup('#　')).toEqual({ from: 1, to: 2, insert: ' ', cursor: 2 });
  });

  it('leaves half-width markers to the look and closes ``` and spaces ---', () => {
    expect(matchTypedMarkup('## ')).toBeNull();
    expect(matchTypedMarkup('- ')).toBeNull();
    expect(matchTypedMarkup('```')).toEqual({ from: 0, to: 3, insert: '```\n\n```', cursor: 3 });
    expect(matchTypedMarkup('｀｀｀')).toMatchObject({ insert: '```\n\n```' });
    expect(matchTypedMarkup('```', { lineEnd: 5 })).toBeNull();
    expect(matchTypedMarkup('---', { previousLine: '文' })).toMatchObject({ insert: '\n---\n' });
    expect(matchTypedMarkup('---', { previousLine: '' })).toMatchObject({ insert: '---\n' });
  });
});

describe('slash items', () => {
  it('narrows by Japanese names, kana, romaji and English', () => {
    const ids = (q: string) => filterSlashItems(SLASH_ITEMS, q).map((item) => item.id);
    expect(ids('hyou')).toEqual(['table']);
    expect(ids('ひょう')).toEqual(['table']);
    expect(ids('ヒョウ')).toEqual(['table']);
    expect(ids('ｓｖｇ')).toEqual(['svg']);
    expect(ids('つづき')).toEqual(['ai-continue']);
    expect(ids('md')).toEqual(['raw']);
    expect(ids('')).toHaveLength(SLASH_ITEMS.length);
  });

  const run = (
    line: string,
    slashAt: number,
    id: Parameters<typeof applySlashItem>[2],
    prev = '',
    next: string | null = null,
  ) => {
    const slash = { from: slashAt, to: line.length };
    const result = applySlashItem(line, slash, id, prev, next);
    // The editor dispatches the changes together, each at its position in the old line.
    const out = ChangeSet.of(result.changes, line.length)
      .apply(Text.of([line]))
      .toString();
    return { out, cursor: result.cursor };
  };

  it('sets a line marker, replacing the one already there', () => {
    expect(run('/mi', 0, 'heading-2')).toEqual({ out: '## ', cursor: 3 });
    expect(run('- 文 /', 4, 'numbered')).toEqual({ out: '1. 文 ', cursor: 5 });
  });

  it('wraps code and boxes, and places tables and rules on their own lines', () => {
    expect(run('/code', 0, 'code')).toEqual({ out: '```\n\n```', cursor: 4 });
    expect(run('/msg', 0, 'message')).toEqual({ out: ':::message\n\n:::', cursor: 11 });
    expect(run('/', 0, 'details')).toEqual({ out: ':::details \n\n:::', cursor: 11 });
    expect(run('/', 0, 'table')).toEqual({ out: TABLE_TEMPLATE + '\n', cursor: 2 });
    expect(run('文/', 1, 'divider')).toEqual({ out: '文\n\n---\n', cursor: 7 });
  });

  it('only removes the typed slash for the image, SVG, AI and raw items', () => {
    for (const id of ['image', 'svg', 'ai-continue', 'ai-fix', 'raw'] as const)
      expect(run('前 /ai', 2, id)).toEqual({ out: '前 ', cursor: 2 });
  });
});

describe('table helpers', () => {
  it('reads cells, escapes pipes and adds a column before the closing pipe', () => {
    expect(parseTableRow('| a | b |')).toEqual({
      pipes: [0, 4, 8],
      cells: [
        { from: 2, to: 3 },
        { from: 6, to: 7 },
      ],
    });
    expect(parseTableRow('a | b')).toBeNull();
    expect(escapeTableInput('x|y\nz')).toBe('x\\|y z');
    expect(tableColumnInsert('| a |', 'row')).toEqual({ at: 4, insert: '|  ' });
    expect(tableColumnInsert('| --- |', 'rule')).toEqual({ at: 6, insert: '| --- ' });
  });
});

describe('askPrompt', () => {
  it('asks for one question to continue, and names the section when fixing a passage', () => {
    expect(askPrompt({ kind: 'continue' })).toContain('1 つだけ質問');
    const fix = askPrompt({ kind: 'fix', passage: 'なおしたい文', heading: '作ったもの' });
    expect(fix).toContain('「作ったもの」の節');
    expect(fix).toContain('「なおしたい文」');
    expect(fix).toContain('節の本文をすべて');
  });

  it('stays within the chat prompt limit for a long passage', () => {
    const long = askPrompt({ kind: 'fix', passage: 'あ'.repeat(5000), heading: '見出し' });
    expect(Array.from(long).length).toBeLessThanOrEqual(WRITING_CHAT_LIMITS.prompt);
  });
});

describe('matchLeadingWideMarker', () => {
  it('fixes the committed full-width marker even when more text was typed after it', () => {
    expect(matchLeadingWideMarker('＃＃　見出し')).toEqual({
      from: 0,
      to: 3,
      insert: '## ',
      cursor: 3,
    });
    expect(matchLeadingWideMarker('ー　点')).toMatchObject({ insert: '- ' });
    expect(matchLeadingWideMarker('## 見出し')).toBeNull();
    expect(matchLeadingWideMarker('ーーー')).toBeNull();
  });
});
