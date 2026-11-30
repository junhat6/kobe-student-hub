-- Q&A（学生同士の相談。DECISIONS 2026-11-30「Q&A」、2026-11-29 オーナー決定）。expand のみ：新しい表だけで、1つ前の Worker はこの表を知らずに動く。
-- 形は Apache Answer（Apache-2.0、https://github.com/apache/answer）に寄せる：質問・回答・質問者が選ぶベストアンサー（1つ、変えられる）・
-- 回答への投票（1人1票の上か下、自分の回答には投票できない）。コードは写さず、設計だけを借りる。
-- 質問・回答とも下書き（status='draft'）から始まり、初めての公開は本人の操作だけ（MCP は下書きしか作らない）。
-- 本文は記事と同じ安全な Markdown（raw HTML 無効）。状態：draft／published／deleted（本人が消した。本文は空にする）／
-- hidden_by_reports（通報 3 件で自動）／hidden_by_operator（運営）。公開の読み取りは published だけを返す。
-- 公開プロフィール（public_profile_id）は公開の時点で結ぶ（下書きの間は NULL でよい）。
-- status_changed_at_ms は通報を数え直す起点で、通報による非表示・運営の判断・本人の削除だけが進める（コメントの #367 の指摘1と同じ）。
-- @statement
CREATE TABLE IF NOT EXISTS questions (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 public_profile_id TEXT REFERENCES public_profiles(id),
 title TEXT NOT NULL CHECK(instr(title,char(0))=0 AND length(title)<=120 AND length(CAST(title AS BLOB))<=480),
 body TEXT NOT NULL CHECK(instr(body,char(0))=0 AND length(body)<=10000 AND length(CAST(body AS BLOB))<=40000),
 tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags_json) AND json_type(tags_json)='array' AND json_array_length(tags_json)<=5 AND length(CAST(tags_json AS BLOB))<=600),
 ai_level TEXT NOT NULL DEFAULT 'none' CHECK(ai_level IN ('none','assisted','generated')),
 by_agent INTEGER NOT NULL DEFAULT 0 CHECK(by_agent IN (0,1)),
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','deleted','hidden_by_reports','hidden_by_operator')),
 accepted_answer_id TEXT CHECK(accepted_answer_id IS NULL OR length(accepted_answer_id)=36),
 accepted_at_ms INTEGER CHECK(accepted_at_ms IS NULL OR (typeof(accepted_at_ms)='integer' AND accepted_at_ms BETWEEN 0 AND 253402300799999)),
 version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version)='integer' AND version>=1),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999),
 published_at_ms INTEGER CHECK(published_at_ms IS NULL OR (typeof(published_at_ms)='integer' AND published_at_ms BETWEEN 0 AND 253402300799999)),
 status_changed_at_ms INTEGER NOT NULL CHECK(typeof(status_changed_at_ms)='integer' AND status_changed_at_ms BETWEEN 0 AND 253402300799999),
 CHECK((status='deleted' AND title='' AND body='' AND tags_json='[]') OR (status<>'deleted' AND length(trim(title))>0)),
 CHECK(status IN ('draft','deleted') OR (public_profile_id IS NOT NULL AND published_at_ms IS NOT NULL AND length(trim(body))>0))
);
-- @statement
CREATE INDEX IF NOT EXISTS questions_public ON questions(status,published_at_ms DESC,id);
-- @statement
CREATE INDEX IF NOT EXISTS questions_owner ON questions(owner_account_id,status,updated_at_ms DESC);
-- @statement
CREATE TABLE IF NOT EXISTS answers (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 public_profile_id TEXT REFERENCES public_profiles(id),
 body TEXT NOT NULL CHECK(instr(body,char(0))=0 AND length(body)<=10000 AND length(CAST(body AS BLOB))<=40000),
 ai_level TEXT NOT NULL DEFAULT 'none' CHECK(ai_level IN ('none','assisted','generated')),
 by_agent INTEGER NOT NULL DEFAULT 0 CHECK(by_agent IN (0,1)),
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','deleted','hidden_by_reports','hidden_by_operator')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version)='integer' AND version>=1),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999),
 published_at_ms INTEGER CHECK(published_at_ms IS NULL OR (typeof(published_at_ms)='integer' AND published_at_ms BETWEEN 0 AND 253402300799999)),
 status_changed_at_ms INTEGER NOT NULL CHECK(typeof(status_changed_at_ms)='integer' AND status_changed_at_ms BETWEEN 0 AND 253402300799999),
 CHECK((status='deleted' AND body='') OR (status<>'deleted' AND length(trim(body))>0)),
 CHECK(status IN ('draft','deleted') OR (public_profile_id IS NOT NULL AND published_at_ms IS NOT NULL))
);
-- @statement
-- 1つの質問に、1人が持てる回答（下書きを含む、消したものを除く）は1つ。2つ目は今の回答を直す。
CREATE UNIQUE INDEX IF NOT EXISTS answers_one_per_person ON answers(question_id,owner_account_id) WHERE status<>'deleted';
-- @statement
CREATE INDEX IF NOT EXISTS answers_question ON answers(question_id,status,published_at_ms,id);
-- @statement
CREATE INDEX IF NOT EXISTS answers_owner ON answers(owner_account_id,status,updated_at_ms DESC);
-- @statement
-- 書けるのは active なアカウントだけ。公開の行は、そのアカウントのプロフィールに結ぶ。回答は公開中の質問にだけ。
CREATE TRIGGER IF NOT EXISTS questions_valid_insert BEFORE INSERT ON questions BEGIN
 SELECT CASE WHEN NEW.status<>'draft' OR NEW.accepted_answer_id IS NOT NULL
  OR NOT EXISTS(SELECT 1 FROM private_accounts a WHERE a.id=NEW.owner_account_id AND a.status='active')
 THEN RAISE(ABORT,'question unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS questions_immutable BEFORE UPDATE OF id,owner_account_id,created_at_ms ON questions BEGIN
 SELECT RAISE(ABORT,'question immutable');
END;
-- @statement
-- 公開は下書きからだけ（published_at_ms は初めての公開で一度だけ決まる）。プロフィールは本人のもの。
-- 消したものは戻らない。ベストアンサーは、この質問の公開中の回答か NULL。
CREATE TRIGGER IF NOT EXISTS questions_valid_update BEFORE UPDATE ON questions BEGIN
 SELECT CASE WHEN (OLD.status='deleted' AND NEW.status<>'deleted')
  OR (NEW.status='draft' AND OLD.status<>'draft')
  OR (OLD.published_at_ms IS NOT NULL AND NEW.published_at_ms IS NOT OLD.published_at_ms)
  OR (NEW.public_profile_id IS NOT NULL AND NEW.public_profile_id IS NOT OLD.public_profile_id
      AND NOT EXISTS(SELECT 1 FROM account_public_profiles m JOIN private_accounts a ON a.id=m.owner_account_id WHERE m.owner_account_id=NEW.owner_account_id AND m.public_profile_id=NEW.public_profile_id AND a.status='active'))
  OR (NEW.accepted_answer_id IS NOT NULL AND NEW.accepted_answer_id IS NOT OLD.accepted_answer_id
      AND NOT EXISTS(SELECT 1 FROM answers x WHERE x.id=NEW.accepted_answer_id AND x.question_id=NEW.id AND x.status='published'))
 THEN RAISE(ABORT,'question unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS answers_valid_insert BEFORE INSERT ON answers BEGIN
 SELECT CASE WHEN NEW.status<>'draft'
  OR NOT EXISTS(SELECT 1 FROM private_accounts a WHERE a.id=NEW.owner_account_id AND a.status='active')
  OR NOT EXISTS(SELECT 1 FROM questions q WHERE q.id=NEW.question_id AND q.status='published')
 THEN RAISE(ABORT,'answer unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS answers_immutable BEFORE UPDATE OF id,question_id,owner_account_id,created_at_ms ON answers BEGIN
 SELECT RAISE(ABORT,'answer immutable');
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS answers_valid_update BEFORE UPDATE ON answers BEGIN
 SELECT CASE WHEN (OLD.status='deleted' AND NEW.status<>'deleted')
  OR (NEW.status='draft' AND OLD.status<>'draft')
  OR (OLD.published_at_ms IS NOT NULL AND NEW.published_at_ms IS NOT OLD.published_at_ms)
  OR (OLD.status='draft' AND NEW.status='published' AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.id=NEW.question_id AND q.status='published'))
  OR (NEW.public_profile_id IS NOT NULL AND NEW.public_profile_id IS NOT OLD.public_profile_id
      AND NOT EXISTS(SELECT 1 FROM account_public_profiles m JOIN private_accounts a ON a.id=m.owner_account_id WHERE m.owner_account_id=NEW.owner_account_id AND m.public_profile_id=NEW.public_profile_id AND a.status='active'))
 THEN RAISE(ABORT,'answer unavailable') END;
END;
-- @statement
-- ベストアンサーの回答が公開中でなくなったら、選んだ印も外す（同じ文の中で）。
CREATE TRIGGER IF NOT EXISTS answers_unaccept AFTER UPDATE OF status ON answers WHEN NEW.status<>'published' BEGIN
 UPDATE questions SET accepted_answer_id=NULL,accepted_at_ms=NULL WHERE id=NEW.question_id AND accepted_answer_id=NEW.id;
END;
-- @statement
-- 回答への投票：在籍中かは Worker が確かめる。表は active なアカウントが、他人の公開中の回答に1票（+1 か -1）を持つことだけを守る。
-- 誰が投票したかは公開しない（公開するのは合計だけ。本人には自分の票を返す）。
CREATE TABLE IF NOT EXISTS answer_votes (
 answer_id TEXT NOT NULL REFERENCES answers(id) ON DELETE CASCADE,
 voter_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 value INTEGER NOT NULL CHECK(value IN (1,-1)),
 updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 253402300799999),
 PRIMARY KEY(answer_id,voter_account_id)
);
-- @statement
CREATE INDEX IF NOT EXISTS answer_votes_voter ON answer_votes(voter_account_id,updated_at_ms DESC);
-- @statement
CREATE TRIGGER IF NOT EXISTS answer_votes_valid_insert BEFORE INSERT ON answer_votes BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.voter_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM answers x WHERE x.id=NEW.answer_id AND x.status='published' AND x.owner_account_id<>NEW.voter_account_id)
 THEN RAISE(ABORT,'vote unavailable') END;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS answer_votes_valid_update BEFORE UPDATE ON answer_votes BEGIN
 SELECT CASE WHEN NEW.answer_id IS NOT OLD.answer_id OR NEW.voter_account_id IS NOT OLD.voter_account_id
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.voter_account_id AND status='active')
  OR NOT EXISTS(SELECT 1 FROM answers x WHERE x.id=NEW.answer_id AND x.status='published')
 THEN RAISE(ABORT,'vote unavailable') END;
END;
-- @statement
-- 通報：在籍中の学生が、他人の公開中の質問・回答を、決まった理由で1回だけ。本文はその時点の写しを残す（運営の判断用）。
CREATE TABLE IF NOT EXISTS qa_reports (
 id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=36),
 target_kind TEXT NOT NULL CHECK(target_kind IN ('question','answer')),
 target_id TEXT NOT NULL CHECK(length(target_id)=36),
 reporter_account_id TEXT REFERENCES private_accounts(id) ON DELETE SET NULL,
 reason TEXT NOT NULL CHECK(reason IN ('spam','harassment','privacy','other')),
 body TEXT NOT NULL CHECK(instr(body,char(0))=0 AND length(CAST(body AS BLOB))<=41000),
 created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 253402300799999),
 UNIQUE(target_kind,target_id,reporter_account_id)
);
-- @statement
CREATE INDEX IF NOT EXISTS qa_reports_target ON qa_reports(target_kind,target_id,created_at_ms);
-- @statement
CREATE INDEX IF NOT EXISTS qa_reports_recent ON qa_reports(created_at_ms DESC);
-- @statement
CREATE TRIGGER IF NOT EXISTS qa_reports_valid_insert BEFORE INSERT ON qa_reports BEGIN
 SELECT CASE WHEN NEW.reporter_account_id IS NULL
  OR NOT EXISTS(SELECT 1 FROM private_accounts WHERE id=NEW.reporter_account_id AND status='active')
  OR (NEW.target_kind='question' AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.id=NEW.target_id AND q.status='published' AND q.owner_account_id<>NEW.reporter_account_id))
  OR (NEW.target_kind='answer' AND NOT EXISTS(SELECT 1 FROM answers x WHERE x.id=NEW.target_id AND x.status='published' AND x.owner_account_id<>NEW.reporter_account_id))
 THEN RAISE(ABORT,'qa report unavailable') END;
END;
-- @statement
-- 3 人から通報されたら、運営が見るまで自動で隠す（記事・コメントと同じ件数）。数えるのは最後に状態が変わった後の通報だけ。
CREATE TRIGGER IF NOT EXISTS qa_reports_hide_question AFTER INSERT ON qa_reports WHEN NEW.target_kind='question' BEGIN
 UPDATE questions SET status='hidden_by_reports',status_changed_at_ms=NEW.created_at_ms
  WHERE id=NEW.target_id AND status='published'
  AND (SELECT COUNT(*) FROM qa_reports r WHERE r.target_kind='question' AND r.target_id=NEW.target_id AND r.created_at_ms>=questions.status_changed_at_ms)>=3;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS qa_reports_hide_answer AFTER INSERT ON qa_reports WHEN NEW.target_kind='answer' BEGIN
 UPDATE answers SET status='hidden_by_reports',status_changed_at_ms=NEW.created_at_ms
  WHERE id=NEW.target_id AND status='published'
  AND (SELECT COUNT(*) FROM qa_reports r WHERE r.target_kind='answer' AND r.target_id=NEW.target_id AND r.created_at_ms>=answers.status_changed_at_ms)>=3;
END;
-- @statement
-- 検索の索引（0058 の search_documents は kind の CHECK に question が無く、表を作り直さずに足すため別の表にする）。
-- キーワード索引は 0058 と同じ search_text を使い、rowid は負の数（-doc）にして記事・作品の行とぶつけない。
-- 1つ前の Worker は負の rowid を search_documents と結べず、question の行を読まない。
-- 入るのは公開中の質問（題・タグ・本文）だけ。下書き・消した・隠したものは同じ文で消える（意味検索のベクトルは listed=0 の印を Worker が消化する）。
CREATE TABLE IF NOT EXISTS search_qa_documents (
 doc INTEGER PRIMARY KEY,
 kind TEXT NOT NULL CHECK(kind IN ('question')),
 item_id TEXT NOT NULL CHECK(length(item_id)=36),
 listed INTEGER NOT NULL CHECK(listed IN (0,1)),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
 vector_revision INTEGER,
 UNIQUE(kind,item_id)
);
-- @statement
CREATE TRIGGER IF NOT EXISTS search_question_update AFTER UPDATE OF status,title,body,tags_json ON questions BEGIN
 DELETE FROM search_text WHERE rowid=-(SELECT doc FROM search_qa_documents WHERE kind='question' AND item_id=OLD.id);
 DELETE FROM search_qa_documents WHERE kind='question' AND item_id=OLD.id AND vector_revision IS NULL AND NEW.status<>'published';
 UPDATE search_qa_documents SET listed=0,revision=revision+1 WHERE kind='question' AND item_id=OLD.id AND NEW.status<>'published';
 INSERT INTO search_qa_documents(kind,item_id,listed,revision) SELECT 'question',NEW.id,1,1
  WHERE NEW.status='published' AND length(NEW.id)=36
  ON CONFLICT(kind,item_id) DO UPDATE SET listed=1,revision=revision+1;
 INSERT INTO search_text(rowid,title,body) SELECT -doc,NEW.title,NEW.tags_json||char(10)||NEW.body FROM search_qa_documents
  WHERE kind='question' AND item_id=NEW.id AND listed=1 AND NEW.status='published';
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS search_question_delete AFTER DELETE ON questions BEGIN
 DELETE FROM search_text WHERE rowid=-(SELECT doc FROM search_qa_documents WHERE kind='question' AND item_id=OLD.id);
 DELETE FROM search_qa_documents WHERE kind='question' AND item_id=OLD.id AND vector_revision IS NULL;
 UPDATE search_qa_documents SET listed=0,revision=revision+1 WHERE kind='question' AND item_id=OLD.id;
END;
