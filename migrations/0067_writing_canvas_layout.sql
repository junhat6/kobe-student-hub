-- AI と話して書くのキャンバス（DECISIONS 2026-12-10）：本人が動かしたカードの位置を、下書きごとに 1 行で覚える。expand のみ。
-- positions は {"<節の id か article>":[x,y],...} の JSON（画面が決めた自動の位置から動かしたものだけ）。中身・会話の文は入れない。
-- 本人だけのもの（下書きと同じ扱い）。下書き・アカウントが消えると行も消える。公開 DTO には出さない。
-- 書き込みは Worker が本人のセッション・CSRF・在籍・下書きの所有を同じ文で確かめる。trigger が本人が active なことと所有をもう一度確かめる。
-- 1つ前の Worker はこの表を知らず、そのまま動く（キャンバスが無いだけ）。
-- @statement
CREATE TABLE IF NOT EXISTS writing_canvas_layouts (
 draft_id TEXT NOT NULL PRIMARY KEY REFERENCES private_article_drafts(id) ON DELETE CASCADE CHECK(length(draft_id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 positions TEXT NOT NULL CHECK(json_valid(positions) AND json_type(positions)='object' AND length(CAST(positions AS BLOB))<=16384),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999)
);
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_canvas_layouts_owner_insert BEFORE INSERT ON writing_canvas_layouts BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
 THEN RAISE(ABORT,'writing canvas unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS writing_canvas_layouts_owner_update BEFORE UPDATE ON writing_canvas_layouts BEGIN
 SELECT CASE WHEN NEW.draft_id<>OLD.draft_id OR NEW.owner_account_id<>OLD.owner_account_id
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.owner_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=NEW.draft_id AND d.owner_account_id=NEW.owner_account_id)
 THEN RAISE(ABORT,'writing canvas unavailable') END;
END;
