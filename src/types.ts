import type { PublicAiDisclosure } from './shared/ai-disclosure';
type ContentKind = 'article' | 'project';
export interface Profile {
  id: string;
  name: string;
  department: string;
  year: string;
  bio: string;
  initials: string;
}
export interface Entry {
  id: string;
  kind: ContentKind;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  authorId: string;
  audience: string;
  prerequisite: string;
  outcome: string;
  updatedAt: string;
  /** UTC ISO time behind `updatedAt` for published articles (#308); absent in the sample catalog. */
  publishedAt?: string;
  minutes: number;
  relatedIds: string[];
}
export interface Catalog {
  entries: Entry[];
  profiles: Profile[];
  mode: 'sample';
}

/** Public article detail. `publication` is omitted when the first public revision cannot be read. */
export interface PublishedArticleDetail {
  entry: Entry;
  author: Profile;
  /** Japan day of the first public revision; `revised` is true once a later revision was published. */
  publication?: { publishedOn: string; publishedAt?: string; revised: boolean };
  /** 「AI による生成」 (#362); absent for 'none' and from an older Worker. */
  ai?: PublicAiDisclosure;
}

export type PublishedArticleSummary = Pick<
  Entry,
  | 'id'
  | 'title'
  | 'summary'
  | 'tags'
  | 'audience'
  | 'prerequisite'
  | 'outcome'
  | 'updatedAt'
  | 'publishedAt'
  | 'minutes'
> & {
  /** Public media path of the card picture (#311); absent without a public image or from an older Worker. */
  image?: string;
};
export interface PublicAuthorArticles {
  author: Profile;
  entries: PublishedArticleSummary[];
}

export type PublicArticleAuthor = Pick<Profile, 'id' | 'name' | 'department' | 'year' | 'initials'>;
export interface PublicDiscoveryCard {
  entry: PublishedArticleSummary;
  author: PublicArticleAuthor;
}
export interface PublicDiscovery {
  cards: PublicDiscoveryCard[];
}

/** /api/search の応答：公開 DTO のカードだけ。semantic は意味検索が間に合ったか（画面では使わない）。 */
export interface PublicSearchResult {
  articles: PublicDiscoveryCard[];
  projects: import('./project-types').PublicProjectDiscovery['cards'];
  /** Q&A の公開中の質問（DECISIONS 2026-11-30）。 */
  questions: import('./qa-types').PublicQuestionCard[];
  semantic: boolean;
}

// Local-only public likes prototype; never includes private identity or like timestamps.
export interface PublicLikedArticles {
  profile: PublicArticleAuthor;
  entries: PublishedArticleSummary[];
}
