import { CardColumnsPicker, useCardColumns } from '../shared/CardColumnsPicker';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { Link, useSearchParams } from 'react-router-dom';
import { createPublicDiscoveryClient } from '../editor/public-discovery-client';
import { createPublicWorksClient } from '../editor/public-works-client';
import { createPublicSearchClient } from '../editor/public-search-client';
import type { PublicSearchResult } from '../types';
import PublicArticleCard from '../editor/PublicArticleCard';
import PublicProjectCard from '../editor/PublicProjectCard';
import QuestionCard from '../qa/QuestionCard';
import '../qa/qa.css';
import Icon from '../shared/Icon';
import { usePublicRead } from './public-read';
import './search.css';
import EmptySprout from '../shared/EmptySprout';
import LoadingSkeleton from '../shared/LoadingSkeleton';

const SEMANTIC_RETRY_MS = 900;
const normalized = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja');
const matches = (query: string, texts: string[]) =>
  !query || texts.some((text) => normalized(text).includes(query));

/** Say a failed read once, where its results would have been, with one way to try again. */
function FailedResults({ subject, retry }: { subject: string; retry: () => void }) {
  return (
    <section className="search-read-failure" role="alert">
      <p>{subject}を読み込めませんでした。</p>
      <Button onClick={retry}>もう一度読み込む</Button>
    </section>
  );
}

export default function Search() {
  const cardColumns = useCardColumns('search');
  const articles = useMemo(() => createPublicDiscoveryClient(fetch, 'ordinary'), []);
  const works = useMemo(() => createPublicWorksClient(fetch, 'ordinary'), []);
  const readArticles = useMemo(() => (signal: AbortSignal) => articles.read(signal), [articles]);
  const readWorks = useMemo(() => (signal: AbortSignal) => works.read(signal), [works]);
  const articleRead = usePublicRead('search-articles', readArticles);
  const projectRead = usePublicRead('search-projects', readWorks);
  const [params, setParams] = useSearchParams();
  const query = params.get('q') ?? '';
  const type = ['article', 'project'].includes(params.get('type') ?? '')
    ? params.get('type')!
    : 'all';
  const tag = params.get('tag') ?? '';
  // キーワードがあるときはサーバーの検索（キーワード＋意味の混合）。無いときは新しい公開分の一覧を絞る。
  const searchClient = useMemo(() => createPublicSearchClient(fetch), []);
  const searchText = query.trim();
  const readSearch = useMemo(
    () => (signal: AbortSignal) =>
      searchText ? searchClient.search(searchText, signal) : Promise.resolve(null),
    [searchClient, searchText],
  );
  const firstSearch = usePublicRead('search:' + searchText, readSearch);
  // 意味検索が間に合わなかった初回は、サーバーが裏で意味検索を終えてキャッシュする。少し待って1回だけ読み直し、
  // 意味の結果が入ったら差し替える（初めての問い合わせでも意味で引けるように。2026-11-30 G16）。
  const [upgraded, setUpgraded] = useState<{ text: string; value: PublicSearchResult } | null>(
    null,
  );
  useEffect(() => {
    if (!searchText || firstSearch.value?.semantic !== false) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchClient
        .search(searchText, controller.signal)
        .then((value) => {
          if (value.semantic) setUpgraded({ text: searchText, value });
        })
        .catch(() => {});
    }, SEMANTIC_RETRY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchClient, searchText, firstSearch.value]);
  const searchRead =
    upgraded?.text === searchText && firstSearch.value
      ? { ...firstSearch, value: upgraded.value }
      : firstSearch;
  const searching = Boolean(searchText);
  const articleState = searching
    ? {
        value: searchRead.value ? { cards: searchRead.value.articles } : null,
        failed: searchRead.failed,
        retry: searchRead.retry,
      }
    : articleRead;
  const projectState = searching
    ? {
        value: searchRead.value ? { cards: searchRead.value.projects } : null,
        failed: searchRead.failed,
        retry: searchRead.retry,
      }
    : projectRead;
  const [input, setInput] = useState(query);
  useEffect(() => setInput(query), [query]);
  const update = (key: string, value: string) => {
    // The URL can advance before a router transition has rendered its new controls.
    const next = new URLSearchParams(window.location.search);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { flushSync: true });
  };
  const q = normalized(query.trim());
  const articleCards = (articleState.value?.cards ?? []).filter(
    ({ entry, author }) =>
      (!tag || entry.tags.some((value) => normalized(value) === normalized(tag))) &&
      (searching || matches(q, [entry.title, entry.summary, ...entry.tags, author.name])),
  );
  const projectCards = (projectState.value?.cards ?? []).filter(
    ({ project, author }) =>
      searching || matches(q, [project.title, project.descriptionPreview, author.name]),
  );
  const hasCondition = Boolean(query || tag || type !== 'all');
  // Q&A の質問（DECISIONS 2026-11-30）：キーワード検索で「すべて」のときだけ、見つかったら下に出す。
  const questionCards =
    searching && type === 'all' && !tag ? (searchRead.value?.questions ?? []) : [];
  // Count article tags once: the chip row and the "other words" suggestions both rank by frequency.
  const tagCounts = new Map<string, number>();
  for (const { entry } of articleRead.value?.cards ?? [])
    for (const value of new Set(entry.tags)) tagCounts.set(value, (tagCounts.get(value) ?? 0) + 1);
  const rankedTags = [...tagCounts]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b, 'ja'))
    .map(([value]) => value);
  const isTag = (value: string) => Boolean(tag) && normalized(value) === normalized(tag);
  // The selected tag leads the row even when no loaded article carries it any more.
  const chips = type === 'project' ? [] : rankedTags.filter((value) => !isTag(value));
  // Offer frequent article tags as other words to try; the current tag is the one that failed.
  const suggestions = rankedTags.filter((value) => !isTag(value)).slice(0, 5);
  const showArticles = type !== 'project';
  const showProjects = type !== 'article' && !tag;
  // A failed read is said once in its own alert, so the count line only reports what loaded.
  const status = [
    ...(showArticles && !articleState.failed
      ? [articleState.value ? `記事 ${articleCards.length}件` : '記事：読み込み中']
      : []),
    ...(showProjects && !projectState.failed
      ? [projectState.value ? `作品 ${projectCards.length}件` : '作品：読み込み中']
      : []),
    ...(questionCards.length ? [`Q&A ${questionCards.length}件`] : []),
  ];
  const articlesFailed = showArticles && articleState.failed;
  const projectsFailed = showProjects && projectState.failed;
  // When every shown list failed, one message and one retry cover them all.
  const allFailed = (articlesFailed || projectsFailed) && !status.length;
  // The public APIs return at most 20 cards; say so only once a list is actually cut off.
  const atLimit =
    !searching &&
    ((showArticles && articleRead.value?.cards.length === 20) ||
      (showProjects && projectRead.value?.cards.length === 20));
  const complete =
    (!showArticles || articleState.value !== null) &&
    (!showProjects || projectState.value !== null);
  const empty =
    complete &&
    (!showArticles || !articleCards.length) &&
    (!showProjects || !projectCards.length) &&
    !questionCards.length;

  return (
    <section className="shell community-search card-view">
      <div className="community-search-heading">
        <h1>記事・作品を探す</h1>
      </div>
      <form
        className="searchbox"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          update('q', input.trim());
        }}
      >
        <label className="sr-only" htmlFor="ordinary-search">
          記事・作品・投稿者名を検索
        </label>
        <input
          id="ordinary-search"
          type="search"
          value={input}
          maxLength={200}
          placeholder="例：環境構築でハマった"
          onChange={(event) => setInput(event.target.value)}
        />
        <Button type="submit">検索</Button>
      </form>
      <div className="community-search-filters">
        <fieldset>
          <legend className="sr-only">種類</legend>
          <div className="search-types">
            {(
              [
                ['all', 'すべて'],
                ['article', '記事'],
                ['project', '作品'],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                aria-pressed={type === value}
                onClick={() => update('type', value === 'all' ? '' : value)}
              >
                {label}
              </Button>
            ))}
          </div>
        </fieldset>
        <CardColumnsPicker columns={cardColumns.columns} choose={cardColumns.choose} />
      </div>
      {(tag || chips.length > 0) && (
        <div className="search-tag-chips" role="group" aria-label="記事のタグ">
          {tag && (
            <Button
              className="search-tag-chip"
              aria-label={`タグ「# ${tag}」を解除`}
              title={`タグ「# ${tag}」を解除`}
              onClick={() => update('tag', '')}
            >
              # {tag}
              <Icon name="close" size={16} />
            </Button>
          )}
          {chips.map((value) => (
            <Button key={value} onClick={() => update('tag', value)}>
              # {value}
            </Button>
          ))}
        </div>
      )}
      {/* With no match the empty heading says the same, so the count is only read aloud. */}
      <p
        className={'search-result-count' + (empty ? ' sr-only' : '')}
        role="status"
        aria-live="polite"
      >
        {status.join(' · ') ||
          (showArticles || showProjects ? '' : 'タグを解除すると作品を検索できます。')}
      </p>
      {empty ? (
        <div className="empty search-empty">
          {hasCondition ? (
            <>
              <h2>一致する記事・作品はありません</h2>
              {/* One button per condition only: a "clear all" would repeat them (#297). */}
              <div className="search-empty-actions">
                {query && (
                  <Button onClick={() => update('q', '')}>キーワード「{query}」を外す</Button>
                )}
                {tag && <Button onClick={() => update('tag', '')}>タグ「# {tag}」を外す</Button>}
                {type !== 'all' && (
                  <Button onClick={() => update('type', '')}>種類を「すべて」にする</Button>
                )}
              </div>
              {suggestions.length > 0 && (
                <nav className="search-suggestions" aria-label="ほかの言葉で探す">
                  <span>ほかの言葉で探す</span>
                  {suggestions.map((value) => (
                    <Link key={value} to={`/search?tag=${encodeURIComponent(value)}`}>
                      # {value}
                    </Link>
                  ))}
                </nav>
              )}
            </>
          ) : (
            <>
              <EmptySprout />
              <h2>公開中の記事・作品はまだありません</h2>
              <p>記事や作品が公開されると、ここから探せるようになります。</p>
            </>
          )}
        </div>
      ) : allFailed ? (
        <FailedResults
          subject={
            articlesFailed && projectsFailed ? '記事・作品' : articlesFailed ? '記事' : '作品'
          }
          retry={() => {
            if (searching) return searchRead.retry();
            if (articlesFailed) articleRead.retry();
            if (projectsFailed) projectRead.retry();
          }}
        />
      ) : (
        <div className="search-result-groups">
          {showArticles &&
            (articleState.failed ? (
              <FailedResults subject="記事" retry={articleState.retry} />
            ) : articleState.value && articleCards.length > 0 ? (
              <section aria-label="記事の検索結果">
                <h2 className={type === 'all' ? undefined : 'sr-only'}>記事</h2>
                <div className="card-columns" {...cardColumns.gridProps}>
                  {articleCards.map(({ entry, author }) => (
                    <PublicArticleCard
                      key={entry.id}
                      entry={entry}
                      author={author}
                      surface="ordinary"
                    />
                  ))}
                </div>
              </section>
            ) : null)}
          {showProjects &&
            (projectState.failed ? (
              <FailedResults subject="作品" retry={projectState.retry} />
            ) : projectState.value && projectCards.length > 0 ? (
              <section aria-label="作品の検索結果" className="search-project-results">
                <h2 className={type === 'all' ? undefined : 'sr-only'}>作品</h2>
                <div className="card-columns" {...cardColumns.gridProps}>
                  {projectCards.map(({ project, author }) => (
                    <PublicProjectCard
                      key={project.id}
                      project={project}
                      author={author}
                      surface="ordinary"
                    />
                  ))}
                </div>
              </section>
            ) : null)}
          {questionCards.length > 0 && (
            <section aria-label="Q&A の検索結果" className="search-question-results">
              <h2>Q&amp;A</h2>
              <div className="qa-cards">
                {questionCards.map((q) => (
                  <QuestionCard key={q.id} question={q} />
                ))}
              </div>
            </section>
          )}
          {/* The count line above already says what is still loading, so this stays silent. */}
          {!complete && <LoadingSkeleton shape="cards" label="" announce={false} />}
        </div>
      )}
      {atLimit && (
        <p className="search-limit">新しい公開記事・作品それぞれ20件までが検索対象です。</p>
      )}
    </section>
  );
}
