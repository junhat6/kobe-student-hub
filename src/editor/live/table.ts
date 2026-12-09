/**
 * 本文の Markdown の表（GFM の | 区切り）の純関数。保存の形は表の文のまま変えない。
 * MCP・API・AI 記者が書いた表も同じ規則で見分ける。位置はすべて行の先頭からの文字数。
 * 考え方は engineer-first/idea-boost の PRD 欄（#1977）を流用した。
 */

/** セルの文の範囲。| の後ろと次の | の前の空白 1 つずつは含めない。 */
export type TableCell = { from: number; to: number };
export type TableRow = { pipes: number[]; cells: TableCell[] };
export type TableRole = 'head' | 'rule' | 'row';

const ROW_START = /^ {0,3}\|/;
const RULE_CELL = /^\s*:?-+:?\s*$/;

/** | で始まり、区切りの | が 2 つ以上ある行。\| は区切りにしない。 */
export function parseTableRow(line: string): TableRow | null {
  if (!ROW_START.test(line)) return null;
  const pipes: number[] = [];
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === '\\') at += 1;
    else if (line[at] === '|') pipes.push(at);
  }
  if (pipes.length < 2) return null;
  const ends = [...pipes.slice(1)];
  const tail = line.slice(pipes[pipes.length - 1] + 1);
  if (tail.trim() !== '') ends.push(line.trimEnd().length);
  const cells = ends.map((end, index) => {
    const pipe = pipes[index];
    const from = Math.min(pipe + 1 + (line[pipe + 1] === ' ' ? 1 : 0), end);
    const to = end > from && line[end - 1] === ' ' ? end - 1 : end;
    return { from, to };
  });
  return { pipes, cells };
}

/** 見出しの次の「| --- | :-: |」の行。列の数は見出しと同じであること。 */
export function isTableRule(line: string, columns: number): boolean {
  const row = parseTableRow(line);
  return (
    row !== null &&
    row.cells.length === columns &&
    row.cells.every((_cell, index) => {
      const end = row.pipes[index + 1] ?? line.trimEnd().length;
      return RULE_CELL.test(line.slice(row.pipes[index] + 1, end));
    })
  );
}

/** 列の数だけ空のセルを並べた 1 行。 */
export function emptyTableRow(columns: number): string {
  return `|${'  |'.repeat(columns)}`;
}

/** 「/」の「表」で置く表。2 列（スマホの幅でも読める）、見出しと 2 行。 */
export const TABLE_TEMPLATE = [
  emptyTableRow(2),
  `|${' --- |'.repeat(2)}`,
  emptyTableRow(2),
  emptyTableRow(2),
].join('\n');

/** 列を足すときに 1 行へ入れる文。最後の | の前に入れる。 */
export function tableColumnInsert(line: string, role: TableRole): { at: number; insert: string } {
  const end = line.trimEnd().length;
  const cell = role === 'rule' ? ' --- ' : '  ';
  if (line.trimEnd().endsWith('|')) return { at: end - 1, insert: `|${cell}` };
  return { at: end, insert: ` |${cell}|` };
}

/** セルに打った・貼った文。| は \| に、改行は空白にして、列と行を崩さない。 */
export function escapeTableInput(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/(?<!\\)\|/g, '\\|');
}

/** 全角で書く文字（かな・漢字・ハングル・全角の記号）と、絵文字など BMP の外の文字。 */
const WIDE_CHAR =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{10000}-\u{10ffff}]/u;

/** 列の幅をそろえるための、文の幅のおおよそ（em）。全角は 1em、半角は 0.6em。 */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += WIDE_CHAR.test(char) ? 1 : 0.6;
  return Math.round(width * 10) / 10;
}
