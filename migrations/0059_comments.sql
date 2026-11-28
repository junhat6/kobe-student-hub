-- コメント（DECISIONS 2026-11-29「記事へのコメント」）。expand のみ：新しい表だけで、1つ前の Worker はこの表を知らずに動く。
-- 対象は target_kind＋target_id で持ち、今は記事（'article'）だけを Worker が受け付ける。Q&A（質問・回答）を足すときは
-- CHECK の値を足すために表を作り直さずに済むよう、'question'・'answer' を先に入れておく（Worker が受け付けるまでは書けない）。
-- 返信は1段まで（parent は親を持たないコメントだけ）。本文はプレーンテキスト（Markdown なし）で 1〜1000 字。
-- 状態：visible／deleted（本人が消した。返信が残るときだけ「削除されました」として出す）／hidden_by_owner（記事の書き手）／
-- hidden_by_reports（通報 3 件で自動）／hidden_by_operator（運営）。公開の読み取りは visible だけを本文つきで返す。
-- @statement
CREATE TABLE IF NOT EXISTS comments (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 target_kind TEXT NOT NULL CHECK(target_kind IN ('article','question','answer')),
 target_id TEXT NOT NULL CHECK(length(target_id)=36),
 parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
 author_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 public_profile_id TEXT NOT NULL REFERENCES public_profiles(id),
 body TEXT NOT NULL CHECK(instr(body,char(0))=0 AND length(body)<=1000 AND length(CAST(body AS BLOB))<=4000),
 status TEXT NOT NULL DEFAULT 'visible' CHECK(status IN ('visible','deleted','hidden_by_owner','hidden_by_reports','hidden_by_operator')),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999),
 CHECK((status='deleted' AND body='') OR (status<>'deleted' AND length(trim(body))>0))
);
-- @statement
CREATE INDEX IF NOT EXISTS comments_target ON comments(target_kind,target_id,created_at_ms,id);
-- @statement
CREATE INDEX IF NOT EXISTS comments_author_recent ON comments(author_account_id,created_at_ms DESC);
-- @statement
CREATE INDEX IF NOT EXISTS comments_parent ON comments(parent_id) WHERE parent_id IS NOT NULL;
-- @statement
-- 返信は同じ対象の、親を持たないコメントにだけ付けられる。書けるのは active なアカウントの、そのアカウントのプロフィールだけ。
CREATE TRIGGER IF NOT EXISTS comments_valid_insert BEFORE INSERT ON comments BEGIN
 SELECT CASE WHEN NEW.status<>'visible'
  OR NOT EXISTS(SELECT 1 FROM private_accounts a JOIN account_public_profiles m ON m.owner_account_id=a.id WHERE a.id=NEW.author_account_id AND a.status='active' AND m.public_profile_id=NEW.public_profile_id)
  OR (NEW.parent_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM comments parent WHERE parent.id=NEW.parent_id AND parent.parent_id IS NULL AND parent.target_kind=NEW.target_kind AND parent.target_id=NEW.target_id))
 THEN RAISE(ABORT,'comment unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS comments_immutable BEFORE UPDATE OF id,target_kind,target_id,parent_id,author_account_id,public_profile_id,created_at_ms ON comments BEGIN
 SELECT RAISE(ABORT,'comment immutable');
END;
-- @statement
-- 本文は消すときだけ空にできる（書き直しはしない）。消したコメントは戻らない。
CREATE TRIGGER IF NOT EXISTS comments_body_update BEFORE UPDATE OF body,status ON comments BEGIN
 SELECT CASE WHEN (NEW.body<>OLD.body AND NOT (NEW.status='deleted' AND NEW.body=''))
  OR (OLD.status='deleted' AND NEW.status<>'deleted')
 THEN RAISE(ABORT,'comment immutable') END;
END;
-- @statement
-- 通報：ログインして在籍中の学生が、他人の表示中のコメントを、決まった理由で1回だけ。本文はその時点の写しを残す。
CREATE TABLE IF NOT EXISTS comment_reports (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
 reporter_account_id TEXT REFERENCES private_accounts(id) ON DELETE SET NULL,
 reason TEXT NOT NULL CHECK(reason IN ('spam','harassment','privacy','other')),
 body TEXT NOT NULL CHECK(instr(body,char(0))=0 AND length(CAST(body AS BLOB))<=4000),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999),
 UNIQUE(comment_id,reporter_account_id)
);
-- @statement
CREATE INDEX IF NOT EXISTS comment_reports_recent ON comment_reports(created_at_ms DESC,comment_id);
-- @statement
CREATE TRIGGER IF NOT EXISTS comment_reports_valid_insert BEFORE INSERT ON comment_reports BEGIN
 SELECT CASE WHEN NEW.reporter_account_id IS NULL
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.reporter_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM comments c WHERE c.id=NEW.comment_id AND c.status='visible' AND c.author_account_id<>NEW.reporter_account_id AND c.body=NEW.body)
 THEN RAISE(ABORT,'comment report unavailable') END;
END;
-- @statement
-- 3 人から通報されたら、運営が見るまで自動で隠す（記事の通報と同じ件数）。数えるのは、最後に状態が変わった後の通報だけ
-- （運営が戻したコメントは、新しい通報が 3 件そろうまで隠れない）。updated_at_ms を進めるのは通報による非表示と運営の判断
-- （と本人の削除）だけで、記事の書き手の非表示・戻しでは進めない（#367 の指摘1）。
CREATE TRIGGER IF NOT EXISTS comment_reports_hide AFTER INSERT ON comment_reports BEGIN
 UPDATE comments SET status='hidden_by_reports',updated_at_ms=NEW.created_at_ms
  WHERE id=NEW.comment_id AND status='visible'
  AND (SELECT COUNT(*) FROM comment_reports r WHERE r.comment_id=NEW.comment_id AND r.created_at_ms>=comments.updated_at_ms)>=3;
END;
