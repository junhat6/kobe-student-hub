-- 書くセッションを自分の AI が待ち受ける（DECISIONS 2026-12-17「自分の AI でも書くセッションを続ける」）。expand のみ。
-- writing_chat_requests：本人が Hub の画面から自分の AI に送った頼み。自分の AI が MCP の wait_for_writing_request で受け取り
--   （taken_at_ms）、add_writing_turn に request_id を渡して答える（turn_id）。本人が Hub の AI に頼み直すと withdrawn_at_ms が入る。
--   行は消さない（頼みの文は本人のもの。答えの節は writing_chat_turns に残る）。下書き・アカウントが消えると行も消える。
-- writing_chat_listeners：その下書きを今どの接続が待ち受けているか（下書きごとに 1 行）。待ち受けの呼び出しのたびに
--   seen_at_ms と until_ms（その呼び出しが待つ終わり）と wait_id（その呼び出しの印）を書く。後から来た呼び出しが印を
--   書き換えると、前の呼び出しは次に見に行ったときに終わる（同じ下書きを同時に待つのは 1 つ）。画面は until_ms から
--   「待ち受け中／切れている」を出す。
--   agent_name は接続のときにアプリが名乗った名前、grant_id はその接続（AI 記者の鍵の口は NULL）。公開 DTO には出さない。
-- 書き込みは Worker が本人の接続（または本人のセッション・CSRF）・在籍・下書きの所有を同じ文で確かめる。
-- trigger が同じ境界をもう一度確かめる：本人が active で、下書きが本人のもの、親・答えの節が同じ下書きのもの。
-- 1つ前の Worker はこの表を知らず、そのまま動く（待ち受けが無いだけ）。
-- @statement
CREATE TABLE IF NOT EXISTS writing_chat_requests (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 draft_id TEXT NOT NULL REFERENCES private_article_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 parent_id TEXT REFERENCES writing_chat_turns(id) ON DELETE CASCADE CHECK(parent_id IS NULL OR length(parent_id)=36),
 prompt TEXT NOT NULL CHECK(length(prompt) BETWEEN 1 AND 1000),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999),
 taken_at_ms INTEGER CHECK(taken_at_ms IS NULL OR (typeof(taken_at_ms)='integer' AND taken_at_ms BETWEEN 0 AND 253402300799999)),
 turn_id TEXT REFERENCES writing_chat_turns(id) ON DELETE CASCADE CHECK(turn_id IS NULL OR length(turn_id)=36),
 withdrawn_at_ms INTEGER CHECK(withdrawn_at_ms IS NULL OR (typeof(withdrawn_at_ms)='integer' AND withdrawn_at_ms BETWEEN 0 AND 253402300799999)),
 CHECK(turn_id IS NULL OR withdrawn_at_ms IS NULL)
);
-- @statement
CREATE INDEX IF NOT EXISTS writing_chat_requests_draft ON writing_chat_requests(draft_id,created_at_ms);
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_requests_valid_insert BEFORE INSERT ON writing_chat_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
  OR (NEW.parent_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM writing_chat_turns p WHERE p.id=NEW.parent_id AND p.draft_id=NEW.draft_id AND p.owner_account_id=NEW.owner_account_id))
  OR NEW.taken_at_ms IS NOT NULL OR NEW.turn_id IS NOT NULL OR NEW.withdrawn_at_ms IS NOT NULL
 THEN RAISE(ABORT,'writing chat request unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_requests_valid_update BEFORE UPDATE ON writing_chat_requests BEGIN
 SELECT CASE WHEN NEW.id<>OLD.id OR NEW.draft_id<>OLD.draft_id OR NEW.owner_account_id<>OLD.owner_account_id
  OR NEW.parent_id IS NOT OLD.parent_id OR NEW.prompt<>OLD.prompt OR NEW.created_at_ms<>OLD.created_at_ms
  OR OLD.turn_id IS NOT NULL OR OLD.withdrawn_at_ms IS NOT NULL
  OR (NEW.turn_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM writing_chat_turns t WHERE t.id=NEW.turn_id AND t.draft_id=NEW.draft_id AND t.owner_account_id=NEW.owner_account_id))
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
 THEN RAISE(ABORT,'writing chat request unavailable') END;
END;
-- @statement
CREATE TABLE IF NOT EXISTS writing_chat_listeners (
 draft_id TEXT NOT NULL PRIMARY KEY REFERENCES private_article_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 grant_id TEXT CHECK(grant_id IS NULL OR length(grant_id)=36),
 agent_name TEXT NOT NULL CHECK(length(agent_name) BETWEEN 1 AND 100),
 seen_at_ms INTEGER NOT NULL CHECK(typeof(seen_at_ms)='integer' AND seen_at_ms BETWEEN 0 AND 253402300799999),
 until_ms INTEGER NOT NULL CHECK(typeof(until_ms)='integer' AND until_ms BETWEEN 0 AND 253402300799999),
 wait_id TEXT NOT NULL CHECK(length(wait_id)=36)
);
-- @statement
CREATE INDEX IF NOT EXISTS writing_chat_listeners_owner ON writing_chat_listeners(owner_account_id,until_ms);
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_listeners_valid_insert BEFORE INSERT ON writing_chat_listeners BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
  OR (NEW.grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM agent_grants g WHERE g.id=NEW.grant_id AND g.account_id=NEW.owner_account_id AND g.revoked_at_ms IS NULL))
 THEN RAISE(ABORT,'writing chat listener unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_listeners_valid_update BEFORE UPDATE ON writing_chat_listeners BEGIN
 SELECT CASE WHEN NEW.draft_id<>OLD.draft_id OR NEW.owner_account_id<>OLD.owner_account_id
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
  OR (NEW.grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM agent_grants g WHERE g.id=NEW.grant_id AND g.account_id=NEW.owner_account_id AND g.revoked_at_ms IS NULL))
 THEN RAISE(ABORT,'writing chat listener unavailable') END;
END;
-- @statement
-- 待ち受けの呼び出し 1 つずつの貸し出し（lease）。1 人が同時に開いておける待ち受けの呼び出しを、下書きをまたいで数える
-- （同じ下書きへの呼び直しも 1 つと数える）。呼び出しが終わったら消し、落ちた呼び出しの分は until_ms を過ぎたら数えない。
CREATE TABLE IF NOT EXISTS writing_chat_waits (
 wait_id TEXT NOT NULL PRIMARY KEY CHECK(length(wait_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 draft_id TEXT NOT NULL REFERENCES private_article_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 until_ms INTEGER NOT NULL CHECK(typeof(until_ms)='integer' AND until_ms BETWEEN 0 AND 253402300799999)
);
-- @statement
CREATE INDEX IF NOT EXISTS writing_chat_waits_owner ON writing_chat_waits(owner_account_id,until_ms);
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_waits_valid_insert BEFORE INSERT ON writing_chat_waits BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
 THEN RAISE(ABORT,'writing chat wait unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_waits_no_update BEFORE UPDATE ON writing_chat_waits BEGIN
 SELECT RAISE(ABORT,'writing chat wait is immutable');
END;
