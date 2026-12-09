import { WRITING_CHAT_LIMITS } from '../../shared/writing-chat';

/**
 * 本文の「/」の AI の項目から、左の会話へ送る文（DECISIONS 2026-12-09「書き心地」）。
 * 本人が送る発言と同じ扱いで、AI には材料として渡る。直しは節ごとに返るので、節の本文をすべて返すよう頼む
 * （一部だけ返ると、節の残りが消える差分になる。差分は「戻す」で戻せる）。
 */
export function askPrompt(
  request: { kind: 'continue' } | { kind: 'fix'; passage: string; heading: string | null },
): string {
  if (request.kind === 'continue')
    return '続きを書きたいです。記事を読んで、次に書くとよいことを 1 つだけ質問してください。';
  const where = request.heading ? `「${request.heading}」の節の、` : '';
  const head = `${where}次の所を、意味と内容を変えずに読みやすく直してください。`;
  const tail = request.heading
    ? '\n直した節は、直さない段落も含めて節の本文をすべて返してください。'
    : '';
  const room = WRITING_CHAT_LIMITS.prompt - head.length - tail.length - 4;
  const passage = Array.from(request.passage).slice(0, Math.max(0, room)).join('');
  return `${head}\n「${passage}」${tail}`;
}
