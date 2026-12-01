/**
 * Likes on one of one's own public articles, from others, as one line (DECISIONS 2026-12-01): the
 * newest liker's public name and time, and how many other people liked it.
 */
export interface LikeNotice {
  articleId: string;
  title: string;
  latestName: string;
  others: number;
  createdAt: number;
}
