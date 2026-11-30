import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { createQaClient } from './qa-client';
import { useViewer } from '../shell/viewer';
import Icon from '../shared/Icon';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import { NoticeTime } from '../shared/PublicTime';
import type { OwnQa } from '../qa-types';
import './qa.css';

/**
 * 自分の Q&A（/questions/mine）：書きかけと公開中の質問・回答。MCP で作った下書きもここから開いて公開する。
 */
export default function MyQa() {
  const client = useMemo(() => createQaClient(), []);
  const { viewer } = useViewer();
  const { pathname } = useLocation();
  const signedIn = viewer.status === 'signed-in';
  const [value, setValue] = useState<OwnQa | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    setFailed(false);
    client
      .own(controller.signal)
      .then(setValue, () => !controller.signal.aborted && setFailed(true));
    return () => controller.abort();
  }, [client, signedIn, attempt]);
  if (viewer.status === 'loading') return <LoadingSkeleton shape="cards" label="" />;
  if (!signedIn)
    return (
      <section className="shell qa-mine">
        <h1>自分の Q&amp;A</h1>
        <Link to="/login" state={{ returnTo: pathname }} className="comment-login">
          <Icon name="user" size={16} />
          ログイン
        </Link>
      </section>
    );
  const badge = (status: 'draft' | 'published', byAgent: boolean) =>
    status === 'draft' ? (
      <span className="qa-badge">
        {byAgent && <Icon name="sparkle" size={14} />}
        {byAgent ? 'AI エージェントの下書き' : '下書き'}
      </span>
    ) : null;
  return (
    <section className="shell qa-mine">
      <h1>自分の Q&amp;A</h1>
      {failed ? (
        <p role="alert">
          読み込めませんでした。
          <button type="button" className="comment-retry" onClick={() => setAttempt((n) => n + 1)}>
            もう一度
          </button>
        </p>
      ) : !value ? (
        <LoadingSkeleton shape="cards" label="読み込んでいます" />
      ) : (
        <>
          <h2>質問</h2>
          {value.questions.length === 0 ? (
            <p className="qa-muted">
              <Link to="/questions/new">質問する</Link>
            </p>
          ) : (
            <ul className="qa-own-list">
              {value.questions.map((q) => (
                <li key={q.id}>
                  <Link
                    to={q.status === 'draft' ? `/questions/${q.id}/edit` : `/questions/${q.id}`}
                  >
                    {q.title}
                  </Link>
                  {badge(q.status, q.byAgent)}
                  <NoticeTime at={q.updatedAt} />
                </li>
              ))}
            </ul>
          )}
          <h2>回答</h2>
          {value.answers.length === 0 ? (
            <p className="qa-muted">
              <Link to="/questions?filter=unanswered">未回答の質問を見る</Link>
            </p>
          ) : (
            <ul className="qa-own-list">
              {value.answers.map((a) => (
                <li key={a.id}>
                  <Link
                    to={`/questions/${a.questionId}${a.status === 'draft' ? '#answer-form' : `#answer-${a.id}`}`}
                  >
                    {a.questionTitle || '（消された質問）'}
                  </Link>
                  {badge(a.status, a.byAgent)}
                  <NoticeTime at={a.updatedAt} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
