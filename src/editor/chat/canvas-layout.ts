import {
  WRITING_CANVAS_ARTICLE,
  type CanvasPositions,
  type ChatTurn,
} from '../../shared/writing-chat';

/**
 * キャンバス（DECISIONS 2026-12-10）のカードの置き方。graphait と同じく、親から子へ右へ進め、
 * 同じ親から分かれた枝（作り直し・別の切り口）は下へ並べる。本人が動かしたカードだけ、覚えた位置に置く。
 */
export const TURN_CARD_WIDTH = 280;
export const ARTICLE_CARD_WIDTH = 360;
/**
 * 自動で並べるときの 1 行の高さ。カードは本人の発言 3 行・返事 4 行までに切って見せる（canvas.css）ので、
 * いちばん高いカードでも収まる間隔を取る。全文は全画面で読む。
 */
const ROW = 300;
const STEP_X = TURN_CARD_WIDTH + 90;

export type Point = { x: number; y: number };

/** 子を作った順に並べた木。親が見つからない節は根として扱う（読み込みの途中など）。 */
export function childrenOf(turns: ChatTurn[]) {
  const ids = new Set(turns.map((t) => t.id));
  const children = new Map<string | null, ChatTurn[]>();
  for (const turn of [...turns].sort((a, b) => a.createdAt - b.createdAt)) {
    const parent = turn.parentId && ids.has(turn.parentId) ? turn.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(turn);
    children.set(parent, list);
  }
  return children;
}

/** 自動の位置。節は深さで x、枝の順で y。記事は右端に置く。 */
export function autoLayout(turns: ChatTurn[]): Map<string, Point> {
  const children = childrenOf(turns);
  const at = new Map<string, Point>();
  let row = 0;
  let deepest = 0;
  // 深い木でも再帰で溢れないよう、手で積んで辿る（節は最大 100）。
  const stack: { turn: ChatTurn; depth: number }[] = [...(children.get(null) ?? [])]
    .reverse()
    .map((turn) => ({ turn, depth: 0 }));
  const placed = new Set<string>();
  while (stack.length) {
    const { turn, depth } = stack.pop()!;
    if (placed.has(turn.id)) continue;
    placed.add(turn.id);
    const kids = children.get(turn.id) ?? [];
    at.set(turn.id, { x: depth * STEP_X, y: row * ROW });
    deepest = Math.max(deepest, depth);
    // 最初の子は同じ行に続け、2 本目からの枝は下の行へ。
    if (!kids.length) row++;
    for (const kid of [...kids].reverse()) stack.push({ turn: kid, depth: depth + 1 });
  }
  at.set(WRITING_CANVAS_ARTICLE, { x: (turns.length ? deepest + 1 : 0) * STEP_X + 40, y: 0 });
  return at;
}

/** 覚えた位置があればそれ、無ければ自動の位置。 */
export function placeAll(turns: ChatTurn[], saved: CanvasPositions): Map<string, Point> {
  const auto = autoLayout(turns);
  for (const [id, point] of auto) {
    const s = saved[id];
    if (s) auto.set(id, { x: s[0], y: s[1] });
  }
  return auto;
}

/** 根から節までの id（その節を作ったときに AI が見た会話）。 */
export function pathIds(turns: ChatTurn[], id: string | null): Set<string> {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const out = new Set<string>();
  for (let at = id ? byId.get(id) : undefined; at && !out.has(at.id);) {
    out.add(at.id);
    at = at.parentId ? byId.get(at.parentId) : undefined;
  }
  return out;
}

const proposed = (turn: ChatTurn) =>
  Boolean(turn.edits.title || turn.edits.sections.length || turn.edits.tags.length);
/** 記事への提案を出した節。キャンバスでは記事のカードへ線を引く。 */
export const proposals = (turns: ChatTurn[]) => turns.filter(proposed);

/** 記事の「## 見出し」。コードブロックの中は数えない。 */
export function headingsOf(body: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const f = /^\s*(`{3,}|~{3,}|:{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^##\s+(.*?)\s*#*\s*$/.exec(line);
    if (m && m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

/** 見出しごとに、その節を最後に提案した会話の節（どの会話から来たかをたどる）。 */
export function sourceOfHeadings(turns: ChatTurn[], headings: string[]): Map<string, ChatTurn> {
  const out = new Map<string, ChatTurn>();
  const ordered = [...turns].sort((a, b) => a.createdAt - b.createdAt);
  for (const heading of headings)
    for (const turn of ordered)
      if (turn.edits.sections.some((s) => s.heading === heading)) out.set(heading, turn);
  return out;
}
