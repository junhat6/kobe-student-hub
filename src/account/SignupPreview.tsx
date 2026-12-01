import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { createOrdinaryDiscoveryClient } from '../community/discovery-client';
import { usePublicRead } from '../community/public-read';
import { weeklyTopic } from '../shared/writing-prompts';
import Icon from '../shared/Icon';
import './signup-preview.css';

/**
 * What a newcomer sees under the registration form (DECISIONS 2026-12-01): the invite link lands
 * here, and three days of invites showed nobody went further. So before asking for the school
 * Google account, the page shows this week's topic and the newest public articles, each one a
 * click away without signing in. Only public cards are read; a failed read shows nothing.
 */
export default function SignupPreview() {
  const client = useMemo(() => createOrdinaryDiscoveryClient(fetch), []);
  const read = useMemo(() => (signal: AbortSignal) => client.home(signal), [client]);
  const { value } = usePublicRead('feed', read);
  const topic = weeklyTopic(Date.now());
  const recent = value?.recent.slice(0, 3) ?? [];
  return (
    <section className="signup-preview" aria-labelledby="signup-preview-title">
      <h2 id="signup-preview-title" className="sr-only">
        登録する前に見る
      </h2>
      <div className="signup-preview-topic">
        <p className="signup-preview-kicker">
          <Icon name="sprout" size={16} />
          今週のお題
        </p>
        <p className="signup-preview-topic-title">{topic.title}</p>
        <Link to={`/search?type=article&tag=${encodeURIComponent(topic.tag)}`}>
          # {topic.tag} の記事 →
        </Link>
      </div>
      {recent.length > 0 && (
        <div className="signup-preview-recent">
          <h3>最近の記事</h3>
          <ul>
            {recent.map(({ entry, author }) => (
              <li key={entry.id}>
                <Link to={`/articles/${encodeURIComponent(entry.id)}`}>{entry.title}</Link>
                <span>{author.name}</span>
              </li>
            ))}
          </ul>
          <Link className="signup-preview-more" to="/">
            ログインせずに読む →
          </Link>
        </div>
      )}
    </section>
  );
}
