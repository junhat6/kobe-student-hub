import { CardColumnsPicker, useCardColumns } from '../shared/CardColumnsPicker';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@base-ui/react/button';
import AccountSessionBoundary from '../account/AccountSessionBoundary';
import Breadcrumbs, { MY_PAGE_TRAIL } from '../shell/Breadcrumbs';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import EmptySprout from '../shared/EmptySprout';
import Icon from '../shared/Icon';
import PublicArticleCard from '../editor/PublicArticleCard';
import PublicProjectCard from '../editor/PublicProjectCard';
import BookmarkButton from './BookmarkButton';
import { createBookmarkClient } from './client';
import type { BookmarkEntry } from './types';
import '../account/account.css';
import './bookmarks.css';

/**
 * The owner's bookmarks (2026-11-29, 型: X のブックマーク・YouTube の「後で見る」). Title-only cards,
 * newest first; the picture's shape tells an article (sheet) from a work (cubes). A ribbon on each
 * card removes it in place, and stays so a mistaken tap can be undone before leaving the page.
 */
function OwnBookmarks({ csrfToken, fetcher }: { csrfToken: string; fetcher: typeof fetch }) {
  const client = useMemo(() => createBookmarkClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const [entries, setEntries] = useState<BookmarkEntry[] | null>(null),
    [next, setNext] = useState<number | null>(null),
    [failed, setFailed] = useState(false),
    [busy, setBusy] = useState(false);
  const cardColumns = useCardColumns('bookmarks');
  const mounted = useRef(true);
  const load = useCallback(
    async (offset: number, signal?: AbortSignal) => {
      const page = await client.list(offset, signal);
      if (!mounted.current || signal?.aborted) return;
      setEntries((current) => (offset && current ? [...current, ...page.entries] : page.entries));
      setNext(page.nextOffset);
      setFailed(false);
    },
    [client],
  );
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    load(0, controller.signal).catch(() => {
      if (mounted.current && !controller.signal.aborted) setFailed(true);
    });
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [load]);
  async function more(offset: number) {
    setBusy(true);
    try {
      await load(offset);
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <section aria-label="自分のブックマーク" className="bookmarks card-view">
      <div className="bookmarks-bar">
        <p className="bookmarks-private">
          <Icon name="lock" size={16} />
          自分だけに表示
        </p>
        {entries && entries.length > 0 && (
          <CardColumnsPicker columns={cardColumns.columns} choose={cardColumns.choose} />
        )}
      </div>
      {failed && (
        <p role="status" className="bookmarks-status">
          ブックマークを読み込めませんでした。
          <Button disabled={busy} onClick={() => void more(entries ? (next ?? 0) : 0)}>
            もう一度
          </Button>
        </p>
      )}
      {entries ? (
        entries.length ? (
          <ul className="bookmark-grid card-columns" {...cardColumns.gridProps}>
            {entries.map((entry) => (
              <li key={entry.kind + ':' + entry.contentId} className="bookmark-item">
                {entry.title === null ? (
                  <article className="content-card bookmark-gone">
                    <div className="content-card-body">
                      <h2>現在は公開されていません</h2>
                    </div>
                  </article>
                ) : entry.kind === 'article' ? (
                  <PublicArticleCard
                    entry={{ id: entry.contentId, title: entry.title }}
                    surface="ordinary"
                    titleOnly
                    headingLevel={2}
                  />
                ) : (
                  <PublicProjectCard
                    project={{ id: entry.contentId, title: entry.title }}
                    surface="ordinary"
                    titleOnly
                  />
                )}
                <span className="bookmark-corner">
                  <BookmarkButton
                    kind={entry.kind}
                    contentId={entry.contentId}
                    initialSaved
                    title={entry.title ?? '公開されていない記事・作品'}
                  />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty bookmarks-empty">
            <EmptySprout />
            <p>ブックマークはまだありません。</p>
            <Link className="primary" to="/search">
              記事・作品を探す
            </Link>
          </div>
        )
      ) : (
        !failed && <LoadingSkeleton shape="rows" label="ブックマークを読み込んでいます…" />
      )}
      {entries && next !== null && !failed && (
        <div className="bookmarks-more">
          <Button disabled={busy} onClick={() => void more(next)}>
            さらに表示
          </Button>
        </div>
      )}
    </section>
  );
}
export default function BookmarksPage() {
  return (
    // Wide like the other list screens, so the 2/3/4 column choice has room (owner 2026-12-03).
    <section className="account-page account-page-wide">
      <Breadcrumbs items={[...MY_PAGE_TRAIL, { label: 'ブックマーク' }]} />
      <AccountSessionBoundary
        title="ブックマーク"
        signedOutContent={
          <div className="account-signed-out">
            <Link className="primary" to="/login">
              ログインしてブックマークを見る
            </Link>
            <Link to="/signup">初めての方は学生として登録する</Link>
          </div>
        }
      >
        {(session) => <OwnBookmarks {...session} />}
      </AccountSessionBoundary>
    </section>
  );
}
