-- AI の書く手伝い（メモから下書き・タイトルなどの提案・インタビュー・選んだ語の解説）の使った回数と量（DECISIONS 2026-12-07）。expand のみ。
-- Workers AI の無料枠（1 日 10,000 neurons、UTC 0 時に戻る）に収めるため、1 人 1 日の回数と、サイト全体の 1 日の neurons を数える。
-- day は UTC の日付（YYYY-MM-DD）。行は 1 人 1 日 1 行。本文・問い合わせ・応答は置かない（回数と量だけ）。
-- 書き込みは Worker（AiAssistStore.reserve / record）が本人のセッション・CSRF・在籍を同じ文で確かめて行う。
-- 古い行は 15 分ごとの既存の cron が 35 日より前の分を消す。アカウントが消えると行も消える。
-- 1つ前の Worker はこの表を知らず、そのまま動く（AI の手伝いが無いだけ）。
-- @statement
CREATE TABLE IF NOT EXISTS ai_assist_usage (
 day TEXT NOT NULL CHECK(length(day)=10 AND day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
 account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 calls INTEGER NOT NULL DEFAULT 0 CHECK(typeof(calls)='integer' AND calls BETWEEN 0 AND 1000),
 neurons REAL NOT NULL DEFAULT 0 CHECK(neurons>=0 AND neurons<1000000),
 PRIMARY KEY(day,account_id)
);
