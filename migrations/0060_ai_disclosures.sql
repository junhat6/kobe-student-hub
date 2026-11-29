-- 記事・作品の「AI による生成」の表示（#362、G17）。タグとは別の枠。expand のみ。
-- 段階は 3 つ：none（なし）／assisted（AI で手伝った：構成・推敲など）／generated（AI が生成：本文の大半）。
-- 行は下書きに従う（下書き・アカウントが消えると消える）。行が無い＝既定：MCP で作った下書き
-- （agent_draft_origins・agent_project_draft_origins に行がある）は generated、それ以外は none（読み取り側で判定）。
-- 公開中の記事・作品では、いまの行がそのまま公開ページに出る（公開したまま変えられる。カードの画像 0053 と同じ形）。
-- 公開 DTO に出るのは段階だけ。この表の行そのもの（下書き id・アカウント）は公開しない。
-- 書き込みは Worker（AiDisclosureStore.choose）が本人のセッション・CSRF・在籍・下書きの所有を確かめ、同じ文で書く。
-- trigger が同じ境界をもう一度確かめる：本人が active で、下書きが本人のものであること。draft_id と持ち主は書き換えない。
-- 1つ前の Worker はこの表を知らず、そのまま動く（表示が出ないだけ）。
-- @statement
CREATE TABLE IF NOT EXISTS article_ai_disclosures (
 draft_id TEXT NOT NULL PRIMARY KEY REFERENCES private_article_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 level TEXT NOT NULL CHECK(level IN ('none','assisted','generated')),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999)
);
-- @statement
CREATE TABLE IF NOT EXISTS project_ai_disclosures (
 draft_id TEXT NOT NULL PRIMARY KEY REFERENCES project_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 level TEXT NOT NULL CHECK(level IN ('none','assisted','generated')),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999)
);
-- @statement
CREATE TRIGGER IF NOT EXISTS article_ai_disclosures_valid_insert BEFORE INSERT ON article_ai_disclosures BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
 THEN RAISE(ABORT,'ai disclosure unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS article_ai_disclosures_valid_update BEFORE UPDATE ON article_ai_disclosures BEGIN
 SELECT CASE WHEN NEW.draft_id IS NOT OLD.draft_id OR NEW.owner_account_id IS NOT OLD.owner_account_id
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
 THEN RAISE(ABORT,'ai disclosure unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS project_ai_disclosures_valid_insert BEFORE INSERT ON project_ai_disclosures BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM project_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
 THEN RAISE(ABORT,'ai disclosure unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS project_ai_disclosures_valid_update BEFORE UPDATE ON project_ai_disclosures BEGIN
 SELECT CASE WHEN NEW.draft_id IS NOT OLD.draft_id OR NEW.owner_account_id IS NOT OLD.owner_account_id
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
 THEN RAISE(ABORT,'ai disclosure unavailable') END;
END;
