import React, { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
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
import { slashCommands } from './slash-commands';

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
}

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
  }
>(function BodyEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  const editable = useRef(new Compartment());
  const uploadToken = useRef(0);

  useLayoutEffect(() => {
    const state = EditorState.create({
      doc: textareaText(props.value),
      extensions: [
        history(),
        uploads,
        // markdown() brings markdownKeymap: Enter continues a list/quote item and clears an empty
        // one, Backspace removes the markup (C25 acceptance 2).
        markdown(),
        // Before the default keymap, so Enter picks a slash command while the menu is open.
        slashCommands({ onImage: () => callbacks.current.onPickImage?.() }),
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
    }),
    [],
  );

  return <div className="editor-body" ref={host} />;
});

export default BodyEditor;
