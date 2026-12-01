import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { createPublicStudentClient } from '../community/student-client';
import { pieceCheer } from '../community/milestones';
import ArticleShare from '../community/ArticleShare';
import Icon from './Icon';
import './publish-cheer.css';

/**
 * The card right after publishing (DECISIONS 2026-12-01, 型: Zenn・note の公開直後の画面): a
 * plain 「公開しました」 and how many pieces are public now, then the way to open and share it. The count is read from the public profile each time and never stored; a
 * failed read just leaves the count out. Nothing here compares the student with anyone else.
 */
export default function PublishCheer({
  kind,
  id,
  title,
  profileId,
  first,
}: {
  kind: 'articles' | 'projects';
  id: string;
  title: string;
  profileId: string | null;
  /** False for an update of something already public: no count, just 「更新しました」. */
  first: boolean;
}) {
  const client = useMemo(() => createPublicStudentClient(), []);
  const [pieces, setPieces] = useState<number | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: false });
  }, []);
  useEffect(() => {
    if (!first || !profileId) return;
    const controller = new AbortController();
    client.read(profileId, controller.signal).then(
      (student) => setPieces(student.entries.length + student.projects.length),
      () => {},
    );
    return () => controller.abort();
  }, [client, first, profileId]);
  const cheer = pieces && pieces > 0 ? pieceCheer(pieces) : null;
  const noun = kind === 'articles' ? '記事' : '作品';
  return (
    <section className="publish-cheer" aria-labelledby="publish-cheer-title">
      <h3 id="publish-cheer-title" ref={heading} tabIndex={-1} className="publish-cheer-title">
        <span className="publish-cheer-icon" aria-hidden="true">
          <Icon name="sprout" size={20} />
        </span>
        {first ? `${noun}を公開しました` : `${noun}を更新しました`}
      </h3>
      {/* No countdown to the next milestone here: right after publishing it reads as a quota.
          One's own page keeps it beside the grass (#223). */}
      {cheer && (
        <p className="publish-cheer-count">
          {pieces === 1
            ? '初投稿おめでとうございます！'
            : cheer.reached
              ? `公開中の記事・作品が${pieces}本になりました！`
              : `${pieces}本目の公開です。`}
        </p>
      )}
      <div className="publish-cheer-actions">
        <Link className="primary" to={`/${kind}/${encodeURIComponent(id)}`}>
          {noun}を見る
        </Link>
        <span className="publish-cheer-share">
          <span aria-hidden="true">シェアする</span>
          <ArticleShare id={id} title={title} kind={kind} />
        </span>
      </div>
    </section>
  );
}
