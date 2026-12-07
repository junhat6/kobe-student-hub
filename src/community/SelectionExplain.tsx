import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Button } from '@base-ui/react/button';
import Icon from '../shared/Icon';
import { AI_ASSIST_LIMITS } from '../shared/ai-assist';
import { AiAssistError, createAiAssistClient } from '../editor/ai-assist-client';
import './selection-explain.css';

/**
 * 選んだ語句を、記事の文脈で解説する（DECISIONS 2026-12-07。型：Readwise Reader の Ghostreader）。
 * ログインしている読者だけに、本文の文字を選んだときに小さな「AI で解説」ボタンを出す。押したときだけ、
 * 選んだ語句と記事の ID を送る（本文はサーバーが公開中の記事から読む）。
 */
export default function SelectionExplain({
  articleId,
  csrfToken,
  container,
}: {
  articleId: string;
  csrfToken: string;
  container: RefObject<HTMLDivElement | null>;
}) {
  const ask = useMemo(() => createAiAssistClient(csrfToken), [csrfToken]);
  const [picked, setPicked] = useState<{ text: string; top: number; left: number } | null>(null);
  const [answer, setAnswer] = useState<
    { state: 'busy' } | { state: 'done'; text: string } | { state: 'failed'; text: string } | null
  >(null);
  const abort = useRef<AbortController | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const answerShown = useRef(false);
  answerShown.current = answer !== null;
  const pickedText = useRef<string | null>(null);
  pickedText.current = picked?.text ?? null;
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    const read = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
      const range = selection.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) return null;
      const text = selection.toString().replace(/\s+/g, ' ').trim();
      const n = Array.from(text).length;
      if (n < 1 || n > AI_ASSIST_LIMITS.selection) return null;
      const rect = range.getBoundingClientRect();
      const box = root.getBoundingClientRect();
      return {
        text,
        top: rect.bottom - box.top + 6,
        left: Math.max(0, Math.min(rect.left - box.left, box.width - 120)),
      };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const next = read();
        // An open answer stays until it is closed or another passage is selected.
        if (!next) {
          if (!answerShown.current) setPicked(null);
          return;
        }
        if (next.text === pickedText.current) return;
        abort.current?.abort();
        setAnswer(null);
        setPicked(next);
      }, 200);
    };
    document.addEventListener('selectionchange', update);
    // A selection made before this chunk arrived still counts.
    update();
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', update);
    };
  }, [container]);
  if (!picked) return null;
  async function explain() {
    if (!picked) return;
    abort.current?.abort();
    abort.current = new AbortController();
    setAnswer({ state: 'busy' });
    try {
      const value = await ask(
        { feature: 'explain', articleId, selection: picked.text },
        abort.current.signal,
      );
      setAnswer({ state: 'done', text: value.text });
    } catch (error) {
      if (error instanceof DOMException) return;
      setAnswer({
        state: 'failed',
        text:
          error instanceof AiAssistError ? error.message : new AiAssistError('unavailable').message,
      });
    }
  }
  return (
    <div
      ref={panel}
      className="selection-explain"
      style={{ top: picked.top, left: picked.left }}
      // Pressing the button must not clear the reader's selection first.
      onPointerDown={(event) => {
        if ((event.target as HTMLElement).closest('button')) event.preventDefault();
      }}
    >
      {!answer ? (
        <Button
          className="selection-explain-button"
          aria-label={`「${picked.text}」を AI に解説してもらう`}
          onClick={() => void explain()}
        >
          <Icon name="sparkle" size={14} />
          AI で解説
        </Button>
      ) : (
        <div
          className="selection-explain-card"
          role="dialog"
          aria-label={`「${picked.text}」の解説`}
        >
          <div className="selection-explain-head">
            <strong>{picked.text}</strong>
            <Button
              className="selection-explain-close"
              aria-label="解説を閉じる"
              onClick={() => {
                abort.current?.abort();
                setAnswer(null);
                setPicked(null);
              }}
            >
              <Icon name="close" size={14} />
            </Button>
          </div>
          <p aria-live="polite" className={answer.state === 'failed' ? 'is-failed' : undefined}>
            {answer.state === 'busy' ? '考えています…' : answer.text}
          </p>
          {answer.state === 'done' && <small>AI による解説です。誤りがあるかもしれません。</small>}
        </div>
      )}
    </div>
  );
}
