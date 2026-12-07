/** UTC の日付（YYYY-MM-DD）。Workers AI の無料枠は UTC 0 時に戻る。 */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const KEEP_DAYS = 35;

/**
 * AI の書く手伝いの回数の表（ai_assist_usage）から、35 日より前の行を消す。既存の 15 分ごとの cron から呼ぶ。
 * 利用者の操作ではない保守なので、セッションを持つ worker/ai-assist.ts とは分けて置く。
 */
export async function pruneAiAssistUsage(db: D1Database, now = Date.now()) {
  await db
    .prepare('DELETE FROM ai_assist_usage WHERE day<?')
    .bind(utcDay(now - KEEP_DAYS * 86_400_000))
    .run();
}
