import { AI_ASSIST_PATH } from '../../src/shared/ai-assist';
import { WRITING_CHAT_PATH } from '../../src/shared/writing-chat';

/** Hub の AI 記者のアカウントと、そのブラウザのセッションの範囲（newsroom-session.ts）。worker の他の部品を import しない（sessions.ts から読むため）。 */
export const NEWSROOM_ACCOUNT_ID = 'hub-ai-newsroom';
export const NEWSROOM_SESSION_MS = 60 * 60_000;
export const NEWSROOM_LIVE_SESSIONS = 3;

/** AI 記者のブラウザのセッションが使える口。記事の下書きと、その画面が読むものだけ。 */
export function newsroomBrowserPath(pathname: string, method = 'GET') {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(prefix + '/');
  return (
    pathname === '/api/private/session' ||
    pathname === '/api/private/logout' ||
    pathname === '/api/private/logout-command' ||
    // 見出しに出す自分の公開名を読むだけ（直す PUT は通さない）。
    (pathname === '/api/private/profile' && (method === 'GET' || method === 'HEAD')) ||
    under('/api/private/drafts') ||
    under(WRITING_CHAT_PATH) ||
    under(AI_ASSIST_PATH) ||
    under('/api/private/ai-disclosures/articles') ||
    under('/api/private/card-images/articles') ||
    under('/api/private/media/articles') ||
    // 1枚ずつの読む・消す（/api/private/media/<id>）。持ち主の検査は MediaStore が行う。
    /^\/api\/private\/media\/[0-9a-f-]{36}$/.test(pathname) ||
    under('/api/link-preview')
  );
}
