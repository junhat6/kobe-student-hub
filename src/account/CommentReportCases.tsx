import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { createCommentsClient } from '../community/comments-client';
import { createModerationClient } from '../editor/moderation-client';
import { commentTargetPath, type CommentModerationCase } from '../comment-types';
import { NoticeTime } from '../shared/PublicTime';

const STATUS: Record<CommentModerationCase['status'], string> = {
  visible: '表示中',
  deleted: '本人が削除',
  hidden_by_owner: '書き手が非表示',
  hidden_by_reports: '通報で自動非表示',
  hidden_by_operator: '運営が非表示',
};
const REASON: Record<string, string> = {
  spam: '宣伝・スパム',
  harassment: '攻撃・嫌がらせ',
  privacy: '個人情報',
  other: 'その他',
};

/** 運営：通報のあるコメント（DECISIONS 2026-11-29）。隠す・戻すだけ。判断の記録は ~/ksh-private/moderation/ に残す。 */
export default function CommentReportCases({ fetcher }: { fetcher: typeof fetch }) {
  const client = useMemo(() => createCommentsClient(fetcher), [fetcher]);
  const session = useMemo(() => createModerationClient(fetcher), [fetcher]);
  const [cases, setCases] = useState<CommentModerationCase[] | null>(null),
    [failed, setFailed] = useState(false),
    [busy, setBusy] = useState<string | null>(null),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    client.moderationQueue().then(
      (value) => live && setCases(value),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [client, attempt]);
  async function decide(id: string, action: 'hide' | 'restore') {
    setBusy(id);
    try {
      await client.decide(await session.session(), id, action);
    } catch {
      setFailed(true);
    }
    setBusy(null);
    setAttempt((n) => n + 1);
  }
  if (failed && !cases) return <p role="alert">コメントの通報を読み込めませんでした。</p>;
  if (!cases) return <p>読み込み中…</p>;
  if (!cases.length) return <p>通報のあるコメントはありません。</p>;
  return (
    <ol className="comment-cases">
      {cases.map((c) => (
        <li key={c.id}>
          <p>
            <b>{STATUS[c.status]}</b>・通報 {c.reportCount}（
            {Object.entries(c.reasons)
              .map(([k, n]) => `${REASON[k] ?? k} ${n}`)
              .join('・')}
            ）・
            <NoticeTime at={c.latestReportAt} />
          </p>
          <p>
            <Link to={`${commentTargetPath(c.targetKind, c.linkId)}#comment-${c.id}`}>
              {c.title || '（題なし）'}
            </Link>
          </p>
          <blockquote style={{ whiteSpace: 'pre-wrap' }}>{c.body}</blockquote>
          {c.status === 'visible' || c.status === 'hidden_by_reports' ? (
            <button type="button" disabled={busy === c.id} onClick={() => decide(c.id, 'hide')}>
              非表示にする
            </button>
          ) : null}
          {c.status === 'hidden_by_reports' || c.status === 'hidden_by_operator' ? (
            <button type="button" disabled={busy === c.id} onClick={() => decide(c.id, 'restore')}>
              表示に戻す
            </button>
          ) : null}
        </li>
      ))}
    </ol>
  );
}
