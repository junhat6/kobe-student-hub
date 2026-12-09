-- AI による記事の初めての公開（オーナー決定 2026-12-09、docs/DECISIONS.md）。expand のみ：1つ前の Worker は新しい列・表を読まずに動く。
-- 接続ごとに「公開も許可したか」を残す。この列より前に許可された接続は 0 のままで、本人が接続し直すまで公開できない
-- （許可の画面に「公開もできる」と書く前の同意を、公開の同意として扱わない）。
ALTER TABLE agent_grants ADD COLUMN can_publish INTEGER NOT NULL DEFAULT 0 CHECK(can_publish IN (0,1));
-- @statement
-- AI が初めて公開した記事の記録。1日の上限と「どの経路で出たか」の証拠に使う。公開 DTO には出さない。
-- via: mcp＝本人が許可した AI エージェント（grant_id あり）、newsroom＝Hub の AI 記者（運営の道具）。
CREATE TABLE IF NOT EXISTS ai_article_publications (
 content_id TEXT NOT NULL PRIMARY KEY CHECK(length(content_id)=36),
 account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 via TEXT NOT NULL CHECK(via IN ('mcp','newsroom')),
 grant_id TEXT CHECK(grant_id IS NULL OR length(grant_id)=36),
 published_at_ms INTEGER NOT NULL CHECK(typeof(published_at_ms)='integer' AND published_at_ms BETWEEN 0 AND 253402300799999),
 CHECK((via='mcp')=(grant_id IS NOT NULL))
);
-- @statement
CREATE INDEX IF NOT EXISTS ai_article_publications_account ON ai_article_publications(account_id,published_at_ms);
-- @statement
CREATE TRIGGER IF NOT EXISTS ai_article_publications_immutable BEFORE UPDATE ON ai_article_publications BEGIN SELECT RAISE(ABORT,'immutable ai publication'); END;
-- @statement
-- 0049 と同じ：REPLACE が衝突行を暗黙に消して上書きする抜け道を、行の削除より前に断る。
CREATE TRIGGER IF NOT EXISTS ai_article_publications_no_replace BEFORE INSERT ON ai_article_publications WHEN EXISTS(SELECT 1 FROM ai_article_publications WHERE content_id=NEW.content_id) BEGIN SELECT RAISE(ABORT,'immutable ai publication'); END;
-- @statement
-- Hub の AI 記者：運営の AI が書く記事の名義。学校 Google のログインを持たない（google_subject は Google の数字の subject と重ならない形、
-- メールは空）。書き込みは /api/newsroom の鍵（Worker secret NEWSROOM_KEY_SHA256）だけが、この1アカウントに対して行う。
INSERT INTO private_accounts(id,google_subject,email,status,session_epoch,created_at_ms) VALUES('hub-ai-newsroom','service:hub-ai-newsroom','','active',0,1796774400000) ON CONFLICT DO NOTHING;
-- @statement
INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES('hub-ai','Hub の AI 記者','運営の AI','','AI が書いています。Kobe Student Hub の運営の AI（人ではありません）が、ハブに集まった記事・作品・Q&A から話題を拾って書く記事です。学校公式ではありません。誤りや気になる点は、記事の「通報」から知らせてください。','AI',0) ON CONFLICT DO NOTHING;
-- @statement
INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES('hub-ai-newsroom','hub-ai') ON CONFLICT DO NOTHING;
