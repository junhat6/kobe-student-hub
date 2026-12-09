/**
 * 本文（Markdown）を、打ちながら見た目を変えるための純関数（DECISIONS 2026-12-09「書き心地」）。
 * 保存の形は Markdown の文のまま変えない。MCP・API・AI 記者が書いた本文も同じ規則で見分ける。
 * 位置はすべて行の先頭からの文字数。考え方は engineer-first/idea-boost の PRD 欄（#1959・#1973・#1977）。
 */
import {
  isTableRule,
  parseTableRow,
  TABLE_TEMPLATE,
  type TableCell,
  type TableRole,
} from './table';
import { splitSvgBlocks } from '../../shared/svg-figure';

/** 1 行の見分け。markerFrom は字下げの後ろ（記号の始まり）、markerTo は本文の始まり。 */
export type LiveLine =
  | { kind: 'paragraph' }
  | { kind: 'heading'; level: number; markerFrom: number; markerTo: number }
  | { kind: 'bullet'; markerFrom: number; markerTo: number }
  | { kind: 'ordered'; markerFrom: number; markerTo: number }
  | { kind: 'todo'; markerFrom: number; markerTo: number; checked: boolean; box: number }
  | { kind: 'quote'; markerFrom: number; markerTo: number }
  | { kind: 'rule' }
  /** 閉じたコードブロックの開き・閉じの行。 */
  | { kind: 'fence'; open: boolean }
  | { kind: 'code' }
  /** 表（GFM）の見出し・--- の行・本文の行。pipes は区切りの | の位置。 */
  | { kind: 'table'; role: TableRole; pipes: number[]; cells: TableCell[] }
  /** :::message・:::details の開き・閉じの行と、その中の行。 */
  | { kind: 'box-edge' }
  | { kind: 'box' }
  /** 本文に貼った SVG の図（行頭の <svg から </svg> まで）。 */
  | { kind: 'svg' }
  /** 画像だけの行（![…](…)）。 */
  | { kind: 'image' }
  /** （AIメモ：…）・（写真：…）の行。本人が埋める穴。 */
  | { kind: 'memo' }
  /** 行頭の記号を \ で打ち消した行。slash は \ の位置。 */
  | { kind: 'escaped'; slash: number };

export type MarkedLine = Extract<LiveLine, { markerTo: number }>;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RULE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const HEADING = /^( {0,3})(#{1,6})[ \t]/;
const TODO = /^( *)[-*+] \[([ xX])\][ \t]/;
const BULLET = /^( *)[-*+][ \t]/;
const ORDERED = /^( *)\d{1,9}[.)][ \t]/;
const QUOTE = /^( *)>[ \t]/;
const ESCAPED_MARK = /^( *)\\[-*+#>]/;
const ESCAPED_ORDERED = /^( *\d{1,9})\\[.)]/;
const BOX_OPEN = /^:::(?:message|details)(?:[ \t]|$)/;
const IMAGE = /^ {0,3}!\[[^\]\n]*\]\([^)\n]*\)\s*$/;
const MEMO = /^\s*（(?:AIメモ|写真)：.*）\s*$/u;

/** コードブロック・表・枠の外の 1 行を見分ける。 */
export function parseLine(line: string): LiveLine {
  if (RULE.test(line)) return { kind: 'rule' };
  const heading = HEADING.exec(line);
  if (heading)
    return {
      kind: 'heading',
      level: heading[2].length,
      markerFrom: heading[1].length,
      markerTo: heading[0].length,
    };
  const todo = TODO.exec(line);
  if (todo)
    return {
      kind: 'todo',
      markerFrom: todo[1].length,
      markerTo: todo[0].length,
      checked: todo[2] !== ' ',
      box: todo[1].length + 2,
    };
  const bullet = BULLET.exec(line);
  if (bullet) return { kind: 'bullet', markerFrom: bullet[1].length, markerTo: bullet[0].length };
  const ordered = ORDERED.exec(line);
  if (ordered)
    return { kind: 'ordered', markerFrom: ordered[1].length, markerTo: ordered[0].length };
  const quote = QUOTE.exec(line);
  if (quote) return { kind: 'quote', markerFrom: quote[1].length, markerTo: quote[0].length };
  if (IMAGE.test(line)) return { kind: 'image' };
  if (MEMO.test(line)) return { kind: 'memo' };
  const escaped = ESCAPED_MARK.exec(line) ?? ESCAPED_ORDERED.exec(line);
  if (escaped) return { kind: 'escaped', slash: escaped[1].length };
  return { kind: 'paragraph' };
}

/**
 * SVG の図の行の範囲（0 から数えた行番号、両端を含む）。公開記事と同じ splitSvgBlocks で見分けるので、
 * 欄で図に見える塊と記事で図になる塊がずれない。
 */
export function svgLineRanges(text: string): { first: number; last: number }[] {
  if (!/<svg/i.test(text)) return [];
  const { blocks } = splitSvgBlocks(text, (i) => `\u{F8FF}${i}`);
  const ranges: { first: number; last: number }[] = [];
  let from = 0;
  for (const block of blocks) {
    const at = text.indexOf(block, from);
    if (at < 0) break;
    const end = at + block.length;
    const first = text.slice(0, at).split('\n').length - 1;
    const last = first + block.split('\n').length - 1;
    ranges.push({ first, last });
    from = end;
  }
  return ranges;
}

/** 閉じのある ``` の組だけをコードブロックにする。閉じていない ``` は文のまま。 */
export function parseLines(lines: readonly string[]): LiveLine[] {
  const result: LiveLine[] = [];
  const svg = svgLineRanges(lines.join('\n'));
  let svgAt = 0;
  let index = 0;
  while (index < lines.length) {
    while (svgAt < svg.length && svg[svgAt].last < index) svgAt += 1;
    if (svgAt < svg.length && svg[svgAt].first === index) {
      for (let at = index; at <= svg[svgAt].last; at += 1) result.push({ kind: 'svg' });
      index = svg[svgAt].last + 1;
      continue;
    }
    const open = FENCE.exec(lines[index]);
    if (open) {
      const mark = open[1];
      const closing = new RegExp(`^ {0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}[ \\t]*$`);
      const close = lines.findIndex((line, at) => at > index && closing.test(line));
      if (close !== -1) {
        result.push({ kind: 'fence', open: true });
        for (let at = index + 1; at < close; at += 1) result.push({ kind: 'code' });
        result.push({ kind: 'fence', open: false });
        index = close + 1;
        continue;
      }
    }
    if (BOX_OPEN.test(lines[index])) {
      const close = lines.findIndex((line, at) => at > index && /^:::\s*$/.test(line));
      if (close !== -1) {
        result.push({ kind: 'box-edge' });
        for (let at = index + 1; at < close; at += 1) {
          const inner = parseLine(lines[at]);
          result.push(inner.kind === 'paragraph' ? { kind: 'box' } : inner);
        }
        result.push({ kind: 'box-edge' });
        index = close + 1;
        continue;
      }
    }
    const head = parseTableRow(lines[index]);
    if (head && index + 1 < lines.length && isTableRule(lines[index + 1], head.cells.length)) {
      result.push({ kind: 'table', role: 'head', ...head });
      const rule = parseTableRow(lines[index + 1]) ?? head;
      result.push({ kind: 'table', role: 'rule', ...rule });
      index += 2;
      for (
        let row = parseTableRow(lines[index] ?? '');
        row && index < lines.length;
        row = parseTableRow(lines[index] ?? '')
      ) {
        result.push({ kind: 'table', role: 'row', ...row });
        index += 1;
      }
      continue;
    }
    result.push(parseLine(lines[index]));
    index += 1;
  }
  return result;
}

/**
 * 打ち終えた記号を Markdown の形に直す変更（from〜to を insert に替え、カーソルは cursor へ）。
 * 半角の「# 」「- 」などは文がもう Markdown なので、見た目だけが変わり、ここは null を返す。
 */
export type TypedRewrite = { from: number; to: number; insert: string; cursor: number };

const WIDE_MARKER =
  /^( *)([#＃]{1,6}|[-*+ー−－‐・＊＋]|[0-9０-９]{1,9}[.．)）]|[>＞]|[-*+] \[[ xX]\])[ 　]$/;
const WIDE_DIGITS = /[０-９]/g;

/** 全角の記号・空白で打った行頭の記号を、Markdown の半角の記号に直す。半角だけなら直さない。 */
function matchWideMarker(before: string): TypedRewrite | null {
  const match = WIDE_MARKER.exec(before);
  if (!match) return null;
  const [, indent, marker] = match;
  let ascii: string;
  if (/^[#＃]+$/.test(marker)) ascii = '#'.repeat(marker.length);
  else if (/^[-*+ー−－‐・＊＋]$/.test(marker)) ascii = /^[*+]$/.test(marker) ? marker : '-';
  else if (/^[>＞]$/.test(marker)) ascii = '>';
  else if (/^[-*+] \[/.test(marker)) ascii = marker;
  else
    ascii = marker
      .replace(WIDE_DIGITS, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
      .replace('．', '.')
      .replace('）', ')');
  const insert = `${ascii} `;
  if (`${marker} ` === insert && !before.endsWith('　')) return null;
  if (marker === ascii)
    return { from: before.length - 1, to: before.length, insert: ' ', cursor: before.length };
  return {
    from: indent.length,
    to: before.length,
    insert,
    cursor: indent.length + insert.length,
  };
}

const LEADING_WIDE =
  /^( *)([#＃]{1,6}|[-*+ー−－‐・＊＋]|[0-9０-９]{1,9}[.．)）]|[>＞]|[-*+] \[[ xX]\])[ 　]/;

/**
 * 日本語入力で確定した行の頭の全角の記号（＃　・ー　など）を直す。確定の後にすぐ続けて打っても
 * 外れないよう、カーソルの位置ではなく行の頭だけを見る。直す所が無ければ null。
 */
export function matchLeadingWideMarker(line: string): TypedRewrite | null {
  const match = LEADING_WIDE.exec(line);
  if (!match) return null;
  return matchWideMarker(match[0]);
}

/**
 * 行頭で記号を打ち終えたかを見る。before は行の先頭からカーソルまでの文。
 * lineEnd は行の長さ、previousLine は 1 つ上の行。
 */
export function matchTypedMarkup(
  before: string,
  context: { lineEnd?: number; previousLine?: string; nextLine?: string | null } = {},
): TypedRewrite | null {
  const lineEnd = context.lineEnd ?? before.length;
  // 「[] 」はチェックリストにする。Mac の日本語入力の「[]」キーは「「」」になる。
  const box = /^( *)(?:\[ ?\]|［[ 　]?］|「[ 　]?」)[ 　]$/.exec(before);
  if (box)
    return {
      from: box[1].length,
      to: before.length,
      insert: '- [ ] ',
      cursor: box[1].length + 6,
    };
  const wide = matchWideMarker(before);
  if (wide) return wide;
  if (lineEnd === before.length) {
    // ``` は閉じを足してコードブロックにする。カーソルは開きの後ろ（言語名を書ける）。
    if (/^(?:```|｀｀｀)$/.test(before) && context.nextLine !== '```')
      return { from: 0, to: 3, insert: '```\n\n```', cursor: 3 };
    if (/^(?:---|ーーー|－－－)$/.test(before)) {
      // 文のすぐ下の --- は Markdown では見出しの下線になるので、空行を挟む。
      return context.previousLine?.trim()
        ? { from: 0, to: 3, insert: '\n---\n', cursor: 5 }
        : { from: 0, to: 3, insert: '---\n', cursor: 4 };
    }
  }
  return null;
}

/** 「/」で呼べる項目。 */
export type SlashItemId =
  | 'heading-2'
  | 'heading-3'
  | 'bullet'
  | 'numbered'
  | 'todo'
  | 'quote'
  | 'code'
  | 'table'
  | 'divider'
  | 'message'
  | 'alert'
  | 'details'
  | 'image'
  | 'svg'
  | 'ai-continue'
  | 'ai-fix'
  | 'raw';

export type SlashGroup = 'format' | 'insert' | 'ai';
export type SlashItem = {
  id: SlashItemId;
  label: string;
  group: SlashGroup;
  /** 右に出す Markdown の記号。選ぶと何が入るかを覚えられる。 */
  hint: string;
  /** 絞り込みに使う読み・英語の名前。 */
  keywords: readonly string[];
};

export const SLASH_ITEMS: readonly SlashItem[] = [
  {
    id: 'heading-2',
    label: '見出し（大）',
    group: 'format',
    hint: '##',
    keywords: ['h2', 'heading', 'midashi', 'みだし'],
  },
  {
    id: 'heading-3',
    label: '見出し（小）',
    group: 'format',
    hint: '###',
    keywords: ['h3', 'heading', 'midashi', 'みだし'],
  },
  {
    id: 'bullet',
    label: '箇条書き',
    group: 'format',
    hint: '-',
    keywords: ['list', 'ul', 'bullet', 'kajougaki', 'かじょうがき', 'りすと'],
  },
  {
    id: 'numbered',
    label: '番号つきリスト',
    group: 'format',
    hint: '1.',
    keywords: ['ol', 'number', 'bangou', 'ばんごう', 'りすと'],
  },
  {
    id: 'todo',
    label: 'チェックリスト',
    group: 'format',
    hint: '- [ ]',
    keywords: ['todo', 'check', 'task', 'ちぇっく', 'やること'],
  },
  {
    id: 'quote',
    label: '引用',
    group: 'format',
    hint: '>',
    keywords: ['quote', 'inyou', 'いんよう'],
  },
  {
    id: 'code',
    label: 'コード',
    group: 'format',
    hint: '```',
    keywords: ['code', 'ko-do', 'こーど', 'pre'],
  },
  {
    id: 'table',
    label: '表',
    group: 'insert',
    hint: '| |',
    keywords: ['table', 'hyou', 'ひょう', 'teburu', 'てーぶる'],
  },
  {
    id: 'divider',
    label: '区切り線',
    group: 'insert',
    hint: '---',
    keywords: ['hr', 'divider', 'line', 'kugiri', 'くぎり', 'せん'],
  },
  {
    id: 'message',
    label: 'メッセージ枠',
    group: 'insert',
    hint: ':::message',
    keywords: ['message', 'info', 'note', 'memo', 'めっせーじ'],
  },
  {
    id: 'alert',
    label: '警告枠',
    group: 'insert',
    hint: ':::message alert',
    keywords: ['alert', 'warning', 'keikoku', 'けいこく'],
  },
  {
    id: 'details',
    label: '折りたたみ',
    group: 'insert',
    hint: ':::details',
    keywords: ['details', 'toggle', 'oritatami', 'おりたたみ'],
  },
  {
    id: 'image',
    label: '画像',
    group: 'insert',
    hint: '![]()',
    keywords: ['image', 'img', 'photo', 'gazou', 'がぞう', 'しゃしん'],
  },
  {
    id: 'svg',
    label: 'SVG の図',
    group: 'insert',
    hint: '<svg>',
    keywords: ['svg', 'figure', 'zu', 'ず', 'diagram', 'えず'],
  },
  {
    id: 'ai-continue',
    label: 'AI に続きを聞いてもらう',
    group: 'ai',
    hint: 'AI',
    keywords: ['ai', 'えーあい', 'tsuduki', 'つづき', 'continue'],
  },
  {
    id: 'ai-fix',
    label: 'AI にここを直してもらう',
    group: 'ai',
    hint: 'AI',
    keywords: ['ai', 'えーあい', 'naosu', 'なおす', 'fix', 'rewrite'],
  },
  {
    id: 'raw',
    label: 'Markdown を見る',
    group: 'ai',
    hint: 'MD',
    keywords: ['markdown', 'md', 'raw', 'source', 'まーくだうん'],
  },
];

/** 絞り込みのために、全角・大文字・カタカナをそろえる。 */
function normalize(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60));
}

/** 「/」の後に打った文で項目を絞る。名前か読みの一部に含まれれば残す。 */
export function filterSlashItems<T extends SlashItem>(items: readonly T[], query: string): T[] {
  const needle = normalize(query.trim());
  if (needle === '') return [...items];
  return items.filter(
    (item) =>
      normalize(item.label).includes(needle) ||
      item.keywords.some((keyword) => normalize(keyword).includes(needle)),
  );
}

const MARKERS: Partial<Record<SlashItemId, string>> = {
  'heading-2': '## ',
  'heading-3': '### ',
  bullet: '- ',
  numbered: '1. ',
  todo: '- [ ] ',
  quote: '> ',
};
const BOXES: Partial<Record<SlashItemId, string>> = {
  message: ':::message',
  alert: ':::message alert',
  details: ':::details ',
};

/** 1 行の中の変更。位置は変える前の行で数える。 */
export type LineChange = { from: number; to: number; insert: string };

/**
 * 「/」で選んだ書式を、その行に当てる。打った「/…」（slash）は消す。
 * cursor は変えた後の文での、行の先頭からの位置。変える所は最小にする。
 * 書式でない項目（画像・SVG・AI・Markdown を見る）は「/…」を消すだけ。
 */
export function applySlashItem(
  line: string,
  slash: { from: number; to: number },
  id: SlashItemId,
  previousLine = '',
  nextLine: string | null = null,
): { changes: LineChange[]; cursor: number } {
  const removeSlash: LineChange = { from: slash.from, to: slash.to, insert: '' };
  const base = line.slice(0, slash.from) + line.slice(slash.to);
  if (id === 'code')
    return {
      changes: [
        { from: 0, to: 0, insert: '```\n' },
        removeSlash,
        { from: line.length, to: line.length, insert: '\n```' },
      ],
      cursor: 4 + slash.from,
    };
  const box = BOXES[id];
  if (box !== undefined) {
    // 枠は前後に空行が要らない。中身の行にカーソルを置く（折りたたみは見出しの文を先に書く）。
    const head = `${box}\n`;
    return {
      changes: [
        { from: 0, to: 0, insert: head },
        removeSlash,
        { from: line.length, to: line.length, insert: '\n:::' },
      ],
      cursor: id === 'details' ? box.length : head.length + slash.from,
    };
  }
  if (id === 'table') {
    // 文のある行では、その次の行から置く。下には空の行を置き、表から出られるようにする。
    const before = base.trim() ? '\n' : previousLine.trim() ? '\n' : '';
    const after = nextLine === '' ? '' : '\n';
    return {
      changes: [
        removeSlash,
        { from: line.length, to: line.length, insert: `${before}${TABLE_TEMPLATE}${after}` },
      ],
      cursor: base.length + before.length + 2,
    };
  }
  if (id === 'divider') {
    const prefix = base.trim() ? '\n\n' : previousLine.trim() ? '\n' : '';
    const insert = `${prefix}---\n`;
    return {
      changes: [removeSlash, { from: line.length, to: line.length, insert }],
      cursor: base.length + insert.length,
    };
  }
  const marker = MARKERS[id];
  if (marker === undefined) return { changes: [removeSlash], cursor: slash.from };
  const parsed = parseLine(line);
  const from = 'markerTo' in parsed ? parsed.markerFrom : 0;
  const to = 'markerTo' in parsed ? parsed.markerTo : 0;
  return {
    changes: [{ from, to, insert: marker }, removeSlash],
    cursor: slash.from - (to - from) + marker.length,
  };
}
