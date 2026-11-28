import { useRef } from 'react';
import type { ReactNode } from 'react';
import CopyButton from './shared/CopyButton';
export default function CodeBlock({
  children,
  filename,
}: {
  children?: ReactNode;
  /** Zenn の「```js:src/app.js」で書いたファイル名。 */
  filename?: string;
}) {
  const pre = useRef<HTMLPreElement>(null);
  // When the clipboard refuses, select the code so the device's own copy works at once.
  const select = () => {
    const selection = window.getSelection();
    if (!pre.current || !selection) return;
    pre.current.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(pre.current);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  return (
    <div className={filename ? 'code-block code-block-named' : 'code-block'}>
      <div className="code-tools">
        <CopyButton
          label="コードをコピー"
          text={() => pre.current?.textContent ?? ''}
          onFailed={select}
        />
      </div>
      {/* After the tools, so the name sits on the code in the editor's row layout too. */}
      {filename && <div className="code-filename">{filename}</div>}
      {/* Focusable so keyboard users can scroll long lines on narrow screens. */}
      <pre ref={pre} tabIndex={0} aria-label={filename ? 'コード ' + filename : 'コード'}>
        {children}
      </pre>
    </div>
  );
}
