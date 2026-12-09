import {
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  type Range,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, WidgetType } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';
import {
  matchLeadingWideMarker,
  matchTypedMarkup,
  parseLines,
  type LiveLine,
} from './markdown-lines';
import { emptyTableRow, escapeTableInput, tableColumnInsert, textWidth } from './table';

/**
 * 本文の欄（CodeMirror）で、Markdown を打ちながら見た目を変える（DECISIONS 2026-12-09「書き心地」）。
 * 文書には Markdown の文をそのまま書き、記号を隠す・点や罫線に見せるのは表示だけで行う。
 * MCP・API・AI 記者が書いた Markdown も同じ見た目になり、保存される文は変わらない。
 * 考え方は engineer-first/idea-boost の PRD 欄（#1959・#1973・#1977）を流用した。
 */

/**
 * 「/」を打ってから絞り込みに打っている間。from は鍵の位置、trigger は打った鍵。
 * armed が false の間（日本語入力で「・」「／」を変換している途中）は一覧を見せない。
 */
export type SlashState = { from: number; query: string; trigger: string; armed: boolean };

/** 「/」の一覧を閉じる（Esc・選んだ後・欄を離れたとき）。 */
export const closeSlash = StateEffect.define<null>();
/** ボタン（スマホの「＋」）から、カーソルの位置に打った「/」で一覧を開く。 */
export const openSlash = StateEffect.define<number>();
const setFocused = StateEffect.define<boolean>();
/** 日本語入力の変換を確定した。 */
const compositionCommitted = StateEffect.define<null>();

/**
 * 一覧を開く鍵。日本語入力のままだと「/」キーは「・」か「／」になるので、どちらでも開く。
 * 「；」は Notion がかな入力の代わりに使う鍵。
 */
const SLASH_TRIGGERS = ['/', '／', '；', '・'];
/** 英数字・「:」「/」「.」の直後の「/」は URL や分数なので、一覧を開かない。 */
const SLASH_BLOCKED_BEFORE = /[A-Za-z0-9:/.]/;

function opensAt(trigger: string, before: string): boolean {
  if (trigger === '・') return before === '' || /\s/.test(before);
  return !SLASH_BLOCKED_BEFORE.test(before);
}

function mapTrigger(tr: Transaction, value: SlashState): number | null {
  for (const assoc of [-1, 1]) {
    const at = tr.changes.mapPos(value.from, assoc);
    if (tr.newDoc.sliceString(at, at + 1) === value.trigger) return at;
  }
  return null;
}

const isCode = (line: LiveLine | undefined) => line?.kind === 'code' || line?.kind === 'fence';
const noSlashHere = (line: LiveLine | undefined) =>
  isCode(line) || line?.kind === 'table' || line?.kind === 'svg';

/** 文書の各行の見分け。文が変わったときだけ数え直す。 */
export const linesField = StateField.define<LiveLine[]>({
  create: (state) => parseLines(state.doc.toString().split('\n')),
  update: (value, tr) => (tr.docChanged ? parseLines(tr.newDoc.toString().split('\n')) : value),
});

export const slashField = StateField.define<SlashState | null>({
  create: () => null,
  update(value, tr) {
    if (tr.effects.some((e) => e.is(closeSlash) || (e.is(setFocused) && !e.value))) return null;
    let next: SlashState | null = value
      ? (() => {
          const from = mapTrigger(tr, value);
          return from === null ? null : { ...value, from };
        })()
      : null;
    for (const effect of tr.effects)
      if (effect.is(openSlash)) {
        const trigger = tr.newDoc.sliceString(effect.value, effect.value + 1);
        if (SLASH_TRIGGERS.includes(trigger))
          next = { from: effect.value, query: '', trigger, armed: true };
      }
    const selection = tr.newSelection.main;
    if (tr.isUserEvent('input.type') && selection.empty) {
      const composing = tr.isUserEvent('input.type.compose');
      tr.changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
        if (next && next.from >= fromB && next.from < toB) return;
        const trigger = inserted.toString().slice(0, 1);
        if (!SLASH_TRIGGERS.includes(trigger)) return;
        if (toB !== selection.head) return;
        if (!composing && toB - fromB !== 1) return;
        const before = fromB > 0 ? tr.newDoc.sliceString(fromB - 1, fromB) : '';
        if (!opensAt(trigger, before)) return;
        const line = tr.newDoc.lineAt(fromB);
        // 一覧を開く時だけ読み直す（打つたびには数えない）。
        if (noSlashHere(parseLines(tr.newDoc.toString().split('\n'))[line.number - 1])) return;
        next = {
          from: fromB,
          query: '',
          trigger,
          // 「/」「；」はすぐ開く。変換中の「・」「／」は、それだけを確定してから開く。
          armed: !composing || trigger === '；' || trigger === '/',
        };
      });
    }
    if (next === null || !selection.empty) return null;
    const doc = tr.newDoc;
    const head = selection.head;
    const from = next.from;
    if (head <= from || doc.lineAt(from).number !== doc.lineAt(head).number) return null;
    const query = doc.sliceString(from + 1, head);
    if (/\s/.test(query) || query.length > 20) return null;
    let armed = next.armed;
    if (tr.effects.some((e) => e.is(compositionCommitted)) && !armed) {
      // 「・」だけを確定したら一覧を開く。「・学生」のように続けて確定したら文として残す。
      if (query !== '') return null;
      const before = from > 0 ? doc.sliceString(from - 1, from) : '';
      if (!opensAt(next.trigger, before)) return null;
      armed = true;
    }
    if (value && value.from === from && value.query === query && value.armed === armed)
      return value;
    return { ...next, from, query, armed };
  },
});

/** 打った「/…」の範囲。一覧で選んだら、この範囲を消してから入れる。 */
export function slashRange(state: EditorState): { from: number; to: number } | null {
  const slash = state.field(slashField, false);
  return slash ? { from: slash.from, to: slash.from + 1 + slash.query.length } : null;
}

export type SlashKey = 'ArrowUp' | 'ArrowDown' | 'Enter' | 'Tab' | 'Escape';

/**
 * 「/」の一覧（文書の見た目を変えない部分）。Markdown を見ている間も使えるよう、見た目の拡張と分ける。
 * 変換の確定（compositionend）を拾い、「・」「／」を確定した時に一覧を開く。
 */
export function slashExtension(onKey: (key: SlashKey) => boolean): Extension {
  const slashKey = (key: SlashKey) => (view: EditorView) => {
    if (view.state.field(slashField)?.armed !== true) return false;
    if (key === 'Escape') {
      view.dispatch({ effects: closeSlash.of(null) });
      return true;
    }
    return onKey(key);
  };
  return [
    linesField,
    slashField,
    EditorView.focusChangeEffect.of((_state, focusing) => setFocused.of(focusing)),
    EditorView.domEventHandlers({
      compositionend(_event, view) {
        setTimeout(() => {
          if (view.composing || !view.dom.isConnected) return;
          view.dispatch({ effects: compositionCommitted.of(null) });
        }, 60);
        return false;
      },
    }),
    Prec.highest(
      keymap.of([
        { key: 'ArrowDown', run: slashKey('ArrowDown') },
        { key: 'ArrowUp', run: slashKey('ArrowUp') },
        { key: 'Enter', run: slashKey('Enter') },
        { key: 'Tab', run: slashKey('Tab') },
        { key: 'Escape', run: slashKey('Escape') },
      ]),
    ),
  ];
}

const focusedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setFocused)) return effect.value;
    return value;
  },
});

type TableLine = Extract<LiveLine, { kind: 'table' }>;

function tableRow(line: LiveLine | undefined): TableLine | null {
  return line?.kind === 'table' && line.role !== 'rule' ? line : null;
}

/** その行を含む表の、見出しと最後の行の行番号（1 から）。 */
function tableBlock(lines: readonly LiveLine[], number: number) {
  if (lines[number - 1]?.kind !== 'table') return null;
  let head = number;
  while ((lines[head - 1] as TableLine).role !== 'head') head -= 1;
  let last = head + 1;
  while (lines[last]?.kind === 'table' && (lines[last] as TableLine).role === 'row') last += 1;
  return { head, last };
}

function cellIndex(row: TableLine, column: number): number {
  const index = row.pipes.findIndex((pipe) => column <= pipe) - 1;
  return index < 0 ? row.cells.length - 1 : Math.min(index, row.cells.length - 1);
}

/** 記号を隠して、本文の始まりにカーソルを置く行。 */
function hiddenMarker(line: LiveLine | undefined): number | null {
  if (
    line?.kind === 'heading' ||
    line?.kind === 'bullet' ||
    line?.kind === 'todo' ||
    line?.kind === 'quote'
  )
    return line.markerTo;
  return null;
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const dom = document.createElement('span');
    dom.className = 'cm-live-bullet';
    dom.setAttribute('aria-hidden', 'true');
    dom.textContent = '•';
    return dom;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly readOnly: boolean,
  ) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.readOnly === this.readOnly;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-live-checkbox';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.disabled = this.readOnly;
    box.tabIndex = -1;
    box.setAttribute('aria-label', '済み');
    box.addEventListener('mousedown', (event) => event.preventDefault());
    box.addEventListener('click', () => {
      const start = view.posAtDOM(wrap);
      const line = view.state.doc.lineAt(start);
      const parsed = view.state.field(linesField)[line.number - 1];
      if (parsed?.kind !== 'todo') return;
      const at = line.from + parsed.box + 1;
      view.dispatch({
        changes: { from: at, to: at + 1, insert: parsed.checked ? ' ' : 'x' },
        userEvent: 'input.toggle',
      });
    });
    wrap.appendChild(box);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const dom = document.createElement('span');
    dom.className = 'cm-live-hr';
    dom.setAttribute('aria-hidden', 'true');
    return dom;
  }
}

class HintWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const dom = document.createElement('span');
    dom.className = 'cm-live-hint';
    dom.setAttribute('aria-hidden', 'true');
    return dom;
  }
  ignoreEvent() {
    return false;
  }
}

/** 本文に貼った SVG の図。公開記事と同じ部品（許可した要素だけを組み直す）で描く。 */
export type RenderFigure = (container: HTMLElement, source: string, index: number) => () => void;

class FigureWidget extends WidgetType {
  private cleanup = new WeakMap<HTMLElement, () => void>();
  constructor(
    readonly source: string,
    readonly index: number,
    readonly render: RenderFigure,
  ) {
    super();
  }
  eq(other: FigureWidget) {
    return other.source === this.source && other.index === this.index;
  }
  toDOM(view: EditorView) {
    const dom = document.createElement('div');
    dom.className = 'cm-live-figure';
    // 押すと図の文（SVG）にカーソルが入り、文のまま直せる。
    dom.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const at = view.posAtDOM(dom);
      view.focus();
      view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    });
    this.cleanup.set(dom, this.render(dom, this.source, this.index));
    return dom;
  }
  destroy(dom: HTMLElement) {
    this.cleanup.get(dom)?.();
  }
  get estimatedHeight() {
    return 200;
  }
  ignoreEvent() {
    return false;
  }
}

class TableAddWidget extends WidgetType {
  constructor(
    readonly direction: 'row' | 'column',
    readonly onAdd: (view: EditorView, pos: number, direction: 'row' | 'column') => void,
  ) {
    super();
  }
  eq(other: TableAddWidget) {
    return other.direction === this.direction;
  }
  toDOM(view: EditorView) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `cm-live-table-add cm-live-table-add-${this.direction}`;
    const label = this.direction === 'row' ? '行を足す' : '列を足す';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.tabIndex = -1;
    button.textContent = '+';
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => this.onAdd(view, view.posAtDOM(button), this.direction));
    return button;
  }
  ignoreEvent() {
    return true;
  }
}

class EmptyCellWidget extends WidgetType {
  constructor(readonly style: string) {
    super();
  }
  eq(other: EmptyCellWidget) {
    return other.style === this.style;
  }
  toDOM() {
    const dom = document.createElement('span');
    dom.className = 'cm-live-cell';
    dom.setAttribute('style', this.style);
    dom.setAttribute('aria-hidden', 'true');
    return dom;
  }
}

/** 表の 1 列の幅。全角の文字数に合わせ、表が欄の幅を超えないよう列の数で割った幅で止める。 */
function cellStyle(width: number, columns: number): string {
  const em = Math.min(Math.max(width, 3), 20);
  return `width: min(calc(${em}em + 1.5rem), calc((100% - 2rem) / ${columns}))`;
}

const hide = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
const rule = Decoration.replace({ widget: new RuleWidget() });
const hint = Decoration.widget({ widget: new HintWidget(), side: 1 });
const strong = Decoration.mark({ class: 'cm-live-strong' });
const inlineCode = Decoration.mark({ class: 'cm-live-code-inline' });
const syntax = Decoration.mark({ class: 'cm-live-syntax' });
const lineClass = (name: string) => Decoration.line({ class: name });
const BOLD_PAIR = /(?<!\\)\*\*(?=[^\s*])(.+?)(?<=[^\s\\])\*\*/g;
const CODE_PAIR = /(?<!`)`(?=[^`\s])([^`\n]+?)`(?!`)/g;
const ESCAPED_PIPE = /\\(?=\|)/g;

type Hooks = {
  onAdd: (view: EditorView, pos: number, direction: 'row' | 'column') => void;
  renderFigure: RenderFigure;
};

function buildDecorations(state: EditorState, hooks: Hooks) {
  const lines = state.field(linesField);
  const focused = state.field(focusedField);
  const selection = state.selection.main;
  const readOnly = state.readOnly;
  const decorations: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const add = (from: number, to: number, decoration: Decoration) => {
    decorations.push(decoration.range(from, to));
    if (decoration === hide || decoration.spec.widget) atomic.push(decoration.range(from, to));
  };
  let table: { widths: number[]; columns: number; last: number } | null = null;
  let figures = 0;
  for (let number = 1; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number);
    const parsed = lines[number - 1] ?? { kind: 'paragraph' };
    const cursorHere = focused && selection.head >= line.from && selection.head <= line.to;
    if (parsed.kind === 'svg') {
      // 塊の最初の行で、塊ごと図に置き換える。カーソルが塊の中にあるときは文のまま見せる。
      let last = number;
      while (lines[last]?.kind === 'svg' && last < state.doc.lines) last += 1;
      const end = state.doc.line(last);
      const inside = focused && selection.from <= end.to && selection.to >= line.from && !readOnly;
      const index = figures++;
      if (inside) {
        for (let at = number; at <= last; at += 1)
          add(state.doc.line(at).from, state.doc.line(at).from, lineClass('cm-live-svg-source'));
      } else {
        decorations.push(
          Decoration.replace({
            widget: new FigureWidget(
              state.doc.sliceString(line.from, end.to),
              index,
              hooks.renderFigure,
            ),
            block: true,
          }).range(line.from, end.to),
        );
      }
      number = last;
      continue;
    }
    if (parsed.kind === 'table' && parsed.role === 'head') {
      const block = tableBlock(lines, number) ?? { head: number, last: number };
      const widths: number[] = [];
      for (let at = block.head; at <= block.last; at += 1) {
        const row = lines[at - 1] as TableLine;
        if (row.role === 'rule') continue;
        const text = state.doc.line(at).text;
        row.cells.forEach((cell, index) => {
          widths[index] = Math.max(widths[index] ?? 0, textWidth(text.slice(cell.from, cell.to)));
        });
      }
      table = { widths, columns: widths.length, last: block.last };
    }
    switch (parsed.kind) {
      case 'heading':
        add(line.from, line.from, lineClass(`cm-live-h cm-live-h${Math.min(parsed.level, 4)}`));
        add(line.from + parsed.markerFrom, line.from + parsed.markerTo, hide);
        break;
      case 'bullet':
        add(line.from, line.from, lineClass('cm-live-li'));
        add(line.from + parsed.markerFrom, line.from + parsed.markerTo, bullet);
        break;
      case 'ordered':
        add(line.from, line.from, lineClass('cm-live-ol'));
        add(line.from + parsed.markerFrom, line.from + parsed.markerTo, syntax);
        break;
      case 'todo':
        add(
          line.from,
          line.from,
          lineClass(parsed.checked ? 'cm-live-li cm-live-done' : 'cm-live-li'),
        );
        add(
          line.from + parsed.markerFrom,
          line.from + parsed.markerTo,
          Decoration.replace({ widget: new CheckboxWidget(parsed.checked, readOnly) }),
        );
        break;
      case 'quote':
        add(line.from, line.from, lineClass('cm-live-quote'));
        add(line.from + parsed.markerFrom, line.from + parsed.markerTo, hide);
        break;
      case 'rule':
        add(line.from, line.from, lineClass('cm-live-rule'));
        if (!cursorHere && line.length > 0) add(line.from, line.to, rule);
        break;
      case 'fence':
        add(
          line.from,
          line.from,
          lineClass(parsed.open ? 'cm-live-fence cm-live-fence-open' : 'cm-live-fence'),
        );
        break;
      case 'code':
        add(line.from, line.from, lineClass('cm-live-code'));
        break;
      case 'box-edge':
        add(line.from, line.from, lineClass('cm-live-box-edge'));
        break;
      case 'box':
        add(line.from, line.from, lineClass('cm-live-box'));
        break;
      case 'image':
        add(line.from, line.from, lineClass('cm-live-image'));
        break;
      case 'memo':
        add(line.from, line.from, lineClass('cm-live-memo'));
        break;
      case 'escaped':
        add(line.from + parsed.slash, line.from + parsed.slash + 1, hide);
        break;
      case 'table': {
        add(line.from, line.from, lineClass(`cm-live-table cm-live-table-${parsed.role}`));
        if (parsed.role === 'rule') {
          if (line.length > 0) add(line.from, line.to, hide);
          break;
        }
        for (const pipe of parsed.pipes) add(line.from + pipe, line.from + pipe + 1, hide);
        for (const match of line.text.matchAll(ESCAPED_PIPE))
          add(line.from + match.index, line.from + match.index + 1, hide);
        parsed.cells.forEach((_cell, index) => {
          const from = line.from + parsed.pipes[index] + 1;
          const to = line.from + (parsed.pipes[index + 1] ?? line.text.trimEnd().length);
          if (!table) return;
          const style = cellStyle(table.widths[index] ?? 0, table.columns);
          if (to === from)
            decorations.push(
              Decoration.widget({ widget: new EmptyCellWidget(style), side: -1 }).range(from),
            );
          else add(from, to, Decoration.mark({ class: 'cm-live-cell', attributes: { style } }));
        });
        if (readOnly) break;
        if (parsed.role === 'head')
          decorations.push(
            Decoration.widget({
              widget: new TableAddWidget('column', hooks.onAdd),
              side: 1,
            }).range(line.to),
          );
        if (number === table?.last)
          decorations.push(
            Decoration.widget({
              widget: new TableAddWidget('row', hooks.onAdd),
              side: 1,
              block: true,
            }).range(line.to),
          );
        break;
      }
      case 'paragraph':
        break;
    }
    // 空の行にカーソルがあるとき、「/」で入れられることを薄く見せる（型：Notion）。
    if (
      line.length === 0 &&
      state.doc.length > 0 &&
      !isCode(parsed) &&
      !readOnly &&
      focused &&
      selection.empty &&
      cursorHere
    )
      decorations.push(hint.range(line.from));
    if (isCode(parsed) || parsed.kind === 'rule' || parsed.kind === 'table') continue;
    // **太字**・`コード`：カーソルが中にあるときだけ記号を薄く見せ、外では隠す。
    for (const [pattern, mark, size] of [
      [BOLD_PAIR, strong, 2],
      [CODE_PAIR, inlineCode, 1],
    ] as const) {
      for (const match of line.text.matchAll(pattern)) {
        const open = line.from + match.index;
        const close = open + match[0].length - size;
        const inside = focused && selection.head >= open && selection.head <= close + size;
        add(open + size, close, mark);
        add(open, open + size, inside ? syntax : hide);
        add(close, close + size, inside ? syntax : hide);
      }
    }
  }
  return {
    decorations: Decoration.set(decorations, true),
    atomic: Decoration.set(atomic, true),
  };
}

function decorationsField(hooks: Hooks) {
  return StateField.define<{ decorations: DecorationSet; atomic: DecorationSet }>({
    create: (state) => buildDecorations(state, hooks),
    update: (value, tr) =>
      tr.docChanged ||
      tr.selection ||
      tr.effects.some((effect) => effect.is(setFocused)) ||
      tr.startState.readOnly !== tr.state.readOnly
        ? buildDecorations(tr.state, hooks)
        : value,
    provide: (field) => [
      EditorView.decorations.from(field, (value) => value.decorations),
      EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
    ],
  });
}

/** 隠した記号の中にカーソルが入らないよう、本文の始まりへ寄せる。 */
const keepCursorOutOfMarkers = EditorState.transactionFilter.of((tr) => {
  // 打つ・消すではカーソルを記号の中に置かない（Backspace は removeMarker が扱う）。
  if (!tr.selection || tr.docChanged) return tr;
  const selection = tr.newSelection.main;
  if (!selection.empty) return tr;
  const doc = tr.newDoc;
  const line = doc.lineAt(selection.head);
  const lines = tr.startState.field(linesField);
  const markerTo = hiddenMarker(lines[line.number - 1]);
  if (markerTo === null) return tr;
  const contentStart = line.from + markerTo;
  if (selection.head >= contentStart || contentStart > line.to) return tr;
  return [tr, { selection: EditorSelection.cursor(contentStart), sequential: true }];
});

/**
 * 表の行では、隠した区切りの | の外にカーソルを置かず、セルへ寄せる。
 * --- の行は見せないので、下りてきたら次の行へ、上ってきたら見出しの初めのセルへ移す。
 */
const keepCursorInCells = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection) return tr;
  const selection = tr.newSelection.main;
  if (!selection.empty) return tr;
  const doc = tr.newDoc;
  const line = doc.lineAt(selection.head);
  const lines = tr.startState.field(linesField);
  const parsed = lines[line.number - 1];
  if (parsed?.kind !== 'table') return tr;
  const previous = tr.startState.selection.main.head;
  let target = selection.head;
  if (parsed.role === 'rule') {
    const head = doc.line(line.number - 1);
    const headCell = head.from + (tableRow(lines[line.number - 2])?.cells[0].from ?? 0);
    const fromAbove = previous < line.from;
    const below = tableRow(lines[line.number]);
    if (!fromAbove) target = headCell;
    else if (below) target = doc.line(line.number + 1).from + below.cells[0].from;
    else target = line.number < doc.lines ? line.to + 1 : headCell;
  } else {
    const column = selection.head - line.from;
    const first = parsed.cells[0];
    const last = parsed.cells[parsed.cells.length - 1];
    const closed = parsed.pipes.length > parsed.cells.length;
    if (column <= parsed.pipes[0]) target = line.from + first.from;
    else if (closed && column > parsed.pipes[parsed.pipes.length - 1]) {
      const movingRight = previous >= line.from && previous < selection.head;
      target = movingRight && line.number < doc.lines ? line.to + 1 : line.from + last.to;
    }
  }
  if (target === selection.head) return tr;
  return [tr, { selection: EditorSelection.cursor(target), sequential: true }];
});

/**
 * セルに打った・貼った・消した変更を、表を崩さない形に直す。| は \| に、改行は空白にする。
 * セルをまたいだ選択を置き換える・消すときは、区切りの | を残す。変換中の文は触らない。
 */
const guardTableEdits = EditorState.transactionFilter.of((tr) => {
  if (
    !tr.docChanged ||
    tr.isUserEvent('input.type.compose') ||
    !(
      tr.isUserEvent('input.type') ||
      tr.isUserEvent('input.paste') ||
      tr.isUserEvent('input.drop') ||
      tr.isUserEvent('delete')
    )
  )
    return tr;
  const edits: { from: number; to: number; text: string }[] = [];
  tr.changes.iterChanges((from, to, _fromB, _toB, inserted) =>
    edits.push({ from, to, text: inserted.toString() }),
  );
  if (edits.length !== 1) return tr;
  const [{ from, to, text }] = edits;
  const line = tr.startState.doc.lineAt(from);
  if (to > line.to) return tr;
  const row = tableRow(tr.startState.field(linesField)[line.number - 1]);
  if (!row) return tr;
  const a = from - line.from;
  const b = to - line.from;
  const { pipes } = row;
  const firstPipe = pipes[0];
  const lastPipe = pipes[pipes.length - 1];
  const closed = pipes.length > row.cells.length;
  if (b <= firstPipe || (a > lastPipe && (closed || a >= line.text.trimEnd().length))) return tr;
  if (a <= firstPipe && (closed ? b > lastPipe : b >= line.length)) return tr;
  let insert = escapeTableInput(text);
  if (insert.endsWith('\\') && pipes.includes(b)) insert = insert.slice(0, -1);
  const covered = pipes.filter((pipe) => pipe >= a && pipe < b);
  if (covered.length === 0 && insert === text) return tr;
  const insertAt = a <= firstPipe ? firstPipe + 1 : insert && covered[0] === a ? a + 1 : a;
  const changes: { from: number; to: number; insert?: string }[] = [];
  let start = a;
  for (const pipe of [...covered, b]) {
    let end = pipe;
    if (pipe !== b && end - 1 > start && line.text[end - 1] === ' ') end -= 1;
    if (start !== a && start < end && line.text[start] === ' ') start += 1;
    if (end > start) changes.push({ from: line.from + start, to: line.from + end });
    start = pipe + 1;
  }
  const at = changes.find((change) => change.from === line.from + insertAt);
  if (at) at.insert = insert;
  else if (insert) changes.push({ from: line.from + insertAt, to: line.from + insertAt, insert });
  const set = tr.startState.changes(changes);
  return {
    changes: set,
    selection: { anchor: set.mapPos(line.from + insertAt, -1) + insert.length },
    userEvent: tr.annotation(Transaction.userEvent),
    scrollIntoView: true,
  };
});

export type LiveMarkdownOptions = { renderFigure: RenderFigure };

/** 打ちながら変わる見た目と、表・記号のキー操作。「Markdown を見る」の間は外す。 */
export function liveMarkdown(options: LiveMarkdownOptions): Extension {
  // 表：列は表のすべての行へ 1 つの変更で足す。行は最後の行の下へ足す。
  const addColumn = (view: EditorView, number: number) => {
    if (view.state.readOnly) return false;
    const lines = view.state.field(linesField);
    const block = tableBlock(lines, number);
    if (!block) return false;
    const changes: { from: number; insert: string }[] = [];
    for (let at = block.head; at <= block.last; at += 1) {
      const line = view.state.doc.line(at);
      const insert = tableColumnInsert(line.text, (lines[at - 1] as TableLine).role);
      changes.push({ from: line.from + insert.at, insert: insert.insert });
    }
    view.dispatch({
      changes,
      selection: { anchor: changes[0].from + changes[0].insert.indexOf('|') + 2 },
      userEvent: 'input.table',
      scrollIntoView: true,
    });
    return true;
  };

  const addRow = (view: EditorView, number: number, column: number) => {
    if (view.state.readOnly) return false;
    const lines = view.state.field(linesField);
    const block = tableBlock(lines, number);
    if (!block) return false;
    const head = lines[block.head - 1] as TableLine;
    const last = view.state.doc.line(block.last);
    const row = emptyTableRow(head.cells.length);
    const cell = Math.min(column, head.cells.length - 1);
    view.dispatch({
      changes: { from: last.to, insert: `\n${row}` },
      selection: { anchor: last.to + 1 + 3 * cell + 2 },
      userEvent: 'input.table',
      scrollIntoView: true,
    });
    return true;
  };

  const onAdd: Hooks['onAdd'] = (view, pos, direction) => {
    const doc = view.state.doc;
    const lines = view.state.field(linesField);
    let number = doc.lineAt(Math.min(pos, doc.length)).number;
    if (lines[number - 1]?.kind !== 'table' && number > 1) number -= 1;
    if (direction === 'column') addColumn(view, number);
    else addRow(view, number, 0);
    view.focus();
  };

  const currentCell = (view: EditorView) => {
    const selection = view.state.selection.main;
    if (!selection.empty) return null;
    const line = view.state.doc.lineAt(selection.head);
    const row = tableRow(view.state.field(linesField)[line.number - 1]);
    if (!row) return null;
    return {
      line,
      row,
      index: cellIndex(row, selection.head - line.from),
      column: selection.head - line.from,
    };
  };

  const neighborRow = (view: EditorView, number: number, step: 1 | -1) => {
    const lines = view.state.field(linesField);
    for (let at = number + step; at >= 1 && at <= lines.length; at += step) {
      const parsed = lines[at - 1];
      if (parsed?.kind !== 'table' || (parsed.role === 'head' && step === 1)) return null;
      if (parsed.role !== 'rule') return { line: view.state.doc.line(at), row: parsed };
    }
    return null;
  };

  const moveTo = (view: EditorView, at: number) => {
    view.dispatch({ selection: { anchor: at }, userEvent: 'select', scrollIntoView: true });
    return true;
  };

  /** Tab で次のセル、Shift+Tab で前のセル。最後のセルの Tab は行を足す（型：Notion・Word）。 */
  const nextCell = (step: 1 | -1) => (view: EditorView) => {
    const current = currentCell(view);
    if (!current) return false;
    const { line, row, index } = current;
    const sameRow = row.cells[index + step];
    if (sameRow) return moveTo(view, line.from + sameRow.to);
    const other = neighborRow(view, line.number, step);
    if (!other) {
      if (step === 1) return addRow(view, line.number, 0);
      return true;
    }
    const cell = step === 1 ? other.row.cells[0] : other.row.cells[other.row.cells.length - 1];
    return moveTo(view, other.line.from + cell.to);
  };

  const enterInTable = (view: EditorView) => {
    const current = currentCell(view);
    if (!current || view.state.readOnly) return false;
    const below = neighborRow(view, current.line.number, 1);
    const { line, row } = current;
    const empty = row.cells.every((cell) => line.text.slice(cell.from, cell.to).trim() === '');
    // 空の最後の行で Enter：その行を消して表の下へ出る（リストの空の行と同じ）。
    if (!below && row.role === 'row' && empty) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '\n' },
        selection: { anchor: line.from + 1 },
        userEvent: 'input',
        scrollIntoView: true,
      });
      return true;
    }
    if (!below) return addRow(view, current.line.number, current.index);
    const cell = below.row.cells[Math.min(current.index, below.row.cells.length - 1)];
    return moveTo(view, below.line.from + cell.to);
  };

  const keepPipe = (side: 'before' | 'after') => (view: EditorView) => {
    const current = currentCell(view);
    if (!current) return false;
    const pipe = side === 'before' ? current.column - 1 : current.column;
    return current.row.pipes.includes(pipe);
  };

  // 記号だけの項目で Enter：記号を消してリスト・引用から抜ける（型：Notion）。
  // CodeMirror の標準は、項目が 1 つのリストでは空行を挟んで続けるため、先に受ける。
  const leaveEmptyItem = (view: EditorView) => {
    const selection = view.state.selection.main;
    if (!selection.empty) return false;
    const line = view.state.doc.lineAt(selection.head);
    const parsed = view.state.field(linesField)[line.number - 1];
    if (
      !parsed ||
      !(
        parsed.kind === 'bullet' ||
        parsed.kind === 'ordered' ||
        parsed.kind === 'todo' ||
        parsed.kind === 'quote'
      )
    )
      return false;
    if (selection.head !== line.to || line.text.slice(parsed.markerTo).trim() !== '') return false;
    // 前の行に文があれば空行を 1 つ挟む。挟まないと、次に書く文が Markdown では前の項目の続きになる。
    const previous = line.number > 1 ? view.state.doc.line(line.number - 1).text : '';
    const gap = previous.trim() ? '\n' : '';
    view.dispatch({
      changes: { from: line.from + parsed.markerFrom, to: line.to, insert: gap },
      selection: { anchor: line.from + parsed.markerFrom + gap.length },
      userEvent: 'delete',
      scrollIntoView: true,
    });
    return true;
  };

  // 本文の始まりで Backspace を押すと、隠した記号を消して文に戻す。
  const removeMarker = (view: EditorView) => {
    const selection = view.state.selection.main;
    if (!selection.empty) return false;
    const line = view.state.doc.lineAt(selection.head);
    const parsed = view.state.field(linesField)[line.number - 1];
    const markerTo = hiddenMarker(parsed);
    if (markerTo === null || !parsed || !('markerFrom' in parsed)) return false;
    if (selection.head !== line.from + markerTo) return false;
    view.dispatch({
      changes: { from: line.from + parsed.markerFrom, to: line.from + markerTo },
      userEvent: 'delete.backward',
    });
    return true;
  };

  // 隠した記号の行で、本文の始まりから ← を押すと前の行の終わりへ抜ける。
  const moveLeftOverMarker = (view: EditorView) => {
    const selection = view.state.selection.main;
    if (!selection.empty) return false;
    const line = view.state.doc.lineAt(selection.head);
    const markerTo = hiddenMarker(view.state.field(linesField)[line.number - 1]);
    if (markerTo === null || selection.head !== line.from + markerTo) return false;
    if (line.from === 0) return true;
    return moveTo(view, line.from - 1);
  };

  // ```言語 の行で Enter：閉じを足した直後の空の行へ移る（行を増やさない）。
  const enterAfterFence = (view: EditorView) => {
    const selection = view.state.selection.main;
    if (!selection.empty) return false;
    const line = view.state.doc.lineAt(selection.head);
    const parsed = view.state.field(linesField)[line.number - 1];
    if (parsed?.kind !== 'fence' || !parsed.open || selection.head !== line.to) return false;
    if (line.number >= view.state.doc.lines) return false;
    const next = view.state.doc.line(line.number + 1);
    if (next.text !== '') return false;
    return moveTo(view, next.from);
  };

  // 打ち終えた記号を Markdown の形に直す（全角の ＃・ー・＞・１．、[] 、```・---）。
  // 打った文字とは別の取り消しの 1 手にする。
  function rewriteAtCursor(view: EditorView) {
    const state = view.state;
    const selection = state.selection.main;
    if (!selection.empty || state.readOnly) return;
    const line = state.doc.lineAt(selection.head);
    const parsed = state.field(linesField)[line.number - 1];
    if (isCode(parsed) || parsed?.kind === 'table' || parsed?.kind === 'svg') return;
    const doc = state.doc;
    const typed = matchTypedMarkup(line.text.slice(0, selection.head - line.from), {
      lineEnd: line.length,
      previousLine: line.number > 1 ? doc.line(line.number - 1).text : '',
      nextLine: line.number < doc.lines ? doc.line(line.number + 1).text : null,
    });
    if (!typed) return;
    view.dispatch({
      changes: { from: line.from + typed.from, to: line.from + typed.to, insert: typed.insert },
      selection: { anchor: line.from + typed.cursor },
      userEvent: 'input.markdown',
      annotations: isolateHistory.of('full'),
    });
  }

  const rewriteTyped = EditorView.updateListener.of((update) => {
    if (!update.docChanged || update.view.composing) return;
    if (
      !update.transactions.some(
        (tr) => tr.isUserEvent('input.type') && !tr.isUserEvent('input.type.compose'),
      )
    )
      return;
    // 更新の途中では dispatch できないので、この打鍵の処理が終わってから直す。
    // 間に別の変更が入っていたら（次の打鍵など）、その時の文で見直さない。
    const view = update.view;
    const state = update.state;
    queueMicrotask(() => {
      if (view.state === state && !view.composing) rewriteAtCursor(view);
    });
  });

  // 変換を確定したら、確定した行の頭の記号（＃　など）を直す。変換で行が変わらなければ直さない。
  // 確定の後に続けて打つ・Enter を押すことがあるので、変換を始めた位置を変更に合わせて追い、その行を見る。
  // 確定を待つ間に次の変換が始まることがあるので、変換ごとに記録を分けて持つ。
  type Composed = { at: number; text: string };
  const tracked = new WeakMap<EditorView, Set<Composed>>();
  const current = new WeakMap<EditorView, Composed>();
  const followComposition = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    for (const value of tracked.get(update.view) ?? [])
      value.at = update.changes.mapPos(value.at, -1);
  });
  function rewriteLeading(view: EditorView, at: number, before: string) {
    const state = view.state;
    if (state.readOnly || at > state.doc.length) return;
    const line = state.doc.lineAt(at);
    if (line.text === before) return;
    const parsed = state.field(linesField)[line.number - 1];
    if (isCode(parsed) || parsed?.kind === 'table' || parsed?.kind === 'svg') return;
    const typed = matchLeadingWideMarker(line.text);
    if (!typed) {
      const head = state.selection.main.head;
      if (head >= line.from && head <= line.to) rewriteAtCursor(view);
      return;
    }
    // カーソルは変更に合わせて動く（確定の後に続けて打った文字の後ろのまま）。
    view.dispatch({
      changes: { from: line.from + typed.from, to: line.from + typed.to, insert: typed.insert },
      userEvent: 'input.markdown',
      annotations: isolateHistory.of('full'),
    });
  }
  const onComposition = EditorView.domEventHandlers({
    compositionstart(_event, view) {
      const head = view.state.selection.main.head;
      const value = { at: head, text: view.state.doc.lineAt(head).text };
      current.set(view, value);
      const set = tracked.get(view) ?? new Set<Composed>();
      set.add(value);
      tracked.set(view, set);
      return false;
    },
    compositionend(_event, view) {
      const value = current.get(view);
      current.delete(view);
      if (!value) return false;
      const finish = () => {
        if (!view.dom.isConnected) return;
        // CodeMirror が確定した文を読み込むまで待つ。
        if (view.composing && current.get(view) !== undefined) return void setTimeout(finish, 60);
        tracked.get(view)?.delete(value);
        rewriteLeading(view, value.at, value.text);
      };
      setTimeout(finish, 60);
      return false;
    },
  });

  return [
    focusedField,
    decorationsField({ onAdd, renderFigure: options.renderFigure }),
    keepCursorOutOfMarkers,
    keepCursorInCells,
    guardTableEdits,
    rewriteTyped,
    followComposition,
    onComposition,
    Prec.high(
      keymap.of([
        { key: 'Tab', run: nextCell(1), shift: nextCell(-1) },
        { key: 'Enter', run: enterInTable },
        { key: 'Enter', run: enterAfterFence },
        { key: 'Enter', run: leaveEmptyItem },
        { key: 'Backspace', run: keepPipe('before') },
        { key: 'Delete', run: keepPipe('after') },
        { key: 'Backspace', run: removeMarker },
        { key: 'ArrowLeft', run: moveLeftOverMarker },
      ]),
    ),
  ];
}
