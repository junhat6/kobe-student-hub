import { AI_ASSIST_PATH } from '../../src/shared/ai-assist';
import { WRITING_CHAT_PATH } from '../../src/shared/writing-chat';

/** Hub の AI 記者のアカウントと、そのブラウザのセッションの範囲（newsroom-session.ts）。worker の他の部品を import しない（sessions.ts から読むため）。 */
export const NEWSROOM_ACCOUNT_ID = 'hub-ai-newsroom';
export const NEWSROOM_SESSION_MS = 60 * 60_000;
export const NEWSROOM_LIVE_SESSIONS = 3;

/** AI 記者のブラウザのセッションが使える口。記事の下書きと、その画面が読むものだけ。 */
export function newsroomBrowserPath(pathname: string, method = 'GET') {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(prefix + '/');
  const read = method === 'GET' || method === 'HEAD';
  return (
    pathname === '/api/private/session' ||
    pathname === '/api/private/logout' ||
    pathname === '/api/private/logout-command' ||
    // 見出しに出す自分の公開名を読むだけ（直す PUT は通さない）。
    (pathname === '/api/private/profile' && read) ||
    under('/api/private/drafts') ||
    under(WRITING_CHAT_PATH) ||
    under(AI_ASSIST_PATH) ||
    // 記事の画像・カード画像・「AI が生成」の印は読むだけ。上げる・選ぶ・印を変えるのは通さない
    // （公開済みの AI 記者の記事の印を下げさせない。画像は秘密らしき形の検査が掛からないので、AI 記者の公開に載せない）。
    (read &&
      (under('/api/private/ai-disclosures/articles') ||
        under('/api/private/card-images/articles') ||
        under('/api/private/media/articles') ||
        /^\/api\/private\/media\/[0-9a-f-]{36}$/.test(pathname))) ||
    under('/api/link-preview')
  );
}

/**
 * AI 記者が公開した記事の下書きは、ブラウザのセッションから直したり消したりさせない（公開中の文・「AI が生成」の印と
 * 下書きのつながりを鍵の口の外で崩させない。公開中の記事を直すのは /api/newsroom の revise だけ）。学生の行には何もしない。
 */
export const newsroomUnpublishedSql = (table: string) =>
  `(${table}.owner_account_id<>'${NEWSROOM_ACCOUNT_ID}' OR NOT EXISTS(SELECT 1 FROM article_publications newsroom_r WHERE newsroom_r.draft_id=${table}.id))`;
