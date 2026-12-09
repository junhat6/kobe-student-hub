-- キーワード索引（search_text）から本文の SVG のタグ・属性を除く（DECISIONS 2026-12-09「本文の SVG」）。expand のみ。
-- trigger（0058）は SQL だけでは SVG を読めないので、本文をそのまま search_text に入れる。Worker
-- （worker/search-index.ts の cleanSearchText）が書き込みの後と 15 分ごとの cron で、revision が進んだ記事の行を、
-- 図を「text・title・desc の文字だけ」に置き換えた本文で入れ直し、その revision を text_revision に残す。
-- 既にある行は text_revision が NULL なので、同じ流れで順に作り直される。1つ前の Worker はこの列を知らず、そのまま動く。
-- @statement
ALTER TABLE search_documents ADD COLUMN text_revision INTEGER;
