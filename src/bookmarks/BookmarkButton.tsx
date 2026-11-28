import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { authoringUiEnabled } from '../account/routes';
import { useViewer } from '../shell/viewer';
import { createBookmarkClient } from './client';
import type { BookmarkReference } from './types';
import './bookmarks.css';

type State =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; saved: boolean }
  | { kind: 'saving'; saved: boolean }
  // The change did not take, or the stored state could not be read: shown, never resent by itself.
  | { kind: 'failed'; saved: boolean };

const NAME = 'ブックマーク';

function Ribbon({ filled }: { filled: boolean }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" focusable="false">
      <path
        d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.5-6.5 4.5v-16a1 1 0 0 1 1-1z"
        fill={filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Owner-only "read later" (2026-11-29, 型: X・Instagram・daily.dev のしおり). An icon only: the
 * filled ribbon and aria-pressed say it is saved. No count is kept or shown to anyone. Signed-out
 * readers get the same icon as a link to log in. A failed change is never resent automatically;
 * the button re-reads what the server stored.
 */
export default function BookmarkButton({
  kind,
  contentId,
  initialSaved,
  title,
}: BookmarkReference & {
  /** Known from the owner's own list: skip the first read. */
  initialSaved?: boolean;
  /** Names the target when several buttons share a screen (the bookmark list). */
  title?: string;
}) {
  const { viewer } = useViewer();
  const csrf = viewer.status === 'signed-in' ? viewer.csrfToken : null;
  const client = useMemo(() => (csrf ? createBookmarkClient(csrf, fetch) : null), [csrf]);
  const [state, setState] = useState<State>({ kind: 'idle' });
  useEffect(() => {
    if (!client) {
      setState({ kind: 'idle' });
      return;
    }
    if (initialSaved !== undefined) {
      setState({ kind: 'ready', saved: initialSaved });
      return;
    }
    const controller = new AbortController();
    setState({ kind: 'loading' });
    client.saved({ kind, contentId }, controller.signal).then(
      (saved) => {
        if (!controller.signal.aborted) setState({ kind: 'ready', saved });
      },
      () => {
        if (!controller.signal.aborted) setState({ kind: 'failed', saved: false });
      },
    );
    return () => controller.abort();
  }, [client, kind, contentId, initialSaved]);
  if (!authoringUiEnabled) return null;
  if (viewer.status === 'signed-out')
    return (
      <Link className="bookmark-toggle" to="/login" aria-label={`${NAME}（ログイン）`} title={NAME}>
        <Ribbon filled={false} />
      </Link>
    );
  const saved = state.kind === 'idle' || state.kind === 'loading' ? false : state.saved;
  const busy =
    !client || state.kind === 'idle' || state.kind === 'loading' || state.kind === 'saving';
  async function toggle() {
    if (!client || busy) return;
    const next = !saved;
    setState({ kind: 'saving', saved: next });
    try {
      setState({ kind: 'ready', saved: await client.set({ kind, contentId }, next) });
    } catch {
      // Unknown outcome: read what the server stored instead of sending again.
      try {
        const stored = await client.saved({ kind, contentId });
        setState(
          stored === next ? { kind: 'ready', saved: stored } : { kind: 'failed', saved: stored },
        );
      } catch {
        setState({ kind: 'failed', saved });
      }
    }
  }
  return (
    <span className="bookmark">
      <button
        type="button"
        className={
          'bookmark-toggle' +
          (saved ? ' is-saved' : '') +
          (state.kind === 'failed' ? ' is-failed' : '')
        }
        aria-label={title ? `${title}を${NAME}` : NAME}
        aria-pressed={state.kind === 'ready' || state.kind === 'saving' ? saved : undefined}
        title={saved ? 'ブックマークを外す' : NAME}
        disabled={busy}
        onClick={() => void toggle()}
      >
        <Ribbon filled={saved} />
      </button>
      {/* Failures stay visible (ux-rubric 原則6); success is the filled ribbon alone. */}
      <span role="status" className={state.kind === 'failed' ? 'bookmark-error' : 'sr-only'}>
        {state.kind === 'failed' ? 'ブックマークできませんでした' : ''}
      </span>
    </span>
  );
}
