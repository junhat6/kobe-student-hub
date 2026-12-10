import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import CodeBlock from './CodeBlock';
import PrivateImage from './editor/PrivateImage';
import { mediaId } from './shared/media';
import './editor/media.css';
import ExternalEmbed from './ExternalEmbed';
import { parseEmbed } from './shared/embed';
import remarkCjkAutolink from './shared/remark-cjk-autolink';
import remarkZennContainers, { prepareZennContainers } from './shared/zenn-containers';
import LinkCard from './LinkCard';
import { useEffect, useMemo, useRef } from 'react';
import SvgFigure from './SvgFigure';
import { splitSvgBlocks } from './shared/svg-figure';
import rehypeHeadingIds, { type ArticleHeading } from './shared/heading-ids';
import './markdown-zenn.css';
export default function MarkdownRenderer({
  body,
  privateMedia,
  onHeadings,
  figures = true,
}: {
  body: string;
  /** 本文に貼った <svg> を図にする（記事）。Q&A・作品の説明は false で、今までどおり HTML を出さない。 */
  figures?: boolean;
  privateMedia?: { fetcher: typeof fetch; scopeKey: string };
  /** 記事ページだけが渡す。h2・h3 に id を振り、目次用の一覧を描画の後に返す（#354）。 */
  onHeadings?: (headings: ArticleHeading[]) => void;
}) {
  // プラグインは描画の途中で走るので、一覧は ref にためて effect で親へ渡す。
  const headings = useRef<ArticleHeading[]>([]);
  // SVG の塊は目印の段落に置き換え、p で図に差し替える。目印は描画ごとの乱数つきで、本文に同じ文字を書いても図にならない。
  const nonce = useMemo(() => Math.random().toString(36).slice(2, 10).replace(/\d/g, 'q'), []);
  const split = useMemo(
    () =>
      figures
        ? splitSvgBlocks(body, (i) => `ksvgfig${nonce}n${i}`)
        : { markdown: body, blocks: [] as string[] },
    [body, figures, nonce],
  );
  useEffect(() => {
    onHeadings?.(headings.current);
  }, [body, onHeadings]);
  const fetcher = privateMedia?.fetcher;
  const scopeKey = privateMedia?.scopeKey;
  // 部品は入力が同じなら同じ関数を渡す。描画ごとに作ると React が別の部品とみなし、親が描画し直す
  // たびに、読み込んだ動画（ExternalEmbed）が閉じ、私的な画像（PrivateImage）を取り直していた。
  const components = useMemo<Components>(() => {
    const marker = new RegExp(`^ksvgfig${nonce}n(\\d+)$`);
    return {
      p: ({ node, children }) => {
        const child = node?.children.length === 1 ? node.children[0] : null;
        const figure =
          child?.type === 'text' && split.blocks.length ? marker.exec(child.value) : null;
        if (figure) {
          const index = Number(figure[1]);
          const source = split.blocks[index];
          if (source !== undefined) return <SvgFigure source={source} index={index} />;
        }
        // A paragraph that is only one official embed URL becomes a click-to-load frame.
        const embed =
          child?.type === 'element' && child.tagName === 'a'
            ? parseEmbed(child.properties.href)
            : null;
        if (embed) return <ExternalEmbed embed={embed} />;
        // A bare URL alone on its line (zenn-containers marks it) becomes a link card.
        if (
          node?.properties.dataLinkCard === 'true' &&
          child?.type === 'element' &&
          typeof child.properties.href === 'string'
        )
          return <LinkCard url={child.properties.href} />;
        return <p>{children}</p>;
      },
      pre: ({ node, children }) => {
        const code = node?.children[0];
        const filename =
          code?.type === 'element' && typeof code.properties.dataFilename === 'string'
            ? code.properties.dataFilename
            : undefined;
        return <CodeBlock filename={filename}>{children}</CodeBlock>;
      },
      a: ({ href, children }) => (
        <a href={href && /^https?:\/\//.test(href) ? href : undefined} rel="noopener noreferrer">
          {children}
        </a>
      ),
      img: ({ src, alt }) => {
        const id =
          typeof src === 'string' && src.startsWith('/api/media/')
            ? src.slice('/api/media/'.length)
            : null;
        if (!mediaId(id)) return null;
        return fetcher && scopeKey !== undefined ? (
          <PrivateImage id={id} alt={alt ?? ''} fetcher={fetcher} scopeKey={scopeKey} />
        ) : (
          <img
            className="content-image"
            src={'/api/media/' + id}
            alt={alt ?? ''}
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        );
      },
    };
  }, [split, nonce, fetcher, scopeKey]);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkCjkAutolink, remarkZennContainers]}
      rehypePlugins={
        onHeadings
          ? [
              rehypeHighlight,
              [
                rehypeHeadingIds,
                { onHeadings: (list: ArticleHeading[]) => (headings.current = list) },
              ],
            ]
          : [rehypeHighlight]
      }
      skipHtml
      components={components}
    >
      {prepareZennContainers(split.markdown)}
    </ReactMarkdown>
  );
}
