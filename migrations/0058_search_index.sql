-- 記事・作品の検索索引（2026-11-29 オーナー依頼「意味検索」）。expand のみ。
-- 入るのは公開中の記事（content: kind='article' AND is_sample=0 AND status='published'）と公開中の作品
-- （project_publications: status='published'）だけ。下書きの表（private_article_drafts・project_drafts）は読まない。
-- 公開停止・通報での非表示・運営の判断・削除は、どの経路でも最後に content / project_publications を UPDATE / DELETE するので、
-- その同じ文の中の trigger がキーワード索引（search_text）から行を消し、意味検索の索引（Vectorize）は消す印（listed=0）を付ける。
-- Vectorize からの削除と新しい埋め込みは Worker（worker/search-index.ts）が書き込みの後と cron で印を消化する。
-- 検索結果は毎回、既存の公開判定 SQL（publicArticleSqlBounds・作品の bounded/profile）で絞ってから返すので、
-- 索引が一時的に古くても非公開のものは出ない。1つ前の Worker はこの表を知らず、そのまま動く。
-- @statement
CREATE TABLE IF NOT EXISTS search_documents (
 doc INTEGER PRIMARY KEY,
 kind TEXT NOT NULL CHECK(kind IN ('article','project')),
 item_id TEXT NOT NULL CHECK(length(item_id)=36),
 listed INTEGER NOT NULL CHECK(listed IN (0,1)),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
 vector_revision INTEGER,
 UNIQUE(kind,item_id)
);
-- @statement
CREATE VIRTUAL TABLE IF NOT EXISTS search_text USING fts5(title, body, tokenize='trigram');
-- @statement
CREATE TRIGGER IF NOT EXISTS search_article_insert AFTER INSERT ON content WHEN NEW.kind='article' AND NEW.is_sample=0 AND NEW.status='published' AND length(NEW.id)=36 BEGIN
 INSERT INTO search_documents(kind,item_id,listed,revision) VALUES('article',NEW.id,1,1)
  ON CONFLICT(kind,item_id) DO UPDATE SET listed=1,revision=revision+1;
 DELETE FROM search_text WHERE rowid=(SELECT doc FROM search_documents WHERE kind='article' AND item_id=NEW.id);
 INSERT INTO search_text(rowid,title,body) SELECT doc,NEW.title,NEW.summary||char(10)||NEW.tags_json||char(10)||NEW.body FROM search_documents WHERE kind='article' AND item_id=NEW.id;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS search_article_update AFTER UPDATE OF status,title,summary,body,tags_json,kind,is_sample ON content WHEN OLD.kind='article' OR NEW.kind='article' BEGIN
 DELETE FROM search_text WHERE rowid=(SELECT doc FROM search_documents WHERE kind='article' AND item_id=OLD.id);
 DELETE FROM search_documents WHERE kind='article' AND item_id=OLD.id AND vector_revision IS NULL
  AND NOT (NEW.kind='article' AND NEW.is_sample=0 AND NEW.status='published');
 UPDATE search_documents SET listed=0,revision=revision+1 WHERE kind='article' AND item_id=OLD.id
  AND NOT (NEW.kind='article' AND NEW.is_sample=0 AND NEW.status='published');
 INSERT INTO search_documents(kind,item_id,listed,revision) SELECT 'article',NEW.id,1,1
  WHERE NEW.kind='article' AND NEW.is_sample=0 AND NEW.status='published' AND length(NEW.id)=36
  ON CONFLICT(kind,item_id) DO UPDATE SET listed=1,revision=revision+1;
 INSERT INTO search_text(rowid,title,body) SELECT doc,NEW.title,NEW.summary||char(10)||NEW.tags_json||char(10)||NEW.body FROM search_documents
  WHERE kind='article' AND item_id=NEW.id AND listed=1 AND NEW.kind='article' AND NEW.is_sample=0 AND NEW.status='published';
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS search_article_delete AFTER DELETE ON content WHEN OLD.kind='article' BEGIN
 DELETE FROM search_text WHERE rowid=(SELECT doc FROM search_documents WHERE kind='article' AND item_id=OLD.id);
 DELETE FROM search_documents WHERE kind='article' AND item_id=OLD.id AND vector_revision IS NULL;
 UPDATE search_documents SET listed=0,revision=revision+1 WHERE kind='article' AND item_id=OLD.id;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS search_project_insert AFTER INSERT ON project_publications WHEN NEW.status='published' AND length(NEW.id)=36 BEGIN
 INSERT INTO search_documents(kind,item_id,listed,revision) VALUES('project',NEW.id,1,1)
  ON CONFLICT(kind,item_id) DO UPDATE SET listed=1,revision=revision+1;
 DELETE FROM search_text WHERE rowid=(SELECT doc FROM search_documents WHERE kind='project' AND item_id=NEW.id);
 INSERT INTO search_text(rowid,title,body) SELECT doc,NEW.title,NEW.description FROM search_documents WHERE kind='project' AND item_id=NEW.id;
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS search_project_update AFTER UPDATE OF status,title,description ON project_publications BEGIN
 DELETE FROM search_text WHERE rowid=(SELECT doc FROM search_documents WHERE kind='project' AND item_id=OLD.id);
 DELETE FROM search_documents WHERE kind='project' AND item_id=OLD.id AND vector_revision IS NULL AND NEW.status<>'published';
 UPDATE search_documents SET listed=0,revision=revision+1 WHERE kind='project' AND item_id=OLD.id AND NEW.status<>'published';
 INSERT INTO search_documents(kind,item_id,listed,revision) SELECT 'project',NEW.id,1,1
  WHERE NEW.status='published' AND length(NEW.id)=36
  ON CONFLICT(kind,item_id) DO UPDATE SET listed=1,revision=revision+1;
 INSERT INTO search_text(rowid,title,body) SELECT doc,NEW.title,NEW.description FROM search_documents
  WHERE kind='project' AND item_id=NEW.id AND listed=1 AND NEW.status='published';
END;
-- @statement
CREATE TRIGGER IF NOT EXISTS search_project_delete AFTER DELETE ON project_publications BEGIN
 DELETE FROM search_text WHERE rowid=(SELECT doc FROM search_documents WHERE kind='project' AND item_id=OLD.id);
 DELETE FROM search_documents WHERE kind='project' AND item_id=OLD.id AND vector_revision IS NULL;
 UPDATE search_documents SET listed=0,revision=revision+1 WHERE kind='project' AND item_id=OLD.id;
END;
-- @statement
INSERT OR IGNORE INTO search_documents(kind,item_id,listed,revision)
 SELECT 'article',id,1,1 FROM content WHERE kind='article' AND is_sample=0 AND status='published' AND length(id)=36;
-- @statement
INSERT OR IGNORE INTO search_documents(kind,item_id,listed,revision)
 SELECT 'project',id,1,1 FROM project_publications WHERE status='published' AND length(id)=36;
-- @statement
INSERT INTO search_text(rowid,title,body)
 SELECT d.doc,c.title,c.summary||char(10)||c.tags_json||char(10)||c.body FROM search_documents d JOIN content c ON c.id=d.item_id
 WHERE d.kind='article' AND d.listed=1 AND NOT EXISTS(SELECT 1 FROM search_text t WHERE t.rowid=d.doc);
-- @statement
INSERT INTO search_text(rowid,title,body)
 SELECT d.doc,r.title,r.description FROM search_documents d JOIN project_publications r ON r.id=d.item_id
 WHERE d.kind='project' AND d.listed=1 AND NOT EXISTS(SELECT 1 FROM search_text t WHERE t.rowid=d.doc);
