import { Link } from 'react-router-dom';
import type { PublicQuestionCard } from '../qa-types';
import Icon from '../shared/Icon';
import { AuthorAvatar } from '../shared/public-avatars';
import { NoticeTime } from '../shared/PublicTime';
import { AI_DISCLOSURE_LABELS } from '../shared/ai-disclosure';

/**
 * Q&A の一覧・検索のカード（DECISIONS 2026-11-30）。Stack Overflow・Apache Answer の型：左に回答数
 * （解決済みは塗りつぶし）、右に題・タグ・書いた人。本文は詳細で読む。
 */
export default function QuestionCard({
  question,
  tagLink = (tag) => `/questions?tag=${encodeURIComponent(tag)}`,
}: {
  question: PublicQuestionCard;
  tagLink?: (tag: string) => string;
}) {
  const q = question;
  return (
    <article className="qa-card">
      <span
        className={'qa-card-count' + (q.solved ? ' is-solved' : '')}
        aria-label={`回答 ${q.answerCount}件${q.solved ? '・解決済み' : ''}`}
        title={q.solved ? '解決済み' : undefined}
      >
        <Icon name={q.solved ? 'check' : 'comment'} size={16} />
        <b aria-hidden="true">{q.answerCount}</b>
      </span>
      <div className="qa-card-main">
        <h3 className="qa-card-title">
          <Link to={`/questions/${q.id}`}>{q.title}</Link>
          {q.ai && (
            <span className="qa-card-ai" title={AI_DISCLOSURE_LABELS[q.ai]}>
              <Icon name="sparkle" size={14} />
              <span className="sr-only">{AI_DISCLOSURE_LABELS[q.ai]}</span>
            </span>
          )}
        </h3>
        {q.tags.length > 0 && (
          <ul className="qa-tags" aria-label="タグ">
            {q.tags.map((tag) => (
              <li key={tag}>
                <Link to={tagLink(tag)}># {tag}</Link>
              </li>
            ))}
          </ul>
        )}
        <p className="qa-card-meta">
          <AuthorAvatar
            id={q.author.id}
            initials={q.author.initials}
            className="qa-avatar"
            size={20}
          />
          <Link to={`/students/${q.author.id}`}>{q.author.name}</Link>
          <NoticeTime at={q.publishedAt} />
        </p>
      </div>
    </article>
  );
}
