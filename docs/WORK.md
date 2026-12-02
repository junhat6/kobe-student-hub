# Current work

- 2026-11-30 集客・運用フェーズ（[GROWTH.md](loop/GROWTH.md)）。台帳 [growth.json](loop/growth.json) の items は 5/17 pass（G03〜G06・G11）。G13 は独立検証合格で pass 扱い済み、G14・G15・G17 も独立検証は合格で、残りは本番での確認（finish）。G16（ハイブリッド検索）は本番の較正（6e50a2d）を入れ、本番での再計測待ち。G18（Q&A、#378）は独立検証 #379 合格で main に入った。health の直近 ng は ops-log を参照。
- 本番：最新 tag `r2026.12.02.1`（1b16d2f、CI の安定化のみ）。前便 r2026.12.01.2（0a554af）の内容：今週のお題・書き出しテンプレート・公開直後のお祝い・いいねのお知らせ・招待の登録前プレビューを含む。
- 待ち行列：P0 0・P1 3（#330 G01、#349 finish、#348 needs-human）。独立検証の open は無し（#369 合格で閉じた）。G14・G15・G17・G18 の本番確認は #382〜#385、G16 の p95 は #381（P2）。G02・G07〜G10・G12 は持ち主のループつき（#331〜#334・#346・#347）。mcp-gap は #341・#343・#370・#345（garden）、#380（finish）。
- needs-human：#348（Search Console の審査リクエスト）、#349（Codex で create_draft を 1 回）。
- 次の焦点：20:00 便で G16 の較正と Q&A（0061）を出し、本番で検索の再計測・3 例と /questions を確かめる。measure が 11/30 の週次で G02・G12 と `ksh_usage`（G01）を判定。
