// 記事の本文にそのまま貼った <svg>…</svg> を図として出す（DECISIONS 2026-12-09「本文の SVG」）。
//
// 2 段で処理する：
// 1. splitSvgBlocks：Markdown の文字列から、コードブロックの外で行頭が <svg の塊を切り出し、
//    1 行の目印に置き換える。目印の段落を MarkdownRenderer が図に差し替える。
//    raw HTML は無効のまま（skipHtml）なので、HTML の中で SVG だけが通る。
// 2. parseSvgFigure：切り出した文字列を自前で読み、許可した要素・属性だけの木にする。
//    木は React の要素として組み直す（innerHTML は使わない）。読み方が壊れた入力でも、
//    出てくるのは許可した要素と、確かめた値の属性だけになる。
//
// 同じ切り出しを Worker も使い、読む時間・検索の埋め込みからは図の中身を除く（タグを文字として数えない）。

/** 1 つの図の上限（UTF-8 のバイト数）。超えた図は出さず、上限を言葉で伝える。 */
export const SVG_FIGURE_MAX_BYTES = 64 * 1024;
/** 1 つの記事で図にする数の上限。超えた分は出さず、上限を言葉で伝える。記事全体は本文の上限 256KB のまま。 */
export const SVG_FIGURES_PER_ARTICLE = 20;
/** 1 つの図の要素数と入れ子の深さの上限（表示の速さを落とさないため）。 */
export const SVG_FIGURE_MAX_ELEMENTS = 4000;
/**
 * use・marker・clipPath の参照を展開した後に描く量（重さ）の上限。要素 1 つを 1、path の d・points は
 * 32 文字で 1、文字は 8 文字で 1 と数える。参照を使わない図は 64KB でもこれに収まり、入れ子の use で
 * 指数的に増やす図や、重い path・長い文を何百回も描かせる図だけが止まる。
 */
export const SVG_FIGURE_MAX_RENDERED = 20000;
export const SVG_FIGURE_MAX_DEPTH = 32;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const START = /^ {0,3}(?:<svg(?=[\s>/]|$)|<\?xml[\s?]|<!doctype\s+svg[\s>])/i;
// 先読みは短く、1 つの部分の長さにも上限を置く（行ごとに走るので、長い先読みは本文の長さの 2 乗になる）。
const PROLOGUE =
  /^\s{0,64}(?:<\?xml[^<>\n]{0,256}\?>\s{0,64})?(?:<!doctype\s+svg[^<>[\n]{0,256}(?:\[[^\]]{0,768}\]\s{0,16})?>\s{0,64})?<svg(?=[\s>/])/i;
const CLOSE = /<\/svg\s*>/gi;

export type SvgSplit = { markdown: string; blocks: string[] };

/**
 * 本文から SVG の塊を切り出し、各塊を `marker(i)` の 1 行（前後に空行）に置き換える。
 * 塊は「コードブロックの外で、行頭（空白 3 つまで）が <svg か <?xml / <!DOCTYPE svg の行」から、
 * その後に最初に出る </svg> まで。閉じていない <svg は切り出さない（そのまま、表示もされない）。
 * 1 行ずつ前に進み、</svg> を探すのは 1 回の検索なので、長さに比例する時間で済む。
 */
export function splitSvgBlocks(body: string, marker: (index: number) => string): SvgSplit {
  if (!/<svg/i.test(body)) return { markdown: body, blocks: [] };
  const text = body.replace(/\r\n?/g, '\n');
  const out: string[] = [];
  const blocks: string[] = [];
  let fence: { char: string; size: number } | null = null;
  let pos = 0;
  // 本文の残りに </svg> がもう無いと分かったら、以降は探さない。
  let noMoreClose = false;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(pos, end);
    const f = FENCE.exec(line);
    if (fence) {
      if (
        f &&
        f[1][0] === fence.char &&
        f[1].length >= fence.size &&
        !line.slice(f[0].length).trim()
      )
        fence = null;
      out.push(line);
    } else if (f) {
      fence = { char: f[1][0], size: f[1].length };
      out.push(line);
    } else if (!noMoreClose && START.test(line) && PROLOGUE.test(text.slice(pos, pos + 1024))) {
      CLOSE.lastIndex = pos;
      const close = CLOSE.exec(text);
      if (!close) {
        noMoreClose = true;
        out.push(line);
      } else {
        const stop = close.index + close[0].length;
        blocks.push(text.slice(pos, stop).trim());
        out.push('', marker(blocks.length - 1), '');
        // </svg> の後ろに同じ行で続く文は、次の行として扱う。
        const rest = text.indexOf('\n', stop);
        const tail = text.slice(stop, rest < 0 ? text.length : rest);
        if (tail.trim()) out.push(tail.trim());
        if (rest < 0) break;
        pos = rest + 1;
        continue;
      }
    } else {
      out.push(line);
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return { markdown: out.join('\n'), blocks };
}

/**
 * 読む時間・検索の埋め込み・AI に渡す文のための、SVG の塊を除いた本文。
 * 塊は `replacement`（既定は空）に置き換える。コードブロックの中の SVG は文字のまま残す。
 */
export function withoutSvgBlocks(body: string, replacement = ''): string {
  const token = '\u{F8FF}svg\u{F8FF}';
  const { markdown, blocks } = splitSvgBlocks(body, () => token);
  return blocks.length ? markdown.split(token).join(replacement) : body;
}

/**
 * キーワード検索・意味検索に入れる本文：SVG の塊を、図の中の文字（text・tspan・title・desc）だけに置き換える。
 * タグ・属性の文字は入れない。図として出せない塊（大きすぎる・読めない）は空にする。
 */
export function withSvgText(body: string): string {
  const token = '\u{F8FF}svg\u{F8FF}';
  const { markdown, blocks } = splitSvgBlocks(body, () => token);
  if (!blocks.length) return body;
  const texts = blocks.map((block, index) => {
    // 記事に出ない図（21 個目から）は検索にも入れない。
    if (index >= SVG_FIGURES_PER_ARTICLE) return '';
    const figure = parseSvgFigure(block);
    return figure.ok ? searchText(figure.children).replace(/\s+/g, ' ').trim() : '';
  });
  const parts = markdown.split(token);
  return parts.map((part, i) => (i ? texts[i - 1] + part : part)).join('');
}

/**
 * 図の中の文字。要素の境目には空白を入れ、別のラベルどうしがつながらないようにする。
 * tspan は同じ文の一部（「見出しと<tspan>例</tspan>を足す」）なので、空白を入れない。
 */
const searchText = (children: SvgChild[]): string =>
  children
    .map((c) =>
      typeof c === 'string'
        ? c
        : c.tag === 'tspan'
          ? searchText(c.children)
          : ' ' + searchText(c.children) + ' ',
    )
    .join('');

/** 読む時間（分）：図を除いた本文を 1 分 600 文字で数え、1〜240 に収める（#307 と同じ割合）。 */
export function readingMinutes(body: string): number {
  const length = withoutSvgBlocks(body).length;
  return Math.min(240, Math.max(1, Math.floor((length + 599) / 600)));
}

// ---------------------------------------------------------------------------------------------
// 読み取りと無害化

export type SvgElement = {
  tag: string;
  /** React の prop 名 → 値。値は確かめ済み。 */
  props: Record<string, string>;
  children: SvgChild[];
};
export type SvgChild = SvgElement | string;

export type SvgFigure =
  | {
      ok: true;
      /** 根の svg の見た目の属性（fill・font-family など）。大きさ・位置・変形は含めない。 */
      props: Record<string, string>;
      /** 根の svg の子。 */
      children: SvgChild[];
      viewBox: string | null;
      preserveAspectRatio: string | null;
      /** 直書きの幅（px）。図をそれ以上に広げないためだけに使う。 */
      width: number | null;
      /** 図の名前（title の文字）。無ければ null。 */
      label: string | null;
    }
  | { ok: false; reason: 'too_large'; bytes: number }
  /** use・marker・clipPath で展開すると要素が多くなりすぎる図（描くだけで画面が止まる）。 */
  | { ok: false; reason: 'too_complex' }
  | { ok: false; reason: 'invalid' };

/** 通す要素（小文字 → 正しい綴り）。ここに無い要素は、中身ごと落とす。 */
const ELEMENTS = new Map(
  [
    'svg',
    'g',
    'defs',
    'title',
    'desc',
    'rect',
    'circle',
    'ellipse',
    'line',
    'polyline',
    'polygon',
    'path',
    'text',
    'tspan',
    'marker',
    'linearGradient',
    'radialGradient',
    'stop',
    'clipPath',
    'symbol',
    'use',
  ].map((name) => [name.toLowerCase(), name]),
);
/** 文字を持てる要素。ほかの要素の直下の文字（改行・空白）は捨てる。 */
const TEXT_PARENTS = new Set(['text', 'tspan', 'title', 'desc']);

/** 通す属性（SVG の綴りの小文字 → React の prop 名）。値の確かめ方は kind で決まる。 */
type Kind = 'plain' | 'paint' | 'transform' | 'path' | 'id' | 'href' | 'dash';
const ATTRIBUTES = new Map<string, { prop: string; kind: Kind }>();
const add = (kind: Kind, names: string[]) => {
  for (const name of names) {
    const prop = name.includes('-')
      ? name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      : name;
    ATTRIBUTES.set(name.toLowerCase(), { prop, kind });
  }
};
add('plain', [
  'viewBox',
  'preserveAspectRatio',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'fx',
  'fy',
  'fr',
  'dx',
  'dy',
  'rotate',
  'textLength',
  'lengthAdjust',
  'offset',
  'opacity',
  'fill-opacity',
  'fill-rule',
  'clip-rule',
  'stroke-width',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-opacity',
  'stop-opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'letter-spacing',
  'word-spacing',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'baseline-shift',
  'text-decoration',
  'writing-mode',
  'visibility',
  'display',
  'paint-order',
  'shape-rendering',
  'text-rendering',
  'gradientUnits',
  'spreadMethod',
  'markerWidth',
  'markerHeight',
  'markerUnits',
  'refX',
  'refY',
  'orient',
  'clipPathUnits',
]);
add('paint', ['fill', 'stroke', 'color', 'stop-color', 'marker-start', 'marker-end', 'clip-path']);
add('transform', ['transform', 'gradientTransform']);
add('path', ['d', 'points']);
// 点線の周期は数の並び（px 可）か none だけ。inherit・unset・em などの単位は、線分の数の見積もりを
// すり抜けて描画を止められるので通さない（独立検証で再現）。vector-effect も同じ理由で通さない。
add('dash', ['stroke-dasharray']);
add('id', ['id']);
add('href', ['href']);
// 古い書き方の xlink:href も、SVG 2 の href として出す。
ATTRIBUTES.set('xlink:href', { prop: 'href', kind: 'href' });
/** style 属性の中で通す宣言（上の属性と同じ名前のものだけ。位置・大きさ・背景などは通さない）。 */
const STYLE_PROPERTIES = new Set(
  [...ATTRIBUTES.keys()].filter(
    (name) =>
      name.includes('-') ||
      ['fill', 'stroke', 'opacity', 'color', 'visibility', 'display'].includes(name),
  ),
);

const ID = /^[A-Za-z_][\w.-]{0,63}$/;
const COLOR_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'url']);
const TRANSFORM_FUNCTIONS = new Set([
  'matrix',
  'translate',
  'translatex',
  'translatey',
  'scale',
  'rotate',
  'skewx',
  'skewy',
]);

/** 値に関数（名前の後ろに「(」）があれば、その名前の一覧。 */
const functionNames = (value: string) =>
  [...value.matchAll(/([A-Za-z_-][\w-]*)?\s*\(/g)].map((m) => (m[1] ?? '').toLowerCase());

/**
 * 属性の値を確かめる。通さない値は null。
 * - 制御文字・「\」（CSS のエスケープ）・「<」「>」・「javascript:」などの書き方を含む値は通さない
 * - 関数は色（rgb・hsl）と、文書内の参照 url(#id) だけ。外の URL を指す url() は通さない
 * - transform は変形の関数だけ。href は文書内の #id だけ
 */
function checkValue(kind: Kind, raw: string, ids: Map<string, string>): string | null {
  const value = raw.trim();
  const max = kind === 'path' ? 32768 : 512;
  if (!value || value.length > max) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\\<>`]/.test(value)) return null;
  const squeezed = value.replace(/\s+/g, '').toLowerCase();
  if (/(?:javascript|vbscript|data|https?|file|ftp):|\/\/|expression|@import/.test(squeezed))
    return null;
  if (kind === 'id') return ID.test(value) ? (ids.get(value) ?? null) : null;
  if (kind === 'href') {
    const ref = /^#([A-Za-z_][\w.-]{0,63})$/.exec(value);
    return ref && ids.has(ref[1]) ? '#' + ids.get(ref[1]) : null;
  }
  if (kind === 'dash')
    return /^(?:none|\d*\.?\d+(?:e[-+]?\d+)?(?:px)?(?:(?:\s*,\s*|\s+)\d*\.?\d+(?:e[-+]?\d+)?(?:px)?)*)$/i.test(
      value,
    )
      ? value
      : null;
  if (kind === 'path') return /^[\d\s,.eE+\-MmZzLlHhVvCcSsQqTtAa]*$/.test(value) ? value : null;
  const names = functionNames(value);
  if (kind === 'transform')
    return names.every((name) => TRANSFORM_FUNCTIONS.has(name)) && /^[\w\s,.()+-]*$/.test(value)
      ? value
      : null;
  if (!names.every((name) => COLOR_FUNCTIONS.has(name))) return null;
  // 文字の名前（font-family の「'Noto Sans JP'」など）は通す。宣言の区切りになる ; { } は通さない。
  if (/[;{}]/.test(value)) return null;
  if (!names.includes('url')) return value;
  if (kind !== 'paint') return null;
  // url(#id) だけ。指す先がこの図の中に無ければ落とす（外の文書・別の図を指させない）。
  let ok = true;
  const rewritten = value.replace(/url\(\s*(['"]?)([^)]*?)\1\s*\)/gi, (_, _q, target: string) => {
    const ref = /^#([A-Za-z_][\w.-]{0,63})$/.exec(target.trim());
    if (!ref || !ids.has(ref[1])) {
      ok = false;
      return '';
    }
    return `url(#${ids.get(ref[1])})`;
  });
  if (!ok || /url\s*\(/i.test(rewritten.replace(/url\(#[\w.-]+\)/g, ''))) return null;
  return rewritten;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
/** XML の文字参照と 5 つの名前つき参照だけを戻す。ほかの &名前; は文字のまま。 */
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,4});/g, (whole, ref: string) => {
    if (ref[0] !== '#') return ENTITIES[ref] ?? whole;
    const code = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code)
      : whole;
  });
}

type RawElement = {
  name: string;
  attrs: [string, string][];
  children: (RawElement | string)[];
};

const NAME = /[A-Za-z_][\w:.-]*/y;
const ATTR = /\s*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;

/**
 * 小さな XML 読み取り。要素・属性・文字・CDATA を読み、コメント・処理命令・DOCTYPE は飛ばす。
 * 閉じ忘れは最後に閉じ、対応しない閉じタグは無視する。上限を超えたら null。
 */
function parse(source: string): RawElement | null {
  const root: RawElement = { name: '#root', attrs: [], children: [] };
  const stack: RawElement[] = [root];
  let count = 0;
  let i = 0;
  const pushText = (value: string) => {
    if (value) stack[stack.length - 1].children.push(value);
  };
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) {
      pushText(decode(source.slice(i)));
      break;
    }
    if (lt > i) pushText(decode(source.slice(i, lt)));
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      pushText(source.slice(lt + 9, end < 0 ? source.length : end));
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (source.startsWith('<!', lt)) {
      // DOCTYPE。内部サブセット（[ … ]）があれば、その後ろの > まで飛ばす（実体は展開しない）。
      const bracket = source.indexOf('[', lt);
      const close = source.indexOf('>', lt);
      if (bracket >= 0 && (close < 0 || bracket < close)) {
        const end = source.indexOf(']>', bracket);
        i = end < 0 ? source.length : end + 2;
      } else i = close < 0 ? source.length : close + 1;
      continue;
    }
    if (source[lt + 1] === '/') {
      NAME.lastIndex = lt + 2;
      const name = NAME.exec(source);
      const close = source.indexOf('>', lt);
      i = close < 0 ? source.length : close + 1;
      if (!name) continue;
      const lower = name[0].toLowerCase();
      for (let at = stack.length - 1; at > 0; at--) {
        if (stack[at].name.toLowerCase() === lower) {
          stack.length = at;
          break;
        }
      }
      continue;
    }
    NAME.lastIndex = lt + 1;
    const name = NAME.exec(source);
    if (!name) {
      pushText('<');
      i = lt + 1;
      continue;
    }
    let at = NAME.lastIndex;
    const attrs: [string, string][] = [];
    for (;;) {
      ATTR.lastIndex = at;
      const m = ATTR.exec(source);
      if (!m) break;
      attrs.push([m[1], decode(m[2] ?? m[3] ?? m[4] ?? '')]);
      at = ATTR.lastIndex;
      if (attrs.length > 200) return null;
    }
    const close = source.indexOf('>', at);
    if (close < 0) break;
    const selfClosing = source.slice(at, close).trim() === '/';
    const element: RawElement = { name: name[0], attrs, children: [] };
    if (++count > SVG_FIGURE_MAX_ELEMENTS) return null;
    stack[stack.length - 1].children.push(element);
    if (!selfClosing && stack.length <= SVG_FIGURE_MAX_DEPTH) stack.push(element);
    else if (!selfClosing) return null;
    i = close + 1;
  }
  return root;
}

/** 要素名を正しい綴りに。名前空間の「svg:」は外す。通さない要素は null。 */
const elementName = (name: string) =>
  ELEMENTS.get(name.replace(/^svg:/i, '').toLowerCase()) ?? null;

function collectIds(node: RawElement, prefix: string, ids: Map<string, string>) {
  for (const child of node.children) {
    if (typeof child === 'string' || !elementName(child.name)) continue;
    for (const [name, value] of child.attrs)
      if (name.toLowerCase() === 'id' && ID.test(value.trim()) && !ids.has(value.trim()))
        ids.set(value.trim(), `${prefix}-${value.trim()}`);
    collectIds(child, prefix, ids);
  }
}

/** style 属性の宣言を [名前, 値] に。通さない名前は捨てる。 */
function withoutComments(style: string): string {
  // 1 回の走査で /* … */ を除く（閉じない /* は最後まで）。正規表現の後戻りで 2 乗にしない。
  let out = '';
  let at = 0;
  for (;;) {
    const open = style.indexOf('/*', at);
    if (open < 0) return out + style.slice(at);
    out += style.slice(at, open);
    const close = style.indexOf('*/', open + 2);
    if (close < 0) return out;
    at = close + 2;
  }
}
function styleDeclarations(style: string): [string, string][] {
  if (style.length > 4096) return [];
  return withoutComments(style)
    .split(';')
    .map((part) => {
      const colon = part.indexOf(':');
      if (colon < 0) return null;
      const name = part.slice(0, colon).trim().toLowerCase();
      const value = part
        .slice(colon + 1)
        .replace(/!\s*important\s*$/i, '')
        .trim();
      return STYLE_PROPERTIES.has(name) && value ? ([name, value] as [string, string]) : null;
    })
    .filter((v): v is [string, string] => v !== null);
}

function sanitizeProps(
  attrs: [string, string][],
  ids: Map<string, string>,
  seenIds: Set<string>,
): Record<string, string> {
  const props: Record<string, string> = {};
  const set = (name: string, raw: string) => {
    const spec = ATTRIBUTES.get(name.toLowerCase());
    if (!spec) return;
    const value = checkValue(spec.kind, raw, ids);
    if (value === null) return;
    if (spec.kind === 'id') {
      // 同じ id の 2 つ目は付けない（参照先を 1 つに決める）。
      if (seenIds.has(value)) return;
      seenIds.add(value);
    }
    props[spec.prop] = value;
  };
  for (const [name, value] of attrs) if (name.toLowerCase() !== 'style') set(name, value);
  // style の宣言は属性より強い（SVG の決まりと同じ）ので後から上書きする。
  for (const [name, value] of attrs)
    if (name.toLowerCase() === 'style')
      for (const [property, v] of styleDeclarations(value)) set(property, v);
  return props;
}

function sanitizeChildren(
  node: RawElement,
  ids: Map<string, string>,
  seenIds: Set<string>,
  textAllowed: boolean,
): SvgChild[] {
  const out: SvgChild[] = [];
  for (const child of node.children) {
    if (typeof child === 'string') {
      if (textAllowed) out.push(child);
      continue;
    }
    const tag = elementName(child.name);
    // 通さない要素（script・style・foreignObject・image・a・animate など）と入れ子の svg は中身ごと落とす。
    if (!tag || tag === 'svg') continue;
    const props = sanitizeProps(child.attrs, ids, seenIds);
    // use は文書内の #id を指すときだけ残す（外の文書・data: を指していた use は要素ごと落とす）。
    if (tag === 'use' && !props.href) continue;
    out.push({
      tag,
      props,
      children: sanitizeChildren(child, ids, seenIds, TEXT_PARENTS.has(tag)),
    });
  }
  return out;
}

/**
 * 参照（use の href、marker-start/end・clip-path の url(#id)）を展開したときに描く量（重さ）。
 * 同じ要素は覚えておき、輪になった参照は上限を超えた扱いにする。
 */
function renderedSize(
  children: SvgChild[],
  rootDash: string | undefined,
  viewSize: number,
): number {
  const byId = new Map<string, SvgElement>();
  const index = (list: SvgChild[]) => {
    for (const c of list) {
      if (typeof c === 'string') continue;
      if (c.props.id && !byId.has(c.props.id)) byId.set(c.props.id, c);
      index(c.children);
    }
  };
  index(children);
  // 点線は継承する（use で描く中身は use の側から受け継ぐ）ので、受け継いだ周期ごとに覚える。
  const memo = new Map<SvgElement, Map<number, number>>();
  const busy = new Set<SvgElement>();
  const refs = (el: SvgElement) => {
    const out: string[] = [];
    if (el.tag === 'use' && el.props.href) out.push(el.props.href.slice(1));
    for (const prop of ['markerStart', 'markerEnd', 'clipPath'])
      for (const m of (el.props[prop] ?? '').matchAll(/url\(#([\w.-]+)\)/g)) out.push(m[1]);
    return out;
  };
  const size = (el: SvgElement, inheritedPeriod: number): number => {
    const period = el.props.strokeDasharray
      ? dashPeriod(el.props.strokeDasharray)
      : inheritedPeriod;
    const known = memo.get(el)?.get(period);
    if (known !== undefined) return known;
    if (busy.has(el)) return Infinity;
    busy.add(el);
    let total = 1 + Math.ceil(((el.props.d ?? '').length + (el.props.points ?? '').length) / 32);
    // 塗り・線にグラデーションを使う要素や半透明の要素は、描く手間が大きい。
    if (/url\(/.test((el.props.fill ?? '') + (el.props.stroke ?? '')) || el.props.opacity)
      total += 3;
    // 点線：線分の数の上限（長さの上限 ÷ 周期）を 8 本で 1 と数える。周期が極端に細かい点線や、
    // 座標を大きくした長い点線は、それだけで描画が止まるため（独立検証で再現）。
    if (period > 0) total += Math.ceil(lengthBound(el, viewSize) / period / 8);
    for (const c of el.children)
      total += typeof c === 'string' ? Math.ceil(c.length / 8) : size(c, period);
    for (const id of refs(el)) {
      const target = byId.get(id);
      if (target) total += size(target, el.tag === 'use' ? period : 0);
    }
    total = Math.min(total, SVG_FIGURE_MAX_RENDERED + 1);
    busy.delete(el);
    if (!memo.has(el)) memo.set(el, new Map());
    memo.get(el)!.set(period, total);
    return total;
  };
  const rootPeriod = rootDash ? dashPeriod(rootDash) : 0;
  let total = 0;
  for (const c of children) {
    if (typeof c !== 'string') total += size(c, rootPeriod);
    if (total > SVG_FIGURE_MAX_RENDERED) break;
  }
  return total;
}

/** 点線の 1 周期の長さ（値の絶対値の合計）。none・0 は点線なしで 0。読めない値は極端に細かい扱い。 */
function dashPeriod(value: string): number {
  if (/^\s*none\s*$/i.test(value)) return 0;
  const numbers = value.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? [];
  const sum = numbers.reduce((acc, n) => acc + Math.abs(Number(n)), 0);
  if (!numbers.length || !(sum > 0)) return 0;
  return Number.isFinite(sum) ? sum : 1e-9;
}

const GEOMETRY = [
  'd',
  'points',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'width',
  'height',
  'r',
  'rx',
  'ry',
];
/**
 * 要素の線の長さの上限：形の数の絶対値の合計の 4 倍（% や単位つきの数は大きめに見積もる）。
 * 文字の輪郭は font-size × 文字数 × 8。多めに見積もる向きにしてある。
 */
function lengthBound(el: SvgElement, viewSize: number): number {
  let sum = 0;
  for (const name of GEOMETRY) {
    const value = el.props[name];
    if (!value) continue;
    for (const m of value.matchAll(/(-?\d*\.?\d+(?:e[-+]?\d+)?)(%|[a-z]+)?/gi)) {
      const n = Math.abs(Number(m[1]));
      sum += m[2] ? n * Math.max(96, viewSize / 100) : n;
    }
  }
  const chars = el.children.reduce((acc, c) => acc + (typeof c === 'string' ? c.length : 0), 0);
  const fontSize = Math.max(
    16,
    Number(/\d*\.?\d+(?:e[-+]?\d+)?/i.exec(el.props.fontSize ?? '')?.[0] ?? 16) || 16,
  );
  const bound = sum * 4 + chars * fontSize * 8;
  return Number.isFinite(bound) ? bound : Infinity;
}

const pixels = (value: string | undefined) => {
  const m = value && /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/.exec(value);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 100000 ? n : null;
};

const textOf = (children: SvgChild[]): string =>
  children.map((c) => (typeof c === 'string' ? c : textOf(c.children))).join('');

/** 図の中の id に付ける頭の既定。描画では図ごとに一意の頭を渡す。 */
export const SVG_ID_PREFIX = 'svgfig';

/**
 * 切り出した 1 つの SVG を読み、許可した要素・属性だけの木にする。
 * `idPrefix` は図の中の id の頭（ページの他の図・見出しの id と重ねないため）。
 */
export function parseSvgFigure(source: string, idPrefix = SVG_ID_PREFIX): SvgFigure {
  const bytes = new TextEncoder().encode(source).byteLength;
  if (bytes > SVG_FIGURE_MAX_BYTES) return { ok: false, reason: 'too_large', bytes };
  const tree = parse(source);
  const svg = tree?.children.find(
    (c): c is RawElement => typeof c !== 'string' && elementName(c.name) === 'svg',
  );
  if (!svg) return { ok: false, reason: 'invalid' };
  const ids = new Map<string, string>();
  collectIds(svg, idPrefix, ids);
  const props = sanitizeProps(svg.attrs, ids, new Set());
  const width = pixels(props.width);
  const height = pixels(props.height);
  const viewBox =
    props.viewBox && /^\s*-?[\d.]+(?:[\s,]+-?[\d.]+){3}\s*$/.test(props.viewBox)
      ? props.viewBox.trim()
      : width && height
        ? `0 0 ${width} ${height}`
        : null;
  const children = sanitizeChildren(svg, ids, new Set(), false);
  const title = children.find((c): c is SvgElement => typeof c !== 'string' && c.tag === 'title');
  const label = title ? textOf(title.children).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const {
    width: _w,
    height: _h,
    viewBox: _v,
    preserveAspectRatio: _p,
    transform: _t,
    x: _x,
    y: _y,
    id: _id,
    ...rest
  } = props;
  const viewSize = viewBox
    ? Math.max(
        ...viewBox
          .split(/[\s,]+/)
          .slice(2)
          .map((n) => Math.abs(Number(n)) || 0),
      )
    : Math.max(width ?? 0, height ?? 0, 300);
  if (renderedSize(children, rest.strokeDasharray, viewSize) > SVG_FIGURE_MAX_RENDERED)
    return { ok: false, reason: 'too_complex' };
  return {
    ok: true,
    props: rest,
    children,
    viewBox,
    preserveAspectRatio: props.preserveAspectRatio ?? null,
    width,
    label: label || null,
  };
}
