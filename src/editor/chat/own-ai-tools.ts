/**
 * 「自分の AI をつなぐ」の道具ごとの、いちばん短い道（DECISIONS 2026-12-09「重い生成は利用者自身の AI」）。
 *
 * サブスクの AI は API ではないので、Hub の画面からは呼べない。道は「利用者の AI アプリから Hub の MCP につなぐ」。
 * 手本は Idea Boost の「自分の AI をつなぐ」（engineer-first/idea-boost、2026-12-09 に各道具の公式の説明で確かめた書式）と、
 * この Hub の /agents の対応表（2026-11-28 に本番で確かめた Claude・Claude Code・Codex）。
 * 追加の画面へ直接飛ぶ公式のリンクが無い道具は、推測で作らず「コピーして開く」かコピーする 1 行にする。
 */
export const OWN_AI_SERVER_NAME = 'ksh';
export const OWN_AI_TOOL_IDS = [
  'claude',
  'chatgpt',
  'claude-code',
  'codex',
  'antigravity',
  'other',
] as const;
export type OwnAiToolId = (typeof OWN_AI_TOOL_IDS)[number];

export interface OwnAiTool {
  id: OwnAiToolId;
  name: string;
  /** どこで使う道具か（1 行）。 */
  sub: string;
  /** 押すと、コピーと同時に開く追加の画面（Web の道具）。 */
  open?: string;
  /** カードでコピーする 1 行（URL かコマンド）。 */
  copy: { kind: 'url' | 'command'; text: string };
  /** 押した後に出す「次に」の 1 行。 */
  next: string;
  /** 話し始めるときの道：頼む文を入れて開くリンク（Claude）か、コピーして開く画面か、コピーだけ。 */
  start: (prompt: string) => { href?: string; prefilled: boolean };
}

export function ownAiTools(mcpUrl: string): OwnAiTool[] {
  return [
    {
      id: 'claude',
      name: 'Claude',
      sub: 'claude.ai・デスクトップ',
      open: 'https://claude.ai/customize/connectors',
      copy: { kind: 'url', text: mcpUrl },
      next: '「+」→「カスタムコネクタを追加」に貼って「追加」→「連携」→ Hub で「接続を許可する」',
      start: (prompt) => ({
        href: `https://claude.ai/new?q=${encodeURIComponent(prompt)}`,
        prefilled: true,
      }),
    },
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      sub: 'Business・Enterprise・Edu の Web',
      open: 'https://chatgpt.com/plugins',
      copy: { kind: 'url', text: mcpUrl },
      next: '「+」→「Add custom MCP server」に貼って作る → Hub で「接続を許可する」',
      start: () => ({ href: 'https://chatgpt.com/', prefilled: false }),
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      sub: '端末（claude.ai につないでいれば不要）',
      copy: {
        kind: 'command',
        text: `claude mcp add --transport http ${OWN_AI_SERVER_NAME} ${mcpUrl}`,
      },
      next: `端末に貼って実行 → Claude Code の /mcp で ${OWN_AI_SERVER_NAME} を選んでログイン → 「接続を許可する」`,
      start: () => ({ prefilled: false }),
    },
    {
      id: 'codex',
      name: 'Codex',
      sub: 'CLI',
      copy: {
        kind: 'command',
        text: `codex mcp add ${OWN_AI_SERVER_NAME} --url ${mcpUrl}`,
      },
      next: `端末に貼って実行 → codex mcp login ${OWN_AI_SERVER_NAME} → 「接続を許可する」`,
      start: () => ({ prefilled: false }),
    },
    {
      id: 'antigravity',
      name: 'Antigravity CLI',
      sub: '端末（ログインの流れは未確認）',
      copy: { kind: 'command', text: `agy mcp add ${OWN_AI_SERVER_NAME} ${mcpUrl}` },
      next: '端末に貼って実行 → agy でログインを求められたら「接続を許可する」',
      start: () => ({ prefilled: false }),
    },
    {
      id: 'other',
      name: 'その他',
      sub: 'MCP（HTTP）に対応した AI',
      copy: { kind: 'url', text: mcpUrl },
      next: 'AI の MCP の設定にリモート（HTTP）として足す → Hub で「接続を許可する」',
      start: () => ({ prefilled: false }),
    },
  ];
}

/** 自分の AI に最初に送る頼む文。下書きの ID で、どの会話に足すかを決める。 */
export function ownAiStartPrompt(draftId: string) {
  return `Kobe Student Hub で記事を書くのを手伝ってください。下書き ${draftId} の「AI と話して書く」の続きです。get_writing_guide の「聞き役」を読んでから、私に 1 つずつ質問し、話すたびに add_writing_turn で会話と記事の提案を Hub に送ってください。`;
}

/** 接続の名前（アプリが名乗ったもの）から、話し始めのリンクに使う道具を推し量る。分からなければ null。 */
export function toolOfConnection(clientName: string): OwnAiToolId | null {
  const n = clientName.toLowerCase();
  if (n.includes('claude code') || n.includes('claude-code')) return 'claude-code';
  if (n.includes('claude')) return 'claude';
  if (n.includes('chatgpt') || n.includes('openai')) return 'chatgpt';
  if (n.includes('codex')) return 'codex';
  if (n.includes('antigravity') || n.includes('agy') || n.includes('gemini')) return 'antigravity';
  return null;
}

/** キャンバスで選んだカード（節）から、自分の AI に続きを頼む文。その節から枝が伸びる（add_writing_turn の parent_id）。 */
export function ownAiBranchPrompt(draftId: string, turnId: string, ask: string) {
  const asked = ask.trim() ? `私の質問：${ask.trim()}\n\n` : '';
  return `${asked}Kobe Student Hub の下書き ${draftId} の「AI と話して書く」で、会話の節 ${turnId} の続きから話したいです。get_writing_chat に turn_id: ${turnId} を渡してそこまでの会話を読み、最初の add_writing_turn には parent_id: ${turnId} を渡してください（そこから枝が伸びます）。get_writing_guide の「聞き役」に沿って、1 つずつ質問してください。`;
}
