import React, {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createRoot } from 'react-dom/client';
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder as placeholderText,
  WidgetType,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { textareaText } from './markdown-format';
import {
  closeSlash,
  liveMarkdown,
  openSlash,
  slashExtension,
  slashField,
  slashRange,
  type SlashKey,
  type SlashState,
} from './live/live-markdown';
import {
  applySlashItem,
  filterSlashItems,
  SLASH_ITEMS,
  type SlashItem,
  type SlashItemId,
} from './live/markdown-lines';
import SlashMenu, { slashOptionId } from './live/SlashMenu';
import SvgFigure from '../SvgFigure';
import './live/live.css';
import { installCspStyles } from './live/csp-styles';

// 本番の CSP が CodeMirror の <style> を止めるので、EditorView を作る前に写す仕組みを入れる（csp-styles.ts）。
installCspStyles();

/**
 * The Markdown body field (#306, C25). CodeMirror 6 edits the Markdown string itself, so opening a
 * draft never rewrites `（写真：…）`・`（AIメモ：…）`・embed lines the way a document-model editor
 * (Milkdown・Tiptap) would when it serializes back. The parent keeps the string as the source of
 * truth; this field only reports edits and mirrors replacements made by the parent.
 */
export interface BodyEditorHandle {
  /** Selection as LF offsets, the same offsets formatMarkdown takes. */
  selection(): { start: number; end: number } | null;
  /** Current editor text (line breaks are LF). */
  text(): string | null;
  select(start: number, end: number): void;
  /**
   * Shows an uploading mark at `at` without touching the Markdown; returns its token (#351).
   * With `preview` (an object URL of the file), the picture itself shows while it is saved.
   */
  markUpload(at: number, preview?: string): number;
  /** Removes the icon and returns where it ended up after the edits made meanwhile. */
  takeUpload(token: number): number | null;
  /** スマホの「＋」：カーソルの位置で「/」の一覧を開く。 */
  openSlash(): void;
}

/** 「/」の AI の項目で、左の会話へ渡すもの。passage はカーソルのある段落、heading はその節の見出し。 */
export type AskAi = { kind: 'continue' } | { kind: 'fix'; passage: string; heading: string | null };

/**
 * A pasted or dropped image is saved before its line is written, so the saved Markdown never holds
 * a placeholder; the icon is a decoration that follows the text edited around it (#351).
 */
const addUpload = StateEffect.define<{ token: number; at: number; preview?: string }>();
const dropUpload = StateEffect.define<number>();
class UploadWidget extends WidgetType {
  constructor(readonly preview?: string) {
    super();
  }
  eq(other: UploadWidget) {
    return other.preview === this.preview;
  }
  toDOM() {
    const icon = document.createElement('span');
    icon.className = 'editor-upload-pending';
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', '画像を保存中');
    if (!this.preview) return icon;
    // Zenn・GitHub show the pasted picture at once; the line is written only after it is saved.
    const box = document.createElement('span');
    box.className = 'editor-upload-preview';
    const image = document.createElement('img');
    image.src = this.preview;
    image.alt = '';
    box.appendChild(image);
    box.appendChild(icon);
    return box;
  }
  ignoreEvent() {
    return true;
  }
}
const uploads = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    let next = set.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addUpload))
        next = next.update({
          add: [
            Decoration.widget({
              widget: new UploadWidget(effect.value.preview),
              side: 1,
              token: effect.value.token,
            }).range(effect.value.at),
          ],
        });
      else if (effect.is(dropUpload)) {
        const token = effect.value;
        next = next.update({ filter: (_from, _to, value) => value.spec.token !== token });
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const filesOf = (list: FileList | null | undefined) => (list ? Array.from(list) : []);

/** Parent-driven replacements: mirrored into the editor but never reported back as user input. */
const external = Annotation.define<boolean>();
/** Matches the old textarea's maxLength; the 256 KiB byte limit still shows its own alert. */
const MAX_LENGTH = 262144;

/** The smallest replacement that turns `from` into `to`, so the cursor and undo stay local. */
function diff(from: string, to: string) {
  let start = 0;
  const limit = Math.min(from.length, to.length);
  while (start < limit && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  let end = 0;
  while (
    end < limit - start &&
    from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)
  )
    end++;
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) };
}

/** Like the old textarea's `disabled`: not editable, and announced as unavailable. */
const lockExtensions = (disabled: boolean) => [
  EditorView.editable.of(!disabled),
  EditorState.readOnly.of(disabled),
  EditorView.contentAttributes.of(disabled ? { 'aria-disabled': 'true' } : {}),
];

/** 本文に貼った SVG の図を、公開記事と同じ部品で描く。外すときは描画の後に片付ける。 */
function renderFigure(container: HTMLElement, source: string, index: number) {
  const root = createRoot(container);
  root.render(<SvgFigure source={source} index={index} />);
  return () => queueMicrotask(() => root.unmount());
}

const PASSAGE_MAX = 600;

/** 「/AI にここを直してもらう」で渡す段落（空行で区切った塊）と、その節の見出し。 */
function passageAround(view: EditorView, slash: { from: number; to: number }): AskAi {
  const doc = view.state.doc;
  const text = (n: number) => {
    const line = doc.line(n);
    if (slash.from >= line.from && slash.to <= line.to)
      return line.text.slice(0, slash.from - line.from) + line.text.slice(slash.to - line.from);
    return line.text;
  };
  const at = doc.lineAt(slash.from).number;
  let first = at;
  let last = at;
  if (!text(at).trim()) {
    // 空の行で頼んだら、すぐ上の段落を直す。
    while (first > 1 && !text(first).trim()) first -= 1;
    last = first;
  }
  while (first > 1 && text(first - 1).trim() && !/^#{1,6}\s/.test(text(first))) first -= 1;
  while (last < doc.lines && text(last + 1).trim() && !/^#{1,6}\s/.test(text(last + 1))) last += 1;
  const lines: string[] = [];
  for (let n = first; n <= last; n += 1) lines.push(text(n));
  let heading: string | null = null;
  for (let n = first; n >= 1; n -= 1) {
    const match = /^#{1,6}\s+(.+)$/.exec(text(n));
    if (match) {
      heading = match[1].trim();
      break;
    }
  }
  const passage = Array.from(lines.join('\n').trim()).slice(0, PASSAGE_MAX).join('');
  return { kind: 'fix', passage, heading };
}

const BodyEditor = forwardRef<
  BodyEditorHandle,
  {
    id: string;
    labelledBy: string;
    value: string;
    disabled: boolean;
    placeholder: string;
    onChange(value: string): void;
    onCompositionStart(): void;
    onCompositionEnd(): void;
    /** Returns true when the paste was handled (an embed line was inserted). */
    onPaste(text: string): boolean;
    /**
     * Files pasted or dropped at `at`. Returns true when they were taken (uploaded or refused with
     * a reason); a paste of only text never reaches here.
     */
    onFiles?(files: File[], at: number): boolean;
    /** Ctrl/Cmd+B. */
    onBold(): void;
    /** 「/画像」 in the slash menu: open the image picker; the image goes where the slash was. */
    onPickImage?(): void;
    /** 「/SVG の図」：.svg のファイルを選ぶ。図の文は「/」のあった所に入る。 */
    onPickSvg?(): void;
    /** 「/AI に…」：左の会話につなぐ。無ければ一覧に AI の項目を出さない。 */
    onAskAi?(request: AskAi): void;
    /** 生の Markdown を見せる（打ちながら変わる見た目を外す）。 */
    raw: boolean;
    onToggleRaw(): void;
  }
>(function BodyEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  const editable = useRef(new Compartment());
  const live = useRef(new Compartment());
  const uploadToken = useRef(0);
  const menuId = useId();
  const [menu, setMenu] = useState<SlashState | null>(null);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<CSSProperties>({});
  const items = useMemo(() => {
    const available = SLASH_ITEMS.filter(
      (item) => (item.id !== 'ai-continue' && item.id !== 'ai-fix') || Boolean(props.onAskAi),
    ).map((item) =>
      item.id === 'raw' && props.raw ? { ...item, label: '書いた見た目に戻す' } : item,
    );
    return menu ? filterSlashItems(available, menu.query) : [];
  }, [menu, props.onAskAi, props.raw]);
  const open = menu?.armed === true && items.length > 0;
  const keyHandler = useRef<(key: SlashKey) => boolean>(() => false);
  keyHandler.current = (key) => {
    if (!open) return false;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const step = key === 'ArrowDown' ? 1 : -1;
      setActive((current) => (current + step + items.length) % items.length);
      return true;
    }
    const item = items[Math.min(active, items.length - 1)];
    if (!item) return false;
    pick(item);
    return true;
  };

  useLayoutEffect(() => {
    const state = EditorState.create({
      doc: textareaText(props.value),
      extensions: [
        history(),
        uploads,
        // Before the default keymap, so Enter picks a slash item while the menu is open.
        slashExtension((key) => keyHandler.current(key)),
        // 打ちながら変わる見た目と表の Tab（DECISIONS 2026-12-09「書き心地」）。markdown() より前に置き、
        // 表の Enter・見出しの Backspace を先に受ける。
        live.current.of(props.raw ? [] : liveMarkdown({ renderFigure })),
        // markdown() brings markdownKeymap: Enter continues a list/quote item and clears an empty
        // one, Backspace removes the markup (C25 acceptance 2).
        markdown(),
        keymap.of([
          {
            key: 'Mod-b',
            run: (v) => {
              if (!v.composing) callbacks.current.onBold();
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        EditorView.lineWrapping,
        placeholderText(props.placeholder),
        editable.current.of(lockExtensions(props.disabled)),
        EditorView.contentAttributes.of({
          id: props.id,
          'aria-labelledby': props.labelledBy,
          spellcheck: 'false',
          autocapitalize: 'off',
        }),
        EditorState.changeFilter.of(
          (tr) => Boolean(tr.annotation(external)) || tr.newDoc.length <= MAX_LENGTH,
        ),
        EditorView.domEventHandlers({
          compositionstart: () => {
            callbacks.current.onCompositionStart();
            return false;
          },
          compositionend: () => {
            callbacks.current.onCompositionEnd();
            return false;
          },
          paste: (event, v) => {
            if (v.composing) return false;
            // A screenshot or a copied image file arrives as files; text keeps the old path.
            const files = filesOf(event.clipboardData?.files);
            if (files.length && callbacks.current.onFiles) {
              // A selection is kept; the image goes on its own line after it.
              if (callbacks.current.onFiles(files, v.state.selection.main.to)) {
                event.preventDefault();
                return true;
              }
              return false;
            }
            const handled = callbacks.current.onPaste(
              event.clipboardData?.getData('text/plain') ?? '',
            );
            if (handled) event.preventDefault();
            return handled;
          },
          // Without this, CodeMirror reads a dropped file as text into the body.
          drop: (event, v) => {
            const files = filesOf(event.dataTransfer?.files);
            if (!files.length || !callbacks.current.onFiles || v.state.readOnly) return false;
            event.preventDefault();
            const at = v.posAtCoords({ x: event.clientX, y: event.clientY }) ?? v.state.doc.length;
            callbacks.current.onFiles(files, at);
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          const slash = update.state.field(slashField);
          if (slash !== update.startState.field(slashField)) setMenu(slash);
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.every((tr) => tr.annotation(external))) return;
          callbacks.current.onChange(update.state.doc.toString());
        }),
      ],
    });
    const created = new EditorView({ state, parent: host.current! });
    view.current = created;
    return () => {
      created.destroy();
      view.current = null;
    };
    // The view is created once per mount; later props are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Parent replacements (format buttons, AI memo removal, photo placement, another draft) are
  // applied before the parent's own layout effect restores the selection.
  useLayoutEffect(() => {
    const current = view.current;
    if (!current) return;
    const doc = current.state.doc.toString();
    const next = textareaText(props.value);
    if (doc === next) return;
    current.dispatch({ changes: diff(doc, next), annotations: external.of(true) });
  }, [props.value]);

  useEffect(() => {
    view.current?.dispatch({
      effects: editable.current.reconfigure(lockExtensions(props.disabled)),
    });
  }, [props.disabled]);

  useEffect(() => {
    view.current?.dispatch({
      effects: live.current.reconfigure(props.raw ? [] : liveMarkdown({ renderFigure })),
    });
  }, [props.raw]);

  // 開いたときと絞り込むたびに、先頭の項目を選ぶ。
  const query = menu?.query;
  useEffect(() => {
    if (query !== undefined) setActive(0);
  }, [query]);

  // 一覧を「/」の下に出す。欄の幅を超えないよう、右端で止める。
  const slashFrom = menu?.from;
  useLayoutEffect(() => {
    const current = view.current;
    const parent = host.current;
    if (slashFrom === undefined || !current || !parent) return;
    const coords = current.coordsAtPos(slashFrom);
    const box = parent.getBoundingClientRect();
    if (!coords) return;
    const width = Math.min(288, box.width);
    setPosition({
      top: coords.bottom - box.top + 4,
      left: Math.max(0, Math.min(coords.left - box.left, box.width - width)),
    });
  }, [slashFrom]);

  // 本文に、開いている一覧と選んでいる項目を読み上げ用に結びつける。
  const activeItem = open ? items[Math.min(active, items.length - 1)] : null;
  useEffect(() => {
    const content = view.current?.contentDOM;
    if (!content) return;
    content.setAttribute('aria-autocomplete', 'list');
    if (open) content.setAttribute('aria-controls', menuId);
    else content.removeAttribute('aria-controls');
    if (activeItem)
      content.setAttribute('aria-activedescendant', slashOptionId(menuId, activeItem.id));
    else content.removeAttribute('aria-activedescendant');
  }, [open, activeItem, menuId]);

  function pick(item: SlashItem) {
    const current = view.current;
    if (!current) return;
    const range = slashRange(current.state);
    if (!range) return;
    const doc = current.state.doc;
    const line = doc.lineAt(range.from);
    const request = item.id === 'ai-fix' ? passageAround(current, range) : null;
    const result = applySlashItem(
      line.text,
      { from: range.from - line.from, to: range.to - line.from },
      item.id,
      line.number > 1 ? doc.line(line.number - 1).text : '',
      line.number < doc.lines ? doc.line(line.number + 1).text : null,
    );
    current.dispatch({
      changes: result.changes.map((change) => ({
        from: line.from + change.from,
        to: line.from + change.to,
        insert: change.insert,
      })),
      selection: { anchor: line.from + result.cursor },
      effects: closeSlash.of(null),
      userEvent: 'input.slash',
      scrollIntoView: true,
    });
    const act: Partial<Record<SlashItemId, () => void>> = {
      image: () => callbacks.current.onPickImage?.(),
      svg: () => callbacks.current.onPickSvg?.(),
      raw: () => callbacks.current.onToggleRaw(),
      'ai-continue': () => callbacks.current.onAskAi?.({ kind: 'continue' }),
      'ai-fix': () => request && callbacks.current.onAskAi?.(request),
    };
    const action = act[item.id];
    if (action) action();
    else current.focus();
  }

  useImperativeHandle(
    ref,
    () => ({
      selection() {
        const current = view.current;
        if (!current) return null;
        const main = current.state.selection.main;
        return { start: main.from, end: main.to };
      },
      text() {
        return view.current ? view.current.state.doc.toString() : null;
      },
      select(start, end) {
        const current = view.current;
        if (!current) return;
        const length = current.state.doc.length;
        if (start < 0 || end < start || end > length) return;
        current.focus();
        current.dispatch({
          selection: EditorSelection.single(start, end),
          scrollIntoView: true,
        });
      },
      markUpload(at, preview) {
        const token = ++uploadToken.current;
        const current = view.current;
        if (current)
          current.dispatch({
            effects: addUpload.of({
              token,
              at: Math.min(Math.max(at, 0), current.state.doc.length),
              ...(preview ? { preview } : {}),
            }),
          });
        return token;
      },
      takeUpload(token) {
        const current = view.current;
        if (!current) return null;
        let found: number | null = null;
        current.state.field(uploads).between(0, current.state.doc.length, (from, _to, value) => {
          if (value.spec.token === token) {
            found = from;
            return false;
          }
        });
        current.dispatch({ effects: dropUpload.of(token) });
        return found;
      },
      openSlash() {
        const current = view.current;
        if (!current || current.state.readOnly) return;
        current.focus();
        const head = current.state.selection.main.head;
        const line = current.state.doc.lineAt(head);
        // 文の途中なら次の行に「/」を置く（行頭の記号を当てられるように）。
        const insert = line.text.trim() ? '\n/' : '/';
        const at = line.text.trim() ? line.to : head;
        current.dispatch({
          changes: { from: at, insert },
          selection: { anchor: at + insert.length },
          effects: openSlash.of(at + insert.length - 1),
          userEvent: 'input.slash',
          scrollIntoView: true,
        });
      },
    }),
    [],
  );

  return (
    <div className="editor-body-wrap">
      <div
        className={'editor-body' + (props.raw ? ' editor-body--raw' : ' editor-body--live')}
        ref={host}
      />
      {open && (
        <SlashMenu
          id={menuId}
          items={items}
          active={Math.min(active, items.length - 1)}
          onPick={pick}
          onHover={setActive}
          style={position}
        />
      )}
    </div>
  );
});

export default BodyEditor;
