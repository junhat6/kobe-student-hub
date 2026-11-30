import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownRenderer from '../src/MarkdownRenderer';
import rehypeHeadingIds, { assignHeadingIds, headingSlug } from '../src/shared/heading-ids';

// #354 条件1・5：h2・h3 の id は本文から決まり、同じ見出しは連番になる。

it('makes the id from the heading text alone', () => {
  expect(headingSlug('  練習用の リポジトリで試す ')).toBe('練習用の-リポジトリで試す');
  expect(headingSlug('2. README.mdを編集して保存する')).toBe('2-readmemdを編集して保存する');
  expect(headingSlug('「条件・判断」（例）')).toBe('条件判断例');
  expect(headingSlug('Ｇｉｔ　入門')).toBe('git-入門');
  expect(headingSlug('#?/<>')).toBe('section');
  expect(Array.from(headingSlug('あ'.repeat(200)))).toHaveLength(80);
});

it('numbers repeated headings and keeps clear of the app shell ids', () => {
  const list = assignHeadingIds([
    { text: 'まとめ', depth: 2 },
    { text: 'まとめ', depth: 3 },
    { text: 'まとめ-1', depth: 2 },
    { text: 'Main', depth: 2 },
    { text: 'search', depth: 3 },
  ]);
  expect(list.map((h) => h.id)).toEqual(['まとめ', 'まとめ-1', 'まとめ-1-1', 'main-1', 'search-1']);
  // The same body always gives the same ids.
  expect(assignHeadingIds([{ text: 'まとめ', depth: 2 }])[0].id).toBe('まとめ');
});

it('gives ids only to h2 and h3, from text inside inline marks too', () => {
  let seen: unknown[] = [];
  const tree = {
    type: 'root',
    children: [
      { type: 'element', tagName: 'h1', properties: {}, children: [{ type: 'text', value: 'A' }] },
      {
        type: 'element',
        tagName: 'h2',
        properties: {},
        children: [
          { type: 'text', value: '使う ' },
          { type: 'element', tagName: 'code', children: [{ type: 'text', value: 'git' }] },
        ],
      },
      { type: 'element', tagName: 'h4', properties: {}, children: [{ type: 'text', value: 'D' }] },
    ],
  };
  rehypeHeadingIds({ onHeadings: (list) => (seen = list) })(tree);
  expect(seen).toEqual([{ id: '使う-git', text: '使う git', depth: 2 }]);
  expect(tree.children[0].properties).toEqual({});
  expect(tree.children[1].properties).toEqual({ id: '使う-git' });
});

it('renders the ids on the article body and leaves other bodies (comments, Q&A) without them', () => {
  const body = '## はじめに\n\n本文\n\n### 手順\n\n## はじめに\n\n<h2 id="raw">raw</h2>\n';
  const article = renderToStaticMarkup(<MarkdownRenderer body={body} onHeadings={() => {}} />);
  expect(article).toContain('<h2 id="はじめに">はじめに</h2>');
  expect(article).toContain('<h3 id="手順">手順</h3>');
  expect(article).toContain('<h2 id="はじめに-1">はじめに</h2>');
  // Raw HTML stays disabled: no heading or id comes from it.
  expect(article).not.toContain('raw');
  const comment = renderToStaticMarkup(<MarkdownRenderer body={body} />);
  expect(comment).not.toContain(' id=');
});
