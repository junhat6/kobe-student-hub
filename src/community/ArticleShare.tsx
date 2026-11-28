import CopyButton from '../shared/CopyButton';
import Icon from '../shared/Icon';
import './article-actions.css';

type ShareKind = 'articles' | 'projects';

/** The page's own address, built from this site's origin so a share never points elsewhere. */
export function shareUrl(origin: string, kind: ShareKind, id: string): string {
  return `${origin}/${kind}/${encodeURIComponent(id)}`;
}
export function articleShareUrl(origin: string, id: string): string {
  return shareUrl(origin, 'articles', id);
}

/** X's post intent with the title and address filled in; the reader still confirms on X. */
export function xShareHref(title: string, url: string): string {
  return `https://x.com/intent/post?${new URLSearchParams({ text: title, url })}`;
}

/** The OS share sheet (LINE, Instagram, Discord …) exists on phones; most desktop browsers lack it. */
export function canShareSheet(nav: Pick<Navigator, 'share'> | undefined): boolean {
  return typeof nav?.share === 'function';
}

const NAMES = {
  articles: { group: 'この記事を共有', copy: '記事のリンクをコピー' },
  projects: { group: 'この作品を共有', copy: '作品のリンクをコピー' },
} as const;

/**
 * Share row (#227, #353): the OS share sheet where the device has one, then X and copy, as icon
 * buttons like note and Zenn. No share counts are kept or shown, and a cancelled sheet is not an error.
 */
export default function ArticleShare({
  id,
  title,
  kind = 'articles',
}: {
  id: string;
  title: string;
  kind?: ShareKind;
}) {
  const url = () => shareUrl(window.location.origin, kind, id);
  const sheet = canShareSheet(typeof navigator === 'undefined' ? undefined : navigator);
  return (
    <div className="article-share" role="group" aria-label={NAMES[kind].group}>
      {sheet && (
        <button
          type="button"
          className="share-link"
          aria-label="アプリで共有"
          title="アプリで共有"
          onClick={() => {
            // AbortError (closed sheet) and refusals leave the X and copy buttons beside it.
            navigator.share({ title, url: url() }).catch(() => {});
          }}
        >
          <Icon name="share" size={18} />
        </button>
      )}
      <a
        className="share-link"
        href={xShareHref(title, url())}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Xで共有（新しいタブ）"
        title="Xで共有"
      >
        <Icon name="xMark" size={18} />
      </a>
      <CopyButton text={url} label={NAMES[kind].copy} />
    </div>
  );
}
