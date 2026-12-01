import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Popover } from '@base-ui/react/popover';
import { createModerationClient } from '../editor/moderation-client';
import type { OwnModerationNotice } from '../notification-types';
import { noticeLabel } from '../shared/notice-label';
import Icon from '../shared/Icon';
import { hasUnseen, markSeen, onSeenChange, readSeenAt } from './notice-seen';
import { NoticeTime } from '../shared/PublicTime';
import { createCommentsClient } from '../community/comments-client';
import { commentTargetPath, type CommentNotice } from '../comment-types';
import { createQaClient } from '../qa/qa-client';
import type { QaNotice } from '../qa-types';
import { likeLine, likeNoticesOff, readLikeNotices, setLikeNoticesOff } from './like-notices';
import type { LikeNotice } from '../like-notice-types';

/** Like lines shown at most, so they never push comments or moderation notices out of view. */
const likesShown = 3;

const shown = 5;

/**
 * Header bell for the signed-in reader's own notices (moderation results). It reads the same
 * owner-only API as the account page, once per session token and again when opened. The dot
 * only says "something new"; counts and push/email nudges are deliberately not offered.
 */
export default function NotificationBell({ session }: { session: string }) {
  const client = useMemo(() => createModerationClient(), []);
  // DECISIONS 2026-11-29: comments on your articles and replies to your comments share the bell.
  const comments = useMemo(() => createCommentsClient(), []);
  const [commentItems, setCommentItems] = useState<CommentNotice[]>([]);
  // DECISIONS 2026-11-30: answers to your questions and your answer chosen as the best share it too.
  const qa = useMemo(() => createQaClient(), []);
  const [qaItems, setQaItems] = useState<QaNotice[]>([]);
  // DECISIONS 2026-12-01: likes on your articles, one line per article. They are quiet: they never
  // light the dot, show only when the bell is opened, and can be turned off from the bell.
  const [likesOff, setLikesOff] = useState(likeNoticesOff);
  const [likeItems, setLikeItems] = useState<LikeNotice[]>([]);
  const [items, setItems] = useState<OwnModerationNotice[] | null>(null),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0),
    [open, setOpen] = useState(false),
    [seenAt, setSeenAt] = useState(readSeenAt),
    // What was already seen when the panel opened, so the new rows stay marked while it is open.
    [highlightFrom, setHighlightFrom] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => onSeenChange(() => setSeenAt(readSeenAt())), []);
  useEffect(() => {
    let live = true;
    setFailed(false);
    client.ownNotifications().then(
      (value) => {
        if (!live) return;
        setItems(value);
        if (openRef.current) markSeen(value);
      },
      () => live && setFailed(true),
    );
    // A failed comment read leaves the moderation notices as they are.
    comments.notices().then(
      (value) => {
        if (!live) return;
        setCommentItems(value);
        if (openRef.current) markSeen(value);
      },
      () => {},
    );
    qa.notices().then(
      (value) => {
        if (!live) return;
        setQaItems(value);
        if (openRef.current) markSeen(value);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client, comments, qa, session, attempt]);
  useEffect(() => {
    let live = true;
    setLikeItems([]);
    if (likesOff) return;
    readLikeNotices().then(
      (value) => live && setLikeItems(value.slice(0, likesShown)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [session, attempt, likesOff]);
  const unseen =
    (!!items && hasUnseen(items, seenAt)) ||
    hasUnseen(commentItems, seenAt) ||
    hasUnseen(qaItems, seenAt);
  const merged = [
    ...(items ?? []).map((item) => ({ kind: 'moderation' as const, item })),
    ...commentItems.map((item) => ({ kind: 'comment' as const, item })),
    ...qaItems.map((item) => ({ kind: 'qa' as const, item })),
    ...likeItems.map((item) => ({ kind: 'like' as const, item })),
  ].sort((a, b) => b.item.createdAt - a.item.createdAt);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setHighlightFrom(readSeenAt());
        if (items) markSeen(items);
        markSeen(commentItems);
        markSeen(qaItems);
        setAttempt((n) => n + 1);
      }}
    >
      <Popover.Trigger
        className="header-bell"
        aria-label={unseen ? 'お知らせ（新しいお知らせがあります）' : 'お知らせ'}
      >
        <Icon name="bell" size={20} />
        {unseen && <span className="header-bell-dot" aria-hidden="true" />}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={8} align="end" className="menu-positioner">
          <Popover.Popup className="menu-popup bell-popup" aria-label="お知らせ">
            <Popover.Title className="bell-title">お知らせ</Popover.Title>
            {failed && !items ? (
              <p className="bell-empty" role="alert">
                読み込めませんでした。
                <button
                  type="button"
                  className="bell-retry"
                  onClick={() => setAttempt((n) => n + 1)}
                >
                  もう一度
                </button>
              </p>
            ) : !items ? (
              <p className="bell-empty">読み込み中…</p>
            ) : merged.length === 0 ? (
              <p className="bell-empty">お知らせはまだありません</p>
            ) : (
              <ul className="bell-list">
                {merged.slice(0, shown).map((entry) => {
                  if (entry.kind === 'like')
                    return (
                      <li key={'like.' + entry.item.articleId}>
                        <Popover.Close
                          className="bell-item-link"
                          render={<Link to={`/articles/${entry.item.articleId}`} />}
                        >
                          <b>
                            <Icon name="heart" size={14} />
                            {likeLine(entry.item)}
                          </b>
                          <span className="bell-item-title">{entry.item.title}</span>
                          <NoticeTime at={entry.item.createdAt} />
                        </Popover.Close>
                      </li>
                    );
                  if (entry.kind === 'qa')
                    return (
                      <li
                        key={'qa.' + entry.item.id}
                        className={entry.item.createdAt > highlightFrom ? 'is-new' : undefined}
                      >
                        <Popover.Close
                          className="bell-item-link"
                          render={
                            <Link
                              to={`/questions/${entry.item.questionId}#answer-${entry.item.answerId}`}
                            />
                          }
                        >
                          <b>
                            {entry.item.createdAt > highlightFrom && (
                              <span className="sr-only">新着 </span>
                            )}
                            <Icon
                              name={entry.item.kind === 'accepted' ? 'check' : 'question'}
                              size={14}
                            />
                            {entry.item.kind === 'accepted'
                              ? `${entry.item.authorName}さんがベストアンサーに選びました`
                              : `${entry.item.authorName}さんが回答`}
                          </b>
                          <span className="bell-item-title">{entry.item.title}</span>
                          <NoticeTime at={entry.item.createdAt} />
                        </Popover.Close>
                      </li>
                    );
                  const { kind, item } = entry;
                  return kind === 'comment' ? (
                    <li
                      key={'comment.' + item.id}
                      className={item.createdAt > highlightFrom ? 'is-new' : undefined}
                    >
                      <Popover.Close
                        className="bell-item-link"
                        render={
                          <Link
                            to={`${commentTargetPath(item.targetKind, item.linkId)}#comment-${item.id}`}
                          />
                        }
                      >
                        <b>
                          {item.createdAt > highlightFrom && <span className="sr-only">新着 </span>}
                          <Icon name={item.kind === 'reply' ? 'reply' : 'comment'} size={14} />
                          {item.authorName}さんが{item.kind === 'reply' ? '返信' : 'コメント'}
                        </b>
                        <span className="bell-item-title">{item.title}</span>
                        <NoticeTime at={item.createdAt} />
                      </Popover.Close>
                    </li>
                  ) : (
                    <li
                      key={item.id}
                      className={item.createdAt > highlightFrom ? 'is-new' : undefined}
                    >
                      <b>
                        {item.createdAt > highlightFrom && <span className="sr-only">新着 </span>}
                        {noticeLabel(item)}
                      </b>
                      <span className="bell-item-title">{item.title}</span>
                      <NoticeTime at={item.createdAt} />
                    </li>
                  );
                })}
              </ul>
            )}
            {merged.some((m) => m.kind === 'moderation') && (
              <Popover.Close
                className="menu-item bell-more"
                render={<Link to="/account#notifications" />}
              >
                理由と相談先をマイページで見る
              </Popover.Close>
            )}
            <button
              type="button"
              className="bell-like-toggle"
              onClick={() => {
                setLikeNoticesOff(!likesOff);
                setLikesOff(!likesOff);
              }}
            >
              <Icon name="heart" size={14} />
              {likesOff ? 'いいねのお知らせをオンにする' : 'いいねのお知らせをオフにする'}
            </button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
