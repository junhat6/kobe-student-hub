import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import './slash-commands.css';

/**
 * スラッシュコマンド（DECISIONS 2026-12-07。型：Notion・note の「+」、Zenn の記法）。
 * 行の先頭で「/」（全角「／」も）を打つと、Markdown の記法の候補が出る。選ぶと記法そのものが入り、
 * 正本の Markdown のまま（独自の書式を持たない）。候補は日本語の名前と、ローマ字・英語の読みで絞る。
 */
export interface SlashCommand {
  label: string;
  /** Typed after the slash to narrow the list (romaji, English, kana). */
  keys: string[];
  /** The Markdown shown on the right, so the student learns the notation as well. */
  hint: string;
  /** Inserted text; `‸` marks where the cursor goes. */
  insert?: string;
  /** For commands that act instead of inserting (the image picker). */
  action?: 'image';
}

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    label: '見出し（大）',
    keys: ['h2', 'midashi', 'heading', 'みだし'],
    hint: '##',
    insert: '## ‸',
  },
  {
    label: '見出し（小）',
    keys: ['h3', 'midashi', 'heading', 'みだし'],
    hint: '###',
    insert: '### ‸',
  },
  {
    label: '箇条書き',
    keys: ['list', 'ul', 'kajou', 'かじょう', 'りすと'],
    hint: '-',
    insert: '- ‸',
  },
  {
    label: '番号付きリスト',
    keys: ['ol', 'number', 'bangou', 'ばんごう'],
    hint: '1.',
    insert: '1. ‸',
  },
  {
    label: 'チェックリスト',
    keys: ['todo', 'check', 'task', 'ちぇっく'],
    hint: '- [ ]',
    insert: '- [ ] ‸',
  },
  { label: '引用', keys: ['quote', 'inyou', 'いんよう'], hint: '>', insert: '> ‸' },
  {
    label: 'コードブロック',
    keys: ['code', 'ko-do', 'こーど', 'pre'],
    hint: '```',
    insert: '```‸\n\n```',
  },
  {
    label: '表',
    keys: ['table', 'hyou', 'ひょう'],
    hint: '| |',
    insert: '| 項目‸ | 内容 |\n| --- | --- |\n| | |',
  },
  {
    label: 'メッセージ枠',
    keys: ['message', 'info', 'note', 'memo', 'めっせーじ'],
    hint: ':::message',
    insert: ':::message\n‸\n:::',
  },
  {
    label: '警告枠',
    keys: ['alert', 'warning', 'keikoku', 'けいこく'],
    hint: ':::message alert',
    insert: ':::message alert\n‸\n:::',
  },
  {
    label: '折りたたみ',
    keys: ['details', 'toggle', 'accordion', 'oritatami', 'おりたたみ'],
    hint: ':::details',
    insert: ':::details ‸\n\n:::',
  },
  { label: '区切り線', keys: ['hr', 'line', 'kugiri', 'くぎり'], hint: '---', insert: '---\n‸' },
  {
    label: '画像',
    keys: ['image', 'img', 'gazou', 'がぞう', 'photo'],
    hint: '![]()',
    action: 'image',
  },
];

const CURSOR = '‸';
const TRIGGER = /^(\s*)[/／]([^\s/／]*)$/u;

export function matchSlash(lineBefore: string): { indent: number; query: string } | null {
  const m = TRIGGER.exec(lineBefore);
  return m ? { indent: m[1].length, query: m[2] } : null;
}

export function filterSlash(query: string): SlashCommand[] {
  const q = query.normalize('NFKC').toLowerCase();
  if (!q) return SLASH_COMMANDS;
  return SLASH_COMMANDS.filter(
    (c) => c.label.includes(q) || c.keys.some((k) => k.startsWith(q) || k.includes(q)),
  );
}

/** Replaces `/query` (from..to) with the command's Markdown and puts the cursor at `‸`. */
function apply(
  view: EditorView,
  command: SlashCommand,
  from: number,
  to: number,
  onImage?: () => void,
) {
  if (command.action === 'image') {
    view.dispatch({ changes: { from, to, insert: '' } });
    onImage?.();
    return;
  }
  const text = command.insert ?? '';
  const caret = text.indexOf(CURSOR);
  const insert = text.replace(CURSOR, '');
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(from + (caret < 0 ? insert.length : caret)),
    userEvent: 'input.complete',
  });
}

export function slashCommands(options: { onImage?: () => void } = {}) {
  function source(context: CompletionContext): CompletionResult | null {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);
    const hit = matchSlash(before);
    if (!hit) return null;
    const from = line.from + hit.indent;
    const options_: Completion[] = filterSlash(hit.query).map((command, i) => ({
      label: command.label,
      detail: command.hint,
      boost: -i,
      apply: (view, _completion, f, t) => apply(view, command, f, t, options.onImage),
    }));
    if (!options_.length) return null;
    return { from, options: options_, filter: false };
  }
  return autocompletion({
    override: [source],
    icons: false,
    activateOnTyping: true,
    closeOnBlur: true,
    aboveCursor: false,
    tooltipClass: () => 'slash-menu',
  });
}
