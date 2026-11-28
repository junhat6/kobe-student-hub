import { useEffect, useState } from 'react';
import Icon from './shared/Icon';
import {
  LINK_PREVIEW_PATH,
  linkCardTarget,
  readLinkPreview,
  type LinkPreview,
} from './shared/link-preview';
import './embed.css';

// One request per URL per page load, shared by every card that shows it.
const previews = new Map<string, Promise<LinkPreview | null>>();
// The URL is sent as written in the article, so the server can find it in public bodies.
function loadPreview(href: string): Promise<LinkPreview | null> {
  let pending = previews.get(href);
  if (!pending) {
    pending = fetch(LINK_PREVIEW_PATH + '?url=' + encodeURIComponent(href), {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then((response) => (response.status === 200 ? response.json() : null))
      .then(readLinkPreview)
      .catch(() => null);
    previews.set(href, pending);
  }
  return pending;
}

/**
 * A bare URL line as a card. The card is drawn at once from the URL alone (domain always shown,
 * so the reader sees where the link leaves for); the title, description and the server's stored
 * copy of the image fill in when the preview arrives. Nothing is loaded from the other site.
 */
export default function LinkCard({ url }: { url: string }) {
  const target = linkCardTarget(url);
  const [preview, setPreview] = useState<{ href: string; value: LinkPreview | null } | null>(null);
  useEffect(() => {
    if (!target) return;
    let live = true;
    void loadPreview(url).then((value) => {
      if (live) setPreview({ href: url, value });
    });
    return () => {
      live = false;
    };
  }, [url, target !== null]);
  if (!target)
    return (
      <p>
        <a rel="nofollow noopener noreferrer">{url}</a>
      </p>
    );
  const value = preview?.href === url ? preview.value : null;
  const github = target.github;
  const title = github ? github.owner + '/' + github.repo : value?.title || target.href;
  return (
    <a
      className={'link-card' + (github ? ' link-card-github' : '')}
      href={target.href}
      target="_blank"
      rel="nofollow noopener noreferrer"
    >
      <span className="link-card-body">
        <span className="link-card-title">{title}</span>
        {value?.description && <span className="link-card-description">{value.description}</span>}
        <span className="link-card-host">
          <Icon name={github ? 'brandGithub' : 'globe'} size={14} />
          {target.host}
        </span>
      </span>
      {value?.image && (
        <img
          className="link-card-image"
          src={value.image}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
      )}
    </a>
  );
}
