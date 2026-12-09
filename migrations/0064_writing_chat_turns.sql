-- AI と話して書く（DECISIONS 2026-12-09）の会話。expand のみ。
-- 1 行は「1 つの指示（prompt）と 1 つの回答（reply・edits）」の節。parent_id で親をたどれる木にする。
-- 再生成は同じ親の兄弟の行を足すだけで、前の回答は消さない。行は作った後に書き換えない（UPDATE を断る）。
-- article は、その回答を作ったときに AI へ渡した記事（題・タグ・本文の先頭）。次の段のキャンバスで
-- 「どの文脈から生まれた回答か」を読み返せるようにする。
-- 会話は本人だけのもの（下書きと同じ扱い）。下書き・アカウントが消えると行も消える。公開 DTO には出さない。
-- 書き込みは Worker（WritingChatStore.append）が本人のセッション・CSRF・在籍・下書きの所有を確かめ、同じ文で書く。
-- trigger が同じ境界をもう一度確かめる：本人が active で、下書きが本人のもの、親が同じ下書きの節であること。
-- 1つ前の Worker はこの表を知らず、そのまま動く（AI と話して書く画面が無いだけ）。
-- @statement
CREATE TABLE IF NOT EXISTS writing_chat_turns (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 draft_id TEXT NOT NULL REFERENCES private_article_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 parent_id TEXT REFERENCES writing_chat_turns(id) ON DELETE CASCADE CHECK(parent_id IS NULL OR length(parent_id)=36),
 prompt TEXT NOT NULL CHECK(length(prompt) BETWEEN 1 AND 1000),
 article TEXT NOT NULL CHECK(length(CAST(article AS BLOB))<=65536),
 reply TEXT NOT NULL CHECK(length(reply) BETWEEN 1 AND 400),
 edits TEXT NOT NULL CHECK(length(CAST(edits AS BLOB))<=65536),
 model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 100),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999)
);
-- @statement
CREATE INDEX IF NOT EXISTS writing_chat_turns_draft ON writing_chat_turns(draft_id,created_at_ms,id);
-- @statement
CREATE INDEX IF NOT EXISTS writing_chat_turns_parent ON writing_chat_turns(parent_id);
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_turns_valid_insert BEFORE INSERT ON writing_chat_turns BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
  OR (NEW.parent_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM writing_chat_turns p WHERE p.id=NEW.parent_id AND p.draft_id=NEW.draft_id AND p.owner_account_id=NEW.owner_account_id))
 THEN RAISE(ABORT,'writing chat unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_turns_immutable BEFORE UPDATE ON writing_chat_turns BEGIN
 SELECT RAISE(ABORT,'writing chat turns are immutable');
END;
