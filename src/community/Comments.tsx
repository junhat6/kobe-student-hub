import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Menu } from '@base-ui/react/menu';
import { Dialog } from '@base-ui/react/dialog';
import {
  COMMENT_MAX_CHARS,
  COMMENT_REPORT_REASONS,
  type CommentReportReason,
  type CommentTargetKind,
  type PublicComment,
} from '../comment-types';
import { useViewer } from '../shell/viewer';
import Icon from '../shared/Icon';
import { AuthorAvatar } from '../shared/public-avatars';
import { NoticeTime } from '../shared/PublicTime';
import { createCommentsClient, CommentPostError, type ShownComment } from './comments-client';
import './comments.css';
import './report-menu.css';

/*
 * コメント欄（DECISIONS 2026-11-29）。型は YouTube・Zenn：上に入力欄、下に時刻順のスレッド、
 * 返信は1段、まれな操作（消す・隠す・通報）は「…」の中。本文はテキストのまま出し、URL だけを
 * そのままの文字でリンクにする（rel="nofollow ugc"、新しいタブ。リンクの文字を書き換えられない）。
 */

const REASON_LABEL: Record<CommentReportReason, string> = {
  spam: '宣伝・スパム',
  harassment: '攻撃・嫌がらせ',
  privacy: '個人情報',
  other: 'その他',
};
const URL_PATTERN = /https?:\/\/[^\s<>"'`（）「」、。]+/g;

/** テキストの中の http(s) の URL だけを、書かれた文字のままリンクにする。 */
export function linkParts(body: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let last = 0;
  for (const match of body.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[).,!?:;]+$/, '');
    let href: string | undefined;
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' || url.protocol === 'http:') href = url.href;
    } catch {
      href = undefined;
    }
    if (!href) continue;
    if (match.index > last) parts.push({ text: body.slice(last, match.index) });
    parts.push({ text: raw, href });
    last = match.index + raw.length;
  }
  if (last < body.length) parts.push({ text: body.slice(last) });
  return parts;
}

function Body({ text }: { text: string }) {
  return (
    <p className="comment-body">
      {linkParts(text).map((part, i) =>
        part.href ? (
          <a key={i} href={part.href} target="_blank" rel="nofollow ugc noopener noreferrer">
            {part.text}
          </a>
        ) : (
          part.text
        ),
      )}
    </p>
  );
}

type Loaded = {
  comments: PublicComment[];
  mine: Set<string>;
  reported: Set<string>;
  owner: boolean;
  hidden: ShownComment[];
};

function Composer({
  placeholder,
  label,
  autoFocus,
  onSend,
  onCancel,
}: {
  placeholder: string;
  label: string;
  autoFocus?: boolean;
  onSend: (body: string) => Promise<string | null>;
  onCancel?: () => void;
}) {
  const [text, setText] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const length = Array.from(text.trim()).length;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !length || length > COMMENT_MAX_CHARS) return;
    setBusy(true);
    setError(null);
    const failure = await onSend(text);
    setBusy(false);
    if (failure) setError(failure);
    else {
      setText('');
      onCancel?.();
    }
  }
  return (
    <form className="comment-composer" onSubmit={submit}>
      <textarea
        aria-label={label}
        placeholder={placeholder}
        value={text}
        rows={Math.min(6, Math.max(1, text.split('\n').length))}
        maxLength={COMMENT_MAX_CHARS * 2}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit(e);
          if (e.key === 'Escape' && onCancel && !text) onCancel();
        }}
      />
      <div className="comment-composer-row">
        {length > COMMENT_MAX_CHARS - 100 && (
          <span className={'comment-count' + (length > COMMENT_MAX_CHARS ? ' is-over' : '')}>
            {COMMENT_MAX_CHARS - length}
          </span>
        )}
        {onCancel && (
          <button
            type="button"
            className="comment-icon-button"
            aria-label="やめる"
            onClick={onCancel}
          >
            <Icon name="close" size={18} />
          </button>
        )}
        <button
          type="submit"
          className="comment-send"
          aria-label="送信"
          disabled={busy || !length || length > COMMENT_MAX_CHARS}
        >
          <Icon name="send" size={18} />
        </button>
      </div>
      {error && (
        <p className="comment-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** 決まった理由で1回だけの通報。Q&A の質問・回答も同じ形で使う（title だけ変える）。 */
export function ReportDialog({
  open,
  onOpenChange,
  onSend,
  title = 'コメントの通報',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSend: (reason: CommentReportReason) => Promise<boolean>;
  title?: string;
}) {
  const [reason, setReason] = useState<CommentReportReason | null>(null),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="report-dialog-backdrop" />
        <Dialog.Popup className="report-dialog comment-report-dialog">
          <div className="report-dialog-head">
            <Dialog.Title className="report-dialog-title">{title}</Dialog.Title>
            <Dialog.Close className="report-dialog-close" aria-label="閉じる">
              <Icon name="close" size={20} />
            </Dialog.Close>
          </div>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!reason || busy) return;
              setBusy(true);
              setFailed(false);
              const ok = await onSend(reason);
              setBusy(false);
              if (ok) onOpenChange(false);
              else setFailed(true);
            }}
          >
            <fieldset className="comment-reasons">
              <legend className="sr-only">理由</legend>
              {COMMENT_REPORT_REASONS.map((r) => (
                <label key={r}>
                  <input
                    type="radio"
                    name="comment-report-reason"
                    value={r}
                    checked={reason === r}
                    onChange={() => setReason(r)}
                  />
                  {REASON_LABEL[r]}
                </label>
              ))}
            </fieldset>
            {failed && (
              <p className="comment-error" role="alert">
                送れませんでした。
              </p>
            )}
            <button type="submit" className="comment-report-send" disabled={!reason || busy}>
              <Icon name="flag" size={16} />
              通報する
            </button>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function CommentItem({
  comment,
  state,
  canReply,
  onReply,
  onDelete,
  onHide,
  onReport,
}: {
  comment: PublicComment;
  state: Loaded | null;
  canReply: boolean;
  onReply: () => void;
  onDelete: () => void;
  onHide: () => void;
  onReport: (reason: CommentReportReason) => Promise<boolean>;
}) {
  const [reporting, setReporting] = useState(false);
  if (comment.deleted)
    return (
      <div className="comment is-deleted">
        <span className="comment-avatar" aria-hidden="true" />
        <p className="comment-deleted">
          <Icon name="trash" size={14} />
          削除されました
        </p>
      </div>
    );
  const mine = !!state?.mine.has(comment.id),
    reported = !!state?.reported.has(comment.id),
    owner = !!state?.owner;
  const actions = state && (mine || owner || !reported);
  return (
    <div className={'comment' + (comment.parentId ? ' is-reply' : '')} id={'comment-' + comment.id}>
      <Link
        to={`/students/${comment.author.id}`}
        className="comment-avatar-link"
        tabIndex={-1}
        aria-hidden="true"
      >
        <AuthorAvatar
          id={comment.author.id}
          initials={comment.author.initials}
          className="comment-avatar"
          size={comment.parentId ? 28 : 36}
        />
      </Link>
      <div className="comment-main">
        <p className="comment-meta">
          <Link to={`/students/${comment.author.id}`} className="comment-author">
            {comment.author.name}
          </Link>
          <NoticeTime at={comment.createdAt} />
        </p>
        <Body text={comment.body} />
        <div className="comment-actions">
          {canReply && (
            <button
              type="button"
              className="comment-icon-button"
              aria-label="返信"
              onClick={onReply}
            >
              <Icon name="reply" size={16} />
            </button>
          )}
          {reported && (
            <span className="comment-reported" title="通報済み">
              <Icon name="flag" size={14} />
              <span className="sr-only">通報済み</span>
            </span>
          )}
          {actions && (
            <Menu.Root>
              <Menu.Trigger className="comment-icon-button" aria-label="このコメントのその他の操作">
                <Icon name="more" size={16} />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="menu-positioner">
                  <Menu.Popup className="menu-popup report-menu-popup">
                    {mine && (
                      <Menu.Item className="menu-item report-menu-item" onClick={onDelete}>
                        <Icon name="trash" size={18} />
                        削除する
                      </Menu.Item>
                    )}
                    {owner && !mine && (
                      <Menu.Item className="menu-item report-menu-item" onClick={onHide}>
                        <Icon name="eyeOff" size={18} />
                        非表示にする
                      </Menu.Item>
                    )}
                    {!mine && !reported && (
                      <Menu.Item
                        className="menu-item report-menu-item"
                        onClick={() => setReporting(true)}
                      >
                        <Icon name="flag" size={18} />
                        通報する
                      </Menu.Item>
                    )}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          )}
        </div>
      </div>
      {reporting && <ReportDialog open={reporting} onOpenChange={setReporting} onSend={onReport} />}
    </div>
  );
}

/**
 * 記事ページの末尾のコメント欄。kind は対象の種類（記事・Q&A の質問・回答）。
 * compact は Q&A の回答の下に置く小さい形：見出しは小さく、入力欄は「コメントする」を押してから出す。
 * 1ページに複数並ぶとき（Q&A）は、label で欄ごとに違う名前を付け、level で見出しの順を保つ。
 */
export default function Comments({
  kind,
  targetId,
  compact = false,
  label,
  level = compact ? 3 : 2,
}: {
  kind: CommentTargetKind;
  targetId: string;
  compact?: boolean;
  label?: string;
  level?: 2 | 3;
}) {
  const { viewer } = useViewer();
  const { pathname } = useLocation();
  const client = useMemo(() => createCommentsClient(), []);
  const signedIn = viewer.status === 'signed-in';
  const csrf = signedIn ? viewer.csrfToken : null;
  const hasProfile = signedIn && viewer.profile !== null;
  const [state, setState] = useState<Loaded | null>(null),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0),
    [replyTo, setReplyTo] = useState<string | null>(null),
    [showHidden, setShowHidden] = useState(false),
    [notice, setNotice] = useState<string | null>(null),
    [composing, setComposing] = useState(!compact);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (viewer.status === 'loading') return;
    const controller = new AbortController();
    setFailed(false);
    const read = csrf
      ? client.readViewer(kind, targetId, controller.signal).then((v) => ({
          comments: v.comments,
          mine: new Set(v.mine),
          reported: new Set(v.reported),
          owner: v.owner,
          hidden: v.hidden,
        }))
      : client.readPublic(kind, targetId, controller.signal).then((comments) => ({
          comments,
          mine: new Set<string>(),
          reported: new Set<string>(),
          owner: false,
          hidden: [],
        }));
    read.then(
      (value) => !controller.signal.aborted && setState(value),
      () => !controller.signal.aborted && setFailed(true),
    );
    return () => controller.abort();
  }, [client, kind, targetId, csrf, viewer.status, attempt]);

  // A bell notice links to #comment-<id>: scroll there once the list has the comment.
  const { hash } = useLocation();
  useEffect(() => {
    if (!state || !/^#comment-[0-9a-f-]{36}$/.test(hash)) return;
    const el = document.getElementById(hash.slice(1));
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('is-target');
  }, [state, hash]);
  const refresh = () => setAttempt((n) => n + 1);
  async function send(body: string, parentId?: string): Promise<string | null> {
    if (!csrf) return 'ログインしてください。';
    try {
      await client.post(csrf, kind, targetId, body, parentId);
      refresh();
      return null;
    } catch (error) {
      const reason = error instanceof CommentPostError ? error.reason : 'unavailable';
      return reason === 'limited'
        ? '少し時間をおいてから送ってください。'
        : reason === 'signed-out'
          ? 'ログインし直してください。'
          : '送れませんでした。';
    }
  }
  async function act(run: () => Promise<unknown>, done: string) {
    try {
      await run();
      if (live.current) setNotice(done);
      refresh();
    } catch {
      if (live.current) setNotice('できませんでした。');
    }
  }

  const list = state?.comments ?? [];
  const count = list.filter((c) => !c.deleted).length;
  const headingId = 'comments-heading-' + targetId;
  const Heading = level === 3 ? 'h3' : 'h2';
  return (
    <section
      className={'comments' + (compact ? ' comments--compact' : '')}
      {...(label ? { 'aria-label': label } : { 'aria-labelledby': headingId })}
    >
      <Heading id={headingId} className="comments-heading">
        <Icon name="comment" size={compact ? 16 : 20} />
        <span>コメント</span>
        {state && <span className="comments-count">{count}</span>}
      </Heading>
      {compact && !composing ? (
        signedIn && hasProfile ? (
          <button type="button" className="comment-open" onClick={() => setComposing(true)}>
            <Icon name="plus" size={16} />
            コメントする
          </button>
        ) : null
      ) : !signedIn ? (
        viewer.status === 'loading' ? null : (
          <Link to="/login" state={{ returnTo: pathname }} className="comment-login">
            <Icon name="comment" size={16} />
            ログインしてコメント
          </Link>
        )
      ) : !hasProfile ? (
        <Link to="/account" state={{ returnTo: pathname }} className="comment-login">
          <Icon name="user" size={16} />
          プロフィールを作ってコメント
        </Link>
      ) : (
        <Composer
          placeholder="コメントする"
          label="コメント"
          autoFocus={compact}
          onSend={(body) => send(body)}
          onCancel={compact ? () => setComposing(false) : undefined}
        />
      )}
      {notice && (
        <p className="comment-notice" role="status">
          {notice}
        </p>
      )}
      {failed && !state ? (
        <p className="comment-error" role="alert">
          読み込めませんでした。
          <button type="button" className="comment-retry" onClick={refresh}>
            もう一度
          </button>
        </p>
      ) : (
        <ol className="comment-list">
          {list.map((comment) => {
            const top = comment.deleted || comment.parentId === null;
            const lastInThread = top
              ? !list.some((c) => !c.deleted && c.parentId === comment.id)
              : (() => {
                  const siblings = list.filter(
                    (c) => !c.deleted && c.parentId === comment.parentId,
                  );
                  return siblings[siblings.length - 1]?.id === comment.id;
                })();
            const threadId = top ? comment.id : (comment as ShownComment).parentId!;
            return (
              <li key={comment.id} className={top ? 'comment-thread' : 'comment-reply'}>
                <CommentItem
                  comment={comment}
                  state={state}
                  canReply={hasProfile && !comment.deleted}
                  onReply={() => setReplyTo(threadId)}
                  onDelete={() =>
                    csrf && act(() => client.remove(csrf, comment.id), 'コメントを削除しました。')
                  }
                  onHide={() =>
                    csrf &&
                    act(
                      () => client.setHidden(csrf, comment.id, true),
                      'コメントを非表示にしました。',
                    )
                  }
                  onReport={async (reason) => {
                    if (!csrf) return false;
                    try {
                      await client.report(csrf, comment.id, reason);
                      setNotice('通報を受け付けました。');
                      refresh();
                      return true;
                    } catch {
                      return false;
                    }
                  }}
                />
                {replyTo === threadId && lastInThread && (
                  <div className="comment-reply-composer">
                    <Composer
                      placeholder="返信する"
                      label="返信"
                      autoFocus
                      onSend={(body) => send(body, threadId)}
                      onCancel={() => setReplyTo(null)}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {state?.owner && state.hidden.length > 0 && (
        <div className="comment-hidden">
          <button
            type="button"
            className="comment-hidden-toggle"
            aria-expanded={showHidden}
            onClick={() => setShowHidden((v) => !v)}
          >
            <Icon name="eyeOff" size={16} />
            非表示 {state.hidden.length}
          </button>
          {showHidden && (
            <ol className="comment-list">
              {state.hidden.map((comment) => (
                <li key={comment.id} className="comment-thread is-hidden">
                  <div className="comment">
                    <AuthorAvatar
                      id={comment.author.id}
                      initials={comment.author.initials}
                      className="comment-avatar"
                      size={28}
                    />
                    <div className="comment-main">
                      <p className="comment-meta">
                        <span className="comment-author">{comment.author.name}</span>
                        <NoticeTime at={comment.createdAt} />
                      </p>
                      <Body text={comment.body} />
                      <div className="comment-actions">
                        <button
                          type="button"
                          className="comment-icon-button"
                          aria-label="表示に戻す"
                          title="表示に戻す"
                          onClick={() =>
                            csrf &&
                            act(
                              () => client.setHidden(csrf, comment.id, false),
                              'コメントを表示に戻しました。',
                            )
                          }
                        >
                          <Icon name="eye" size={16} />
                        </button>
                      </div>
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
