-- AI と話して書く：誰の AI の答えかを節に持たせる（DECISIONS 2026-12-09「重い生成は利用者自身の AI」）。expand のみ。
-- speaker：'hub' は Hub の AI（Workers AI。つないでいない人の代わり）、'own' は本人がつないだ自分の AI（MCP の add_writing_turn）。
-- agent_name：自分の AI の名前（接続のときにアプリが名乗ったもの。Hub は確かめていない）。own のときだけ入る。
-- grant_id：その節を足した接続（agent_grants.id）。own のときだけ入る。公開 DTO・画面には出さない。
-- 既にある行と、1つ前の Worker が足す行は既定の 'hub' になり、そのまま動く。節は作った後に書き換えない（0064 の trigger のまま）。
-- @statement
ALTER TABLE writing_chat_turns ADD COLUMN speaker TEXT NOT NULL DEFAULT 'hub' CHECK(speaker IN ('hub','own'));
-- @statement
ALTER TABLE writing_chat_turns ADD COLUMN agent_name TEXT CHECK(agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 100);
-- @statement
ALTER TABLE writing_chat_turns ADD COLUMN grant_id TEXT CHECK(grant_id IS NULL OR length(grant_id)=36);
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_chat_turns_speaker_insert BEFORE INSERT ON writing_chat_turns BEGIN
 SELECT CASE WHEN (NEW.speaker='own') <> (NEW.agent_name IS NOT NULL)
  OR (NEW.speaker='hub' AND NEW.grant_id IS NOT NULL)
 THEN RAISE(ABORT,'writing chat speaker mismatch') END;
END;
-- @statement
CREATE INDEX IF NOT EXISTS writing_chat_turns_owner ON writing_chat_turns(owner_account_id,created_at_ms);
