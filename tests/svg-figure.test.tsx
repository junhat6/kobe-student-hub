import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownRenderer from '../src/MarkdownRenderer';
import {
  parseSvgFigure,
  readingMinutes,
  splitSvgBlocks,
  SVG_FIGURE_MAX_BYTES,
  SVG_FIGURES_PER_ARTICLE,
  withoutSvgBlocks,
  withSvgText,
  type SvgChild,
} from '../src/shared/svg-figure';
import { BRANCH_FIGURE, FLOW_FIGURE, HOSTILE_FIGURE } from './fixtures/svg-figures';

const render = (body: string, figures?: boolean) =>
  renderToStaticMarkup(<MarkdownRenderer body={body} figures={figures} />);
const tags = (children: SvgChild[]): string[] =>
  children.flatMap((c) => (typeof c === 'string' ? [] : [c.tag, ...tags(c.children)]));
const count = (html: string, re: RegExp) => html.match(re)?.length ?? 0;

it('draws a pasted SVG as a figure and keeps the explanatory diagrams whole', () => {
  const html = render(`## 流れ\n\n${FLOW_FIGURE}\n\n本文の続き。\n\n${BRANCH_FIGURE}\n`);
  expect(count(html, /<figure class="svg-figure">/g)).toBe(2);
  // 図 1：rect 10 個・text 15 個・tspan 7 個・矢印の path 3 本と marker・グラデーション・transform。
  const flow = html.slice(html.indexOf('<figure'), html.indexOf('</figure>'));
  expect(count(flow, /<rect /g)).toBe(10);
  expect(count(flow, /<text /g)).toBe(15);
  expect(count(flow, /<tspan /g)).toBe(7);
  expect(count(flow, /<path /g)).toBe(4);
  expect(flow).toContain('transform="translate(40 120)"');
  expect(flow).toContain('<linearGradient id="svg');
  expect(flow).toMatch(/marker-end="url\(#svg[\w-]+-arrow\)"/);
  expect(flow).toMatch(/fill="url\(#svg[\w-]+-band\)"/);
  expect(flow).toContain('stroke-dasharray="6 4"');
  expect(flow).toContain('font-family="sans-serif"');
  expect(flow).toContain('viewBox="0 0 680 440"');
  // 直書きの width・height は属性にせず、最大幅にだけ使う（縮むが広がらない、縦横比は viewBox）。
  expect(flow).toContain('style="max-width:640px"');
  expect(flow).not.toMatch(/<svg[^>]* (width|height)=/);
  expect(flow).toContain('aria-label="記事ができるまでの流れ"');
  expect(flow).toContain('見出しと<tspan font-weight="bold">例</tspan>を足す');
  // title は図の中に残り、ページの題にはならない。
  expect(flow).toContain('<title>記事ができるまでの流れ</title>');
  // 図 2：背景なし・currentColor・style の fill・desc。
  const branch = html.slice(html.lastIndexOf('<figure'));
  expect(branch).toContain('fill="currentColor"');
  expect(branch).toContain('<g font-size="13" fill="#000">');
  expect(branch).toContain('<desc>main から分けたブランチで試し、よければ戻す</desc>');
  expect(branch).toContain('transform="rotate(-4 560 150)"');
  expect(html).toContain('<p>本文の続き。</p>');
  expect(html).toContain('<h2>流れ</h2>');
});

it('removes scripts, event handlers, foreignObject, outside references and javascript:', () => {
  const figure = parseSvgFigure(HOSTILE_FIGURE);
  expect(figure.ok).toBe(true);
  if (!figure.ok) return;
  expect(tags(figure.children)).toEqual(['rect', 'rect', 'rect', 'text']);
  const html = render(HOSTILE_FIGURE);
  const svg = html.slice(html.indexOf('<svg'), html.indexOf('</svg>') + 6);
  for (const banned of [
    /<script/i,
    /<style/i,
    /foreignObject/i,
    /<image/i,
    /<use/i,
    /<a[\s>]/i,
    /<animate/i,
    /<set/i,
    /\bon[a-z]+=/i,
    /javascript/i,
    /example\.com/,
    /data:/,
    /class=/,
    /position/,
    /var\(/,
    /alert/,
    /filter=|mask=/,
  ])
    expect(svg).not.toMatch(banned);
  expect(svg).toContain('<rect x="20" y="1" width="10" height="10" fill="red"></rect>');
  expect(svg).toContain(`font-family="&#x27;Noto Sans JP&#x27;, sans-serif"`);
  // 宣言された実体は展開しない。文字参照は文字として出る（タグにならない）。
  expect(svg).toContain('&amp;x; &lt;b&gt; あ</text>');
  expect(svg).toMatch(/<rect id="svg[\w-]+-ok" x="1"/);
});

it('keeps SVG in code blocks as text and leaves Q&A and projects without figures', () => {
  const fenced = render('```svg\n' + FLOW_FIGURE + '\n```');
  expect(fenced).not.toContain('<figure');
  expect(fenced).not.toContain('viewBox="0 0 680 440"');
  expect(fenced).toContain('<span class="hljs-name">svg</span>');
  const tilde = render('~~~\n<svg viewBox="0 0 1 1"><rect/></svg>\n~~~');
  expect(tilde).not.toContain('viewBox="0 0 1 1"');
  expect(render(FLOW_FIGURE, false)).not.toContain('viewBox');
  // 閉じていない <svg> は図にせず、今までどおり出さない。
  const open = render('<svg viewBox="0 0 10 10"><rect width="5" height="5"/>\n\n本文');
  expect(open).not.toContain('viewBox');
  expect(open).toContain('<p>本文</p>');
  // 文中に書いた目印と同じ形の文字は図にならない（目印は描画ごとの乱数つき）。
  expect(render('ksvgfigabcn0')).toBe('<p>ksvgfigabcn0</p>');
});

it('accepts blank lines, an XML prologue and text right after </svg>', () => {
  const body =
    '前の段落\n<?xml version="1.0" encoding="UTF-8"?>\n<svg viewBox="0 0 10 10">\n\n<rect width="4" height="4"/>\n\n</svg>後ろの文\n\n- リスト';
  const split = splitSvgBlocks(body, (i) => `[${i}]`);
  expect(split.blocks).toHaveLength(1);
  expect(split.markdown).toBe('前の段落\n\n[0]\n\n後ろの文\n\n- リスト');
  const html = render(body);
  expect(html).toContain('<rect width="4" height="4"></rect>');
  expect(html).toContain('<p>後ろの文</p>');
});

it('says why a figure is not shown when it is too large or too many', () => {
  const big = `<svg viewBox="0 0 10 10"><path d="${'M0 0 L1 1 '.repeat(7000)}"/></svg>`;
  expect(new TextEncoder().encode(big).byteLength).toBeGreaterThan(SVG_FIGURE_MAX_BYTES);
  expect(render(big)).toContain('図を表示できません：1 つの図は 64KB までです（この図は 69KB）');
  const many = Array.from(
    { length: SVG_FIGURES_PER_ARTICLE + 1 },
    (_, i) => `<svg viewBox="0 0 10 10"><text>${i}</text></svg>`,
  ).join('\n\n');
  const html = render(many);
  expect(count(html, /<figure /g)).toBe(SVG_FIGURES_PER_ARTICLE);
  expect(html).toContain('図を表示できません：図は 1 つの記事に 20 個までです');
  expect(render('<svg viewBox="0 0 1 1"></svg>')).toContain('<figure');
});

it('reads a deep or wide figure in bounded time and refuses past the element limit', () => {
  const deep = '<svg viewBox="0 0 1 1">' + '<g>'.repeat(40) + '</svg>';
  expect(parseSvgFigure(deep)).toEqual({ ok: false, reason: 'invalid' });
  const wide = '<svg viewBox="0 0 1 1">' + '<rect/>'.repeat(5000) + '</svg>';
  expect(parseSvgFigure(wide).ok).toBe(false);
  const unclosed = '<svg>' + '<svg '.repeat(20000);
  const started = performance.now();
  splitSvgBlocks(('<svg\n' + 'x\n').repeat(20000), (i) => String(i));
  parseSvgFigure(unclosed);
  expect(performance.now() - started).toBeLessThan(1000);
});

it('leaves SVG out of reading time, search text and AI material', () => {
  const prose = 'あ'.repeat(1100);
  expect(readingMinutes(prose)).toBe(2);
  expect(readingMinutes(`${prose}\n\n${FLOW_FIGURE}\n\n${FLOW_FIGURE}`)).toBe(2);
  expect(readingMinutes('```\n' + FLOW_FIGURE + '\n```')).toBeGreaterThan(2);
  const text = withoutSvgBlocks(`前\n\n${BRANCH_FIGURE}\n\n後`, '（図）');
  expect(text).toBe('前\n\n\n（図）\n\n\n後');
  expect(text).not.toContain('<');
});

it('keeps references inside one figure only, with ids that do not collide', () => {
  const body = [
    '<svg viewBox="0 0 10 10"><defs><path id="dot" d="M0 0h1v1z"/></defs><use xlink:href="#dot" x="2"/><use href="#main"/></svg>',
    '<svg viewBox="0 0 10 10"><defs><path id="dot" d="M0 0h2v2z"/></defs><use href="#dot"/></svg>',
  ].join('\n\n');
  const html = render(body);
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  const refs = [...html.matchAll(/<use[^>]* href="#([^"]+)"/g)].map((m) => m[1]);
  // ページの id（#main）は指せず、それぞれの図の中の dot だけを指す。
  expect(refs).toEqual(ids);
});

it('refuses figures whose references expand too far, and stays fast on hostile text', () => {
  // 入れ子の use：要素は 70 個ほどでも、展開すると 10^6 個になる。
  const levels = Array.from(
    { length: 6 },
    (_, i) => `<g id="g${i + 1}">${`<use href="#g${i}"/>`.repeat(10)}</g>`,
  ).join('');
  const bomb = `<svg viewBox="0 0 10 10"><defs><g id="g0"><rect width="1" height="1"/></g>${levels}</defs><use href="#g6"/></svg>`;
  expect(parseSvgFigure(bomb)).toEqual({ ok: false, reason: 'too_complex' });
  expect(render(bomb)).toContain(
    '図を表示できません：use などの参照で、描く要素が多くなりすぎます',
  );
  // 輪になった参照も描かない。
  const loop =
    '<svg viewBox="0 0 1 1"><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></svg>';
  expect(parseSvgFigure(loop).ok).toBe(false);
  // marker の中身を大量の path が使い回す形も数える。
  const marker = `<svg viewBox="0 0 1 1"><defs><marker id="m">${'<rect/>'.repeat(500)}</marker></defs>${'<path d="M0 0L1 1" marker-end="url(#m)"/>'.repeat(100)}</svg>`;
  expect(parseSvgFigure(marker).ok).toBe(false);
  // 少しの再利用はそのまま描く。
  expect(parseSvgFigure(FLOW_FIGURE).ok).toBe(true);

  let started = performance.now();
  readingMinutes('<?xml \n'.repeat(37000) + '<svg');
  readingMinutes('<!doctype svg [\n'.repeat(16000) + '<svg');
  expect(performance.now() - started).toBeLessThan(300);
  started = performance.now();
  parseSvgFigure('<svg><rect style="' + '/*a'.repeat(20000) + '"/></svg>');
  expect(performance.now() - started).toBeLessThan(100);
});

it('weighs long paths and text, so a heavy element cannot be stamped out hundreds of times', () => {
  const heavyPath = `<path id="p" d="M0 0 ${'L1 1 L2 0 '.repeat(2900)}" stroke-dasharray="0.001"/>`;
  const heavyText = `<text id="p">${'あ'.repeat(14000)}</text>`;
  for (const heavy of [heavyPath, heavyText]) {
    const levels = Array.from(
      { length: 3 },
      (_, i) => `<g id="g${i + 1}">${`<use href="#${i ? 'g' + i : 'p'}"/>`.repeat(10)}</g>`,
    ).join('');
    const svg = `<svg viewBox="0 0 10 10"><defs>${heavy}${levels}</defs>${'<use href="#g3"/>'.repeat(4)}</svg>`;
    expect(parseSvgFigure(svg)).toEqual({ ok: false, reason: 'too_complex' });
    // 同じ重い要素を 1 つだけ描くのは通る（極端に細かい点線は外して）。
    const single = heavy.replace(' stroke-dasharray="0.001"', '');
    expect(parseSvgFigure(`<svg viewBox="0 0 10 10">${single}</svg>`).ok).toBe(true);
  }
  // 参照を使わない、上限いっぱいの図は描く。
  const full = `<svg viewBox="0 0 10 10"><path d="M0 0 ${'L1 1 '.repeat(12000)}"/></svg>`;
  expect(parseSvgFigure(full).ok).toBe(true);
});

it('counts dash segments, so very fine or very long dashed lines do not stall drawing', () => {
  const line = (dash: string, x2 = '10') =>
    `<line x2="${x2}" y2="${x2}" stroke="#000" stroke-width="0.3" stroke-dasharray="${dash}"/>`;
  const svg = (inner: string, view = '0 0 10 10') => `<svg viewBox="${view}">${inner}</svg>`;
  expect(parseSvgFigure(svg(line('0.00002'))).ok).toBe(false);
  expect(parseSvgFigure(svg(line('0.00002').repeat(50))).ok).toBe(false);
  expect(parseSvgFigure(svg(line('0.5', '100000').repeat(20), '0 0 100000 100000')).ok).toBe(false);
  // 点線は g からも use からも受け継ぐ。
  const plain = '<line id="l" x2="10" y2="10" stroke="#000"/>';
  expect(
    parseSvgFigure(svg(`<defs>${plain}</defs><g stroke-dasharray="0.0001"><use href="#l"/></g>`))
      .ok,
  ).toBe(false);
  expect(parseSvgFigure(svg(`<g stroke-dasharray="0.0001">${plain}</g>`)).ok).toBe(false);
  // 安い要素でも、グラデーション・半透明を use で何千回も描かせると重い。
  const levels = Array.from(
    { length: 3 },
    (_, i) => `<g id="g${i + 1}">${`<use href="#${i ? 'g' + i : 'r'}"/>`.repeat(10)}</g>`,
  ).join('');
  const glow = `<svg viewBox="0 0 10 10"><defs><radialGradient id="rg"><stop offset="0" stop-color="#fff" stop-opacity="0.5"/></radialGradient><rect id="r" width="10" height="10" fill="url(#rg)" opacity="0.5"/>${levels}</defs>${'<use href="#g3"/>'.repeat(5)}</svg>`;
  expect(parseSvgFigure(glow).ok).toBe(false);
  // ふつうの点線の矢印（説明図）は描く。
  expect(parseSvgFigure(FLOW_FIGURE).ok).toBe(true);
  expect(parseSvgFigure(BRANCH_FIGURE).ok).toBe(true);
  expect(parseSvgFigure(svg(line('8 4', '1900').repeat(40), '0 0 1920 1080')).ok).toBe(true);
});

it('takes dash patterns only as plain numbers and drops vector-effect', () => {
  const line = (extra: string) =>
    `<line x2="10" y2="10" stroke="#000" stroke-width="0.3" ${extra}/>`;
  const one = (inner: string) => {
    const figure = parseSvgFigure(`<svg viewBox="0 0 10 10">${inner}</svg>`);
    return figure.ok ? figure.children : null;
  };
  // inherit・unset で親の細かい点線を受け継がせる形：値ごと落ちても、親の点線で数えて弾く。
  expect(
    one(`<g stroke-dasharray="0.00002">${line('stroke-dasharray="inherit"').repeat(50)}</g>`),
  ).toBeNull();
  expect(
    one(`<g stroke-dasharray="0.00002">${line('style="stroke-dasharray:unset"').repeat(50)}</g>`),
  ).toBeNull();
  for (const dash of ['inherit', 'unset', 'revert', '1em', '2ex', '10%', 'calc(1px)'])
    expect(one(line(`stroke-dasharray="${dash}"`))).toEqual([
      {
        tag: 'line',
        props: expect.not.objectContaining({ strokeDasharray: expect.anything() }),
        children: [],
      },
    ]);
  expect(one(line('stroke-dasharray="4 2" vector-effect="non-scaling-stroke"'))).toEqual([
    {
      tag: 'line',
      props: { x2: '10', y2: '10', stroke: '#000', strokeWidth: '0.3', strokeDasharray: '4 2' },
      children: [],
    },
  ]);
  for (const extra of [
    'STROKE-DASHARRAY="0.00002PX"',
    'style="stroke-dasharray:2E-5PX !important"',
    'stroke-dasharray="1e-9px"',
  ])
    expect(one(line(extra).repeat(50))).toBeNull();
  for (const dash of ['none', '4', '4,2', '4px 2px', '1.5 , 3'])
    expect(one(line(`stroke-dasharray="${dash}"`))?.[0]).toMatchObject({
      props: { strokeDasharray: dash },
    });
});

it('gives search only the words inside a figure, never its tags or attributes', () => {
  expect(withSvgText('本文だけ')).toBe('本文だけ');
  const text = withSvgText(`前\n\n${HOSTILE_FIGURE}\n\n${BRANCH_FIGURE}\n\n後`);
  for (const markup of [
    '<svg',
    '<rect',
    '<!',
    '<?',
    'script',
    'alert',
    'stroke',
    'viewBox',
    'example.com',
    'currentColor',
  ])
    expect(text).not.toContain(markup);
  expect(text).toContain('あ');
  expect(text).toContain('ブランチを分けて試す');
  expect(text).toContain('うまくいかなければ、ブランチごと捨てればよい');
  // 図として出せない塊（大きすぎる）は、検索にも入れない。
  const big = `<svg viewBox="0 0 10 10"><text>大きい図${'x'.repeat(70000)}</text></svg>`;
  expect(withSvgText(`前\n\n${big}\n\n後`)).toBe('前\n\n\n\n\n\n後');
  // コードブロックの中は文字のまま。
  const fenced = '```\n<svg viewBox="0 0 1 1"><rect/></svg>\n```';
  expect(withSvgText(fenced)).toBe(fenced);
});
