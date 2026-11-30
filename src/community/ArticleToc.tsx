import { useHashLanding } from '../account/useHashLanding';
import Icon from '../shared/Icon';
import type { ArticleHeading } from '../shared/heading-ids';
import './article-toc.css';

// 見出しが 3 つ以上の記事だけ目次を出す（#354）。2 つ以下なら目次が無くても見渡せる。
export const TOC_MIN_HEADINGS = 3;

function TocList({ headings }: { headings: ArticleHeading[] }) {
  return (
    <ol>
      {headings.map((heading) => (
        <li key={heading.id} className={heading.depth === 3 ? 'toc-sub' : undefined}>
          {/* 素の #リンク：ブラウザが見出しへスクロールし、URL に #id が付いて共有できる。 */}
          <a href={'#' + encodeURIComponent(heading.id)}>{heading.text}</a>
        </li>
      ))}
    </ol>
  );
}

/**
 * PC は本文の横（aside）、モバイルは本文の前の折りたたみ。どちらか一方だけが CSS で見え、
 * 本文の幅（PC1280 で 720px 以上、DECISIONS 2026-11-26 6）は削らない。
 * `#id` 付きで開いたときは、本文の読み込み後に見出しへ合わせる（useHashLanding）。
 */
export function ArticleToc({
  headings,
  placement,
}: {
  headings: ArticleHeading[];
  placement: 'side' | 'inline';
}) {
  if (headings.length < TOC_MIN_HEADINGS) return null;
  return placement === 'side' ? (
    <nav className="article-toc article-toc-side" aria-label="目次">
      <h2>
        <Icon name="toc" size={16} />
        目次
      </h2>
      <TocList headings={headings} />
    </nav>
  ) : (
    <details className="article-toc article-toc-inline">
      <summary>
        <Icon name="toc" size={18} />
        目次
      </summary>
      <nav aria-label="目次">
        <TocList headings={headings} />
      </nav>
    </details>
  );
}

/** 記事ページで一度だけ呼ぶ。URL の #id が見出しなら、読み込みの後でそこへ合わせる。 */
export function useHeadingLanding(headings: ArticleHeading[]) {
  useHashLanding(headings.map((heading) => heading.id));
}
