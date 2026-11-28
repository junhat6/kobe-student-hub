-- リンクカードの OGP キャッシュ（DECISIONS 2026-11-29「Zenn 式の記法とリンクカード」）。
-- 追加だけ（expand）。1つ前の Worker はこの表を読まない。番号は並行中の 0055（コメント・ブックマーク）と
-- ぶつからないよう 0057 にした。
-- url_key は正規化した URL の SHA-256（16進 64 文字）。image は検査済みの PNG・JPEG・GIF・WebP（1MB まで）。
-- 学生の身元・セッションとは結び付けない。30 日更新の無い行は cron が消す。
CREATE TABLE IF NOT EXISTS link_previews (
  url_key TEXT PRIMARY KEY CHECK (length(url_key) = 64 AND url_key NOT GLOB '*[^0-9a-f]*'),
  url TEXT NOT NULL CHECK (length(url) <= 2048),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  title TEXT NOT NULL CHECK (length(title) <= 200),
  description TEXT NOT NULL CHECK (length(description) <= 300),
  site_name TEXT NOT NULL CHECK (length(site_name) <= 80),
  image BLOB CHECK (image IS NULL OR length(image) <= 1000000),
  image_type TEXT CHECK (image_type IS NULL OR image_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  fetched_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS link_previews_fetched ON link_previews (fetched_at_ms);
