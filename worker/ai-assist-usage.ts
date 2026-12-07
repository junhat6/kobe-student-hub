/**
 * AI の書く手伝いの回数と量（ai_assist_usage）の後始末。利用者の操作の確かめは AiAssistStore.reserve が
 * 同じ文で済ませてあり、ここは「予約した 1 回の量を実際の値に直す」「古い行を消す」だけ。
 * 応答を待つ間にログアウト・セッション切れになっても量の記録が消えないよう、セッションを持つ
 * worker/ai-assist.ts とは分け、行の鍵（日付とアカウント）だけで更新する。
 */
/** UTC の日付（YYYY-MM-DD）。Workers AI の無料枠は UTC 0 時に戻る。 */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const KEEP_DAYS = 35;

/**
 * 予約した見積もり（estimate）を直す。
 * - AI を呼んで答えが来た：見積もりを実際の量（actual）に差し替える。
 * - AI を呼ぶ前に止まった（refund）：回数と見積もりを戻す。
 * AI を呼んだが答えが来ない・形にならないときは呼ばない（課金されているかもしれないので見積もりのまま残す）。
 */
export async function settleAiAssistUsage(
  db: D1Database,
  day: string,
  accountId: string,
  estimate: number,
  outcome: { actual: number } | { refund: true },
) {
  const actual =
    'actual' in outcome && Number.isFinite(outcome.actual) && outcome.actual > 0
      ? Math.min(outcome.actual, 10000)
      : 0;
  const refund = 'refund' in outcome;
  await db
    .prepare(
      'UPDATE ai_assist_usage SET neurons=MAX(neurons-?+?,0),calls=CASE WHEN ? THEN MAX(calls-1,0) ELSE calls END WHERE day=? AND account_id=?',
    )
    .bind(estimate, actual, refund ? 1 : 0, day, accountId)
    .run();
}

/** 35 日より前の行を消す。既存の 15 分ごとの cron から呼ぶ。 */
export async function pruneAiAssistUsage(db: D1Database, now = Date.now()) {
  await db
    .prepare('DELETE FROM ai_assist_usage WHERE day<?')
    .bind(utcDay(now - KEEP_DAYS * 86_400_000))
    .run();
}
