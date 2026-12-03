import { CardColumnsPicker, useCardColumns } from '../shared/CardColumnsPicker';
import AiDisclosureMark from '../shared/AiDisclosureMark';
import { RecordReadingHistory } from '../history/RecordReadingHistory';
import { useMemo } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { createPublicProjectClient } from '../editor/public-project-client';
import { createPublicWorksClient } from '../editor/public-works-client';
import PublicProjectCard from '../editor/PublicProjectCard';
import PublicArticleCard from '../editor/PublicArticleCard';
import { ProjectText } from '../editor/ProjectRegistration';
import OrdinaryProjectReport from './OrdinaryProjectReport';
import AuthorCard from './AuthorCard';
import { usePublicRead, ReadFailure, ReadMissing } from './public-read';
import { useUnsavedNavigation } from '../account/useUnsavedNavigation';
import './discovery.css';
import { AuthorAvatar } from '../shared/public-avatars';
import EmptySprout from '../shared/EmptySprout';
import ProjectStageMark from '../shared/ProjectStageMark';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import Icon from '../shared/Icon';
import { useViewer } from '../shell/viewer';
import { PublicTime } from '../shared/PublicTime';
import ArticleShare from './ArticleShare';
import BookmarkButton from '../bookmarks/BookmarkButton';

function Works() {
  const client = useMemo(() => createPublicWorksClient(fetch, 'ordinary'), []);
  const read = useMemo(() => (signal: AbortSignal) => client.read(signal), [client]);
  const { value, failed, retry } = usePublicRead('works', read);
  const cardColumns = useCardColumns('works');
  return (
    <section className="shell profile-page card-view">
      <div className="section-top">
        <h1>学生の作品</h1>
        <Link className="primary" to="/works/new">
          作品を登録する
        </Link>
      </div>
      {value && value.cards.length > 0 && (
        <div className="card-view-bar">
          <CardColumnsPicker columns={cardColumns.columns} choose={cardColumns.choose} />
        </div>
      )}
      {failed ? (
        <ReadFailure subject="作品一覧" retry={retry} />
      ) : !value ? (
        <LoadingSkeleton
          shape="cards"
          label="作品を読み込んでいます…"
          columns={cardColumns.gridProps}
        />
      ) : !value.cards.length ? (
        <div className="empty">
          <EmptySprout />
          <h2>まだ作品がありません</h2>
          <p>つくったものを紹介してみませんか。完成していなくても大丈夫です。</p>
          <Link className="primary" to="/works/new">
            作品を登録する
          </Link>
        </div>
      ) : (
        <>
          <div className="card-columns" {...cardColumns.gridProps}>
            {value.cards.map(({ project, author }) => (
              <PublicProjectCard
                key={project.id}
                project={project}
                author={author}
                surface="ordinary"
                showKind={false}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function Project({ id }: { id: string }) {
  const { viewer } = useViewer();
  const client = useMemo(() => createPublicProjectClient(fetch, 'ordinary'), []);
  const read = useMemo(() => (signal: AbortSignal) => client.read(id, signal), [client, id]);
  const { value, failed, missing, retry } = usePublicRead(id, read);
  const reportRisk = useUnsavedNavigation(
    '未送信の通報、または結果を確認中の操作があります。画面を離れると手元の入力は失われます。移動しますか？',
  );
  if (missing)
    return <ReadMissing subject="作品" back={{ to: '/works', label: '作品一覧へ戻る' }} />;
  if (failed) return <ReadFailure subject="作品" retry={retry} />;
  if (!value)
    return <LoadingSkeleton shape="detail" label="作品を読み込んでいます…" className="shell" />;
  const { project, author } = value;
  // Display-only, as on the author page: the editor opens the draft only from the owner's own
  // server list, and every write is refused by the server unless the session owns it (#289).
  const own = viewer.status === 'signed-in' && viewer.profile?.id === author.id;
  const articles = value.articles ?? [],
    journal = value.journal ?? [];
  return (
    <div className="shell detail-layout">
      <RecordReadingHistory kind="project" contentId={project.id} />
      <article>
        <Link className="back" to="/works">
          ← 作品一覧へ
        </Link>
        <div className="detail-header">
          <div className="detail-title-row">
            <h1>
              {project.title} <ProjectStageMark stage={project.stage} />
            </h1>
            {own && (
              <Link
                className="detail-edit"
                to="/works/new"
                state={{ editProject: project.id }}
                aria-label="作品を編集"
                title="作品を編集"
              >
                <Icon name="pencil" size={18} />
              </Link>
            )}
          </div>
          <AiDisclosureMark level={value.ai} />
          <div className="detail-author">
            <Link className="author" to={`/students/${author.id}/works`}>
              <AuthorAvatar
                id={author.id}
                initials={author.initials}
                className="avatar"
                size={44}
              />
              <span>
                {author.name}
                <small>{[author.department, author.year].filter(Boolean).join(' · ')}</small>
              </span>
            </Link>
            <div className="detail-author-end">
              <span>
                <PublicTime day={project.publishedOn} at={project.publishedAt} /> 公開
              </span>
              {!own && (
                <OrdinaryProjectReport
                  key={project.id}
                  projectId={project.id}
                  onNavigationRiskChange={reportRisk}
                />
              )}
              <BookmarkButton
                key={`bookmark-${project.id}`}
                kind="project"
                contentId={project.id}
              />
            </div>
          </div>
        </div>
        <ProjectText value={project} showTitle={false} surface="ordinary" />
        <div className="project-share">
          <ArticleShare kind="projects" id={project.id} title={project.title} />
        </div>
        {articles.length > 0 && (
          // #307: the same card as the lists. These links carry only id and title, so no time.
          <section className="related-reading project-articles" aria-label="この作品の記事">
            <h2>この作品の記事</h2>
            <div className="project-article-cards">
              {articles.map((article) => (
                <PublicArticleCard
                  key={article.id}
                  entry={article}
                  author={author}
                  surface="ordinary"
                />
              ))}
            </div>
          </section>
        )}
        {journal.length > 0 && (
          // #273: articles the author added after publishing, oldest first, to follow how it was made.
          <section
            className="related-reading project-articles project-journal"
            aria-label="制作日誌"
          >
            <h2>制作日誌</h2>
            <ol className="project-article-cards">
              {journal.map((entry) => (
                <li key={entry.id}>
                  <PublicArticleCard
                    entry={{
                      id: entry.id,
                      title: entry.title,
                      updatedAt: entry.publishedOn,
                      publishedAt: entry.publishedAt,
                      image: entry.image,
                    }}
                    author={author}
                    surface="ordinary"
                  />
                </li>
              ))}
            </ol>
          </section>
        )}
      </article>
      <aside>
        <AuthorCard
          author={author}
          heading="つくった学生"
          current={{ kind: 'project', id: project.id }}
          profilePath={`/students/${author.id}/works`}
        />
      </aside>
    </div>
  );
}

export default function Projects() {
  const { pathname } = useLocation();
  const [kind, id] = pathname.split('/').slice(1);
  return kind === 'projects' && id ? <Project key={id} id={id} /> : <Works />;
}
