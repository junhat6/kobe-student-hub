// 記事本文の h2・h3 に、本文から決まる安定した id を振る（#354 目次と見出しのリンク）。
//
// 形は Zenn（zenn-dev/zenn-editor、MIT）や GitHub と同じく「見出しの文字そのもの」を id にし、
// 同じ見出しは -1・-2 と連番にする。コードは写していない。
// id を文字のまま使うのは、共有された URL の #以降を読んで、どの見出しか分かるようにするため。
// raw HTML は無効のまま（MarkdownRenderer の skipHtml）なので、id は Markdown の見出しからだけ生まれる。

export type ArticleHeading = { id: string; text: string; depth: 2 | 3 };

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

// アプリの殻が持つ id（main.tsx の <main id="main">、検索欄 id="search"）と重ねない。
// 重なると hash で開いたとき、本文でなく殻の要素へ飛んでしまう。
const RESERVED = ['main', 'search', 'root'];
const MAX_ID = 80;

/** 見出しの文字から id の元を作る。空白は -、id や URL で紛らわしい記号は落とす。 */
export function headingSlug(text: string): string {
  const slug = text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~、。・「」『』（）！？：；]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return Array.from(slug).slice(0, MAX_ID).join('') || 'section';
}

/** 本文の順に見出しへ id を割り当てる。同じ元は 2 つ目から -1, -2 … を付ける。 */
export function assignHeadingIds(texts: { text: string; depth: 2 | 3 }[]): ArticleHeading[] {
  const used = new Set(RESERVED);
  return texts.map(({ text, depth }) => {
    const base = headingSlug(text);
    let id = base;
    for (let n = 1; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return { id, text: text.trim(), depth };
  });
}

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

function collect(node: HastNode, out: HastNode[]) {
  if (node.type === 'element' && (node.tagName === 'h2' || node.tagName === 'h3')) out.push(node);
  for (const child of node.children ?? []) collect(child, out);
}

/**
 * rehype プラグイン。h2・h3 に id を付け、onHeadings に本文順の一覧を渡す。
 * 渡すのは描画の途中なので、受け取る側は state を直接変えずに ref にためる（MarkdownRenderer）。
 */
export default function rehypeHeadingIds(options: {
  onHeadings: (headings: ArticleHeading[]) => void;
}) {
  return (tree: HastNode) => {
    const nodes: HastNode[] = [];
    collect(tree, nodes);
    const headings = assignHeadingIds(
      nodes.map((node) => ({ text: textOf(node), depth: node.tagName === 'h2' ? 2 : 3 })),
    );
    nodes.forEach((node, index) => {
      node.properties = { ...node.properties, id: headings[index].id };
    });
    options.onHeadings(headings);
  };
}
