import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '@base-ui/react/button';
import { createQaClient } from './qa-client';
import QuestionCard from './QuestionCard';
import { usePublicRead, ReadFailure } from '../community/public-read';
import { useViewer } from '../shell/viewer';
import Icon from '../shared/Icon';
import EmptySprout from '../shared/EmptySprout';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import './qa.css';

const FILTERS = [
  ['new', '新着'],
  ['unanswered', '未回答'],
  ['solved', '解決済み'],
] as const;
type Filter = (typeof FILTERS)[number][0];

/** Q&A の一覧（/questions）。新着・未回答・解決済みとタグで絞る。 */
export default function Questions() {
  const client = useMemo(() => createQaClient(), []);
  const { viewer } = useViewer();
  const [params, setParams] = useSearchParams();
  const raw = params.get('filter');
  const filter: Filter = raw === 'unanswered' || raw === 'solved' ? raw : 'new';
  const tag = (params.get('tag') ?? '').slice(0, 24);
  const read = useMemo(
    () => (signal: AbortSignal) => client.list(filter, tag, signal),
    [client, filter, tag],
  );
  const list = usePublicRead(`questions:${filter}:${tag}`, read);
  const set = (key: string, value: string) => {
    const next = new URLSearchParams(window.location.search);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  };
  return (
    <section className="shell qa-list">
      <div className="qa-list-heading">
        <h1>
          <Icon name="question" size={24} /> Q&amp;A
        </h1>
        <div className="qa-list-actions">
          {viewer.status === 'signed-in' && (
            <Link to="/questions/mine" className="qa-icon-link" aria-label="自分の Q&A">
              <Icon name="user" size={20} />
            </Link>
          )}
          <Link to="/questions/new" className="qa-ask">
            <Icon name="plus" size={18} />
            質問する
          </Link>
        </div>
      </div>
      <div className="qa-filters" role="group" aria-label="絞り込み">
        {FILTERS.map(([value, label]) => (
          <Button
            key={value}
            aria-pressed={filter === value}
            onClick={() => set('filter', value === 'new' ? '' : value)}
          >
            {label}
          </Button>
        ))}
      </div>
      {tag && (
        <div className="qa-tag-filter" role="group" aria-label="タグ">
          <Button
            className="qa-tag-chip"
            aria-label={`タグ「# ${tag}」を解除`}
            onClick={() => set('tag', '')}
          >
            # {tag}
            <Icon name="close" size={16} />
          </Button>
        </div>
      )}
      {list.failed ? (
        <ReadFailure subject="質問" retry={list.retry} />
      ) : !list.value ? (
        <LoadingSkeleton shape="cards" label="質問を読み込んでいます" />
      ) : list.value.length === 0 ? (
        <div className="empty">
          <EmptySprout />
          <h2>
            {filter === 'new' && !tag ? 'まだ質問はありません' : '当てはまる質問はありません'}
          </h2>
        </div>
      ) : (
        <div className="qa-cards">
          {list.value.map((q) => (
            <QuestionCard key={q.id} question={q} />
          ))}
        </div>
      )}
    </section>
  );
}
