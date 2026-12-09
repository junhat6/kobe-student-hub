import { newSessionMaterial } from './sessions';
import { CONTEXT_COOKIE, browserDigest, freshBrowserSecret } from './browser-session';
import { NEWSROOM_ACCOUNT_ID, NEWSROOM_LIVE_SESSIONS, NEWSROOM_SESSION_MS } from './newsroom-scope';

/**
 * Hub の AI 記者のブラウザのセッション（DECISIONS 2026-12-09「AI 記者で本番の書く画面を確かめる」）。
 *
 * 運営の端末の AI が、人に学校 Google のログインを頼まずに本番の書く画面を確かめるための入口。
 * - 入れるのは AI 記者の1アカウント（hub-ai-newsroom）だけ。どの文も account id をこの定数で縛り、
 *   要求から相手を受け取らないので、他人にはなれない。学校 Google のログイン（oauth_attempts）には触らない。
 * - 鍵（/api/newsroom の Bearer）を1回出すと、1時間で切れるセッションが1つできる（同時に NEWSROOM_LIVE_SESSIONS まで）。
 *   鍵はブラウザに渡らない。Cookie は応答の Set-Cookie だけで渡り、本文・URL・ログには出さない。
 * - できるのは記事の下書きを書くことだけ（newsroom-scope.ts の newsroomBrowserPath）。公開・コメント・いいね・プロフィール・
 *   在籍の登録・AI エージェントの接続などの口には、このセッションは未ログインとして見える（SessionStore が断る）。
 *   公開は今までどおり /api/newsroom の公開の口だけ（「AI が生成」の印と1日の上限が掛かる）。
 * - DELETE で、まだ生きている AI 記者のブラウザのセッションを全部失効させる。
 */
const ACTIVE = `EXISTS(SELECT 1 FROM private_accounts a JOIN account_public_profiles m ON m.owner_account_id=a.id WHERE a.id='${NEWSROOM_ACCOUNT_ID}' AND a.status='active')`;

export class NewsroomSessionStore {
  constructor(
    private readonly db: D1Database,
    private readonly clock: () => number = Date.now,
  ) {}
  private now() {
    const n = this.clock();
    if (!Number.isSafeInteger(n) || n < 0 || n > 253402300799999) throw new Error('clock');
    return n;
  }

  /** 新しいブラウザの文脈とセッションを1つ作り、Set-Cookie の2行を返す。上限に達していれば null。 */
  async create(): Promise<{ setCookies: string[]; expiresAt: number } | null> {
    const now = this.now();
    const expiresAt = now + NEWSROOM_SESSION_MS;
    const context = freshBrowserSecret();
    const contextHash = await browserDigest('browser-v1', context);
    // Max-Age を付けない（ブラウザを閉じれば消え、プロフィールのファイルに書かれない）。期限はサーバーの1時間。
    const session = await newSessionMaterial(null);
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO auth_browser_contexts(context_hash,created_at_ms,expires_at_ms) SELECT ?,?,? WHERE ${ACTIVE} AND (SELECT count(*) FROM auth_sessions WHERE account_id='${NEWSROOM_ACCOUNT_ID}' AND revoked_at_ms IS NULL AND expires_at_ms>?)<?`,
        )
        .bind(contextHash, now, expiresAt, now, NEWSROOM_LIVE_SESSIONS),
      this.db
        .prepare(
          `INSERT INTO auth_sessions(token_hash,account_id,account_epoch,created_at_ms,last_seen_ms,expires_at_ms,context_hash,context_generation,attempt_hash) SELECT ?,a.id,a.session_epoch,?,?,?,c.context_hash,c.generation,NULL FROM private_accounts a JOIN auth_browser_contexts c ON c.context_hash=? AND c.created_at_ms=? WHERE a.id='${NEWSROOM_ACCOUNT_ID}' AND a.status='active' RETURNING account_id`,
        )
        .bind(session.tokenHash, now, now, expiresAt, contextHash, now),
    ]);
    if (results[1].results.length !== 1) return null;
    return {
      setCookies: [
        `${CONTEXT_COOKIE}=${context}; Path=/; Secure; HttpOnly; SameSite=Lax`,
        session.setCookie,
      ],
      expiresAt,
    };
  }

  /** 生きている AI 記者のブラウザのセッションを全部失効させ、その数を返す。 */
  async revokeAll(): Promise<number> {
    const now = this.now();
    const r = await this.db
      .prepare(
        `UPDATE auth_sessions SET revoked_at_ms=max(?,created_at_ms) WHERE account_id='${NEWSROOM_ACCOUNT_ID}' AND revoked_at_ms IS NULL AND expires_at_ms>?`,
      )
      .bind(now, now)
      .run();
    return r.meta.changes ?? 0;
  }
}
