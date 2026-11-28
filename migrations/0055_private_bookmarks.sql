-- Owner-only "read later" references (2026-11-29). Like reading history: references and the save
-- time only, no title or body snapshot, no public count. Deleted with the account.
CREATE TABLE private_bookmarks (
 owner_account_id TEXT NOT NULL REFERENCES private_accounts(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('article','project')),
 content_id TEXT NOT NULL CHECK(length(content_id) BETWEEN 1 AND 128),
 created_at_ms INTEGER NOT NULL CHECK(created_at_ms BETWEEN 0 AND 253402300799999),
 PRIMARY KEY(owner_account_id,kind,content_id)
);
CREATE INDEX private_bookmarks_recent ON private_bookmarks(owner_account_id,created_at_ms DESC,kind,content_id);
