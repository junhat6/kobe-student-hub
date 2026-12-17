import { useEffect, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { Link } from 'react-router-dom';
import Icon from '../../shared/Icon';
import type { ChatSession } from '../../shared/writing-chat';
import type { ChatClient } from './chat-client';

const when = (n: number) =>
  new Intl.DateTimeFormat('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(n);

/**
 * これまでの書くセッション（DECISIONS 2026-12-17）。型：ChatGPT・Claude の会話の一覧（題か最初の一言・最後に触った時）。
 * 新しく書くは見出しの「＋」。
 * 開いたときだけ本人の一覧を読む。公開中のセッションには記事へのリンクを出す。
 */
export default function ChatSessions({
  client,
  current,
  busy = false,
  onOpen,
  onClose,
}: {
  client: ChatClient;
  current: string | null;
  /** AI が答えている間は開けない（見出しの「＋」と同じ）。 */
  busy?: boolean;
  onOpen: (draftId: string) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<ChatSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    client
      .sessions(controller.signal)
      .then(setRows)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [client]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) close.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Once the list arrives, the keyboard starts on its first (most recent) session.
  const loaded = rows !== null;
  useEffect(() => {
    if (loaded) panel.current?.querySelector<HTMLElement>('button:not(:disabled), a')?.focus();
  }, [loaded]);
  return (
    <nav className="chat-sessions" aria-label="これまでの会話" ref={panel}>
      {failed ? (
        <p className="chat-sessions-note" role="alert">
          一覧を読み込めませんでした。
        </p>
      ) : rows === null ? (
        <p className="chat-sessions-note" role="status" aria-busy="true">
          <span className="sr-only">読み込んでいます</span>
          <span className="chat-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </p>
      ) : (
        <ol className="chat-sessions-list">
          {rows.length === 0 && <li className="chat-sessions-note">まだありません。</li>}
          {rows.map((s) => (
            <li key={s.draftId}>
              <Button
                className="chat-session"
                aria-current={s.draftId === current ? 'true' : undefined}
                disabled={busy}
                onClick={() => onOpen(s.draftId)}
              >
                <span className="chat-session-title">{s.title.trim() || s.first}</span>
                <time dateTime={new Date(s.lastAt).toISOString()}>{when(s.lastAt)}</time>
              </Button>
              {s.published && (
                <Link
                  className="chat-icon-button chat-session-published"
                  to={'/articles/' + s.published}
                  aria-label="公開した記事を開く"
                  title="公開済み"
                >
                  <Icon name="globe" size={16} />
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}
    </nav>
  );
}
