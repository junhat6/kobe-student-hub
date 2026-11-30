import ReactMarkdown from 'react-markdown';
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
import { useEffect, useRef } from 'react';
import rehypeHeadingIds, { type ArticleHeading } from './shared/heading-ids';
import './markdown-zenn.css';
export default function MarkdownRenderer({
  body,
  privateMedia,
  onHeadings,
}: {
  body: string;
  privateMedia?: { fetcher: typeof fetch; scopeKey: string };
  /** 記事ページだけが渡す。h2・h3 に id を振り、目次用の一覧を描画の後に返す（#354）。 */
  onHeadings?: (headings: ArticleHeading[]) => void;
}) {
  // プラグインは描画の途中で走るので、一覧は ref にためて effect で親へ渡す。
  const headings = useRef<ArticleHeading[]>([]);
  useEffect(() => {
    onHeadings?.(headings.current);
  }, [body, onHeadings]);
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
      components={{
        p: ({ node, children }) => {
          const child = node?.children.length === 1 ? node.children[0] : null;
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
          return privateMedia ? (
            <PrivateImage id={id} alt={alt ?? ''} {...privateMedia} />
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
      }}
    >
      {prepareZennContainers(body)}
    </ReactMarkdown>
  );
}
