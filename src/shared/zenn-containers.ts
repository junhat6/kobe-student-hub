// Zenn 互換の囲み記法（:::message・:::message alert・:::details タイトル）と、
// 段落に URL だけを書いたときのリンクカード（DECISIONS 2026-11-29「Zenn 式の記法とリンクカード」）。
//
// 記法は Zenn（zenn-dev/zenn-editor の packages/zenn-markdown-html、MIT）に合わせている。
// コードは写していない。Zenn は markdown-it-container を使うが、このサイトは remark なので、
// 同じ書き方を remark の木の上で組み立て直している。
//
// 2 段で処理する：
// 1. prepareZennContainers：本文の文字列で、囲みの開始行・終了行の前後に空行を足す。
//    こうすると「:::message の直後にリスト」や「段落の直後に :::」でも、開始行・終了行が
//    必ずルート直下の 1 行だけの段落になる（リストの遅延継続に吸い込まれない）。
// 2. remarkZennContainers：ルート直下のその段落を目印に、間の要素を aside / details に包む。
//    脚注や参照リンクは 1 つの文書のまま解決される。

type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
};

const OPEN = /^(:{3,})[ \t]*(message(?:[ \t]+alert)?|details(?:[ \t]+(.*?))?)[ \t]*$/;
const CLOSE = /^(:{3,})[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DETAILS_TITLE_MAX = 200;

type Marker =
  | { kind: 'open'; colons: number; type: 'message' | 'alert' | 'details'; title: string }
  | { kind: 'close'; colons: number };

function marker(line: string): Marker | null {
  const open = OPEN.exec(line);
  if (open) {
    const word = open[2];
    const type = word.startsWith('details') ? 'details' : /alert$/.test(word) ? 'alert' : 'message';
    const title = (open[3] ?? '').trim().slice(0, DETAILS_TITLE_MAX);
    return { kind: 'open', colons: open[1].length, type, title };
  }
  const close = CLOSE.exec(line);
  return close ? { kind: 'close', colons: close[1].length } : null;
}

/** Puts blank lines around container lines outside code fences, so each is its own root paragraph. */
export function prepareZennContainers(body: string): string {
  if (!body.includes(':::')) return body;
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fence: { char: string; size: number } | null = null;
  const stack: number[] = [];
  for (const line of lines) {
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
      continue;
    }
    if (f) {
      fence = { char: f[1][0], size: f[1].length };
      out.push(line);
      continue;
    }
    const m = marker(line);
    const counts =
      m?.kind === 'open' || (m?.kind === 'close' && stack.length && m.colons >= stack.at(-1)!);
    if (!m || !counts) {
      out.push(line);
      continue;
    }
    if (m.kind === 'open') stack.push(m.colons);
    else stack.pop();
    out.push('', line, '');
  }
  return out.join('\n');
}

function container(m: Extract<Marker, { kind: 'open' }>): { node: MdNode; body: MdNode[] } {
  if (m.type === 'details') {
    const body: MdNode[] = [];
    return {
      body,
      node: {
        type: 'zennDetails',
        data: { hName: 'details', hProperties: { className: ['msg-details'] } },
        children: [
          {
            type: 'zennSummary',
            data: { hName: 'summary' },
            children: [{ type: 'text', value: m.title || '詳細' }],
          },
          {
            type: 'zennDetailsContent',
            data: { hName: 'div', hProperties: { className: ['details-content'] } },
            children: body,
          },
        ],
      },
    };
  }
  const body: MdNode[] = [];
  return {
    body,
    node: {
      type: 'zennMessage',
      data: {
        hName: 'aside',
        hProperties: {
          className: ['msg', m.type === 'alert' ? 'msg-alert' : 'msg-message'],
          // The icon is CSS only, so the kind is named for assistive technology.
          ariaLabel: m.type === 'alert' ? '注意' : 'メモ',
        },
      },
      children: [
        {
          type: 'zennMessageContent',
          data: { hName: 'div', hProperties: { className: ['msg-content'] } },
          children: body,
        },
      ],
    },
  };
}

function rawLine(node: MdNode, source: string): string | null {
  if (node.type !== 'paragraph') return null;
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (start === undefined || end === undefined) return null;
  const raw = source.slice(start, end);
  return raw.includes('\n') ? null : raw;
}

type Frame = { colons: number; type: 'message' | 'alert' | 'details'; body: MdNode[] };

function isLiteralAutolink(node: MdNode, source: string): boolean {
  if (node.type !== 'link' || typeof node.url !== 'string') return false;
  const offset = node.position?.start?.offset;
  // "[label](url)" and "<url>" stay ordinary links, as in Zenn (only bare URLs become cards).
  if (offset === undefined || source[offset] === '[' || source[offset] === '<') return false;
  const text = node.children?.length === 1 ? node.children[0] : null;
  return text?.type === 'text' && typeof text.value === 'string' && node.url.endsWith(text.value);
}

/**
 * A paragraph made only of bare URLs, one per line, becomes one card paragraph per URL. Like Zenn,
 * cards are made at the top level and inside details, but not inside a message, list or quote.
 */
function markCards(children: MdNode[], source: string): MdNode[] {
  const out: MdNode[] = [];
  for (const node of children) {
    const parts = node.type === 'paragraph' ? (node.children ?? []) : [];
    const links = parts.filter((_, i) => i % 2 === 0);
    const gaps = parts.filter((_, i) => i % 2 === 1);
    const cards =
      parts.length % 2 === 1 &&
      links.every((link) => isLiteralAutolink(link, source)) &&
      gaps.every((gap) => gap.type === 'text' && /^[ \t]*\r?\n[ \t]*$/.test(gap.value ?? ''));
    if (!cards) {
      out.push(node);
      continue;
    }
    for (const link of links)
      out.push({
        type: 'paragraph',
        data: { hProperties: { dataLinkCard: 'true' } },
        children: [link],
        position: link.position,
      });
  }
  return out;
}

function build(root: MdNode, source: string) {
  const top: MdNode[] = [];
  const stack: Frame[] = [];
  const target = () => (stack.length ? stack.at(-1)!.body : top);
  const pop = () => {
    const frame = stack.pop()!;
    if (frame.type === 'details')
      frame.body.splice(0, frame.body.length, ...markCards(frame.body, source));
  };
  for (const node of root.children ?? []) {
    const line = rawLine(node, source);
    const m = line === null ? null : marker(line);
    if (m?.kind === 'open') {
      const { node: wrapper, body } = container(m);
      target().push(wrapper);
      stack.push({ colons: m.colons, type: m.type, body });
      continue;
    }
    if (m?.kind === 'close' && stack.length && m.colons >= stack.at(-1)!.colons) {
      pop();
      continue;
    }
    target().push(node);
  }
  // An unclosed container runs to the end of the article, as markdown-it-container does.
  while (stack.length) pop();
  root.children = markCards(top, source);
}

const FILENAME_MAX = 120;

/**
 * Zenn の「```js:src/app.js」：情報文字列の最初の「:」より後ろをファイル名にし、前を言語に戻す
 * （言語の無い「```:Dockerfile」も可）。ファイル名は code 要素の data-filename に載せ、CodeBlock が見出しにする。
 */
function codeFilenames(node: MdNode & { lang?: string | null }) {
  if (node.type === 'code' && typeof node.lang === 'string') {
    const at = node.lang.indexOf(':');
    const filename = at < 0 ? '' : node.lang.slice(at + 1).trim();
    if (filename) {
      node.lang = node.lang.slice(0, at) || null;
      node.data = {
        ...node.data,
        hProperties: { dataFilename: filename.slice(0, FILENAME_MAX) },
      };
    }
  }
  for (const child of node.children ?? []) codeFilenames(child);
}

/** Runs after remark-gfm and the CJK autolink fix. Expects a body from prepareZennContainers. */
export default function remarkZennContainers() {
  return (tree: MdNode, file: { value?: unknown }) => {
    codeFilenames(tree);
    build(tree, String(file.value ?? ''));
  };
}
