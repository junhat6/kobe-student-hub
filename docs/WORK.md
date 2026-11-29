# Current work

- 2026-11-30 集客・運用フェーズ（[GROWTH.md](loop/GROWTH.md)）。台帳 [growth.json](loop/growth.json) の items は 5/17 pass（G03〜G06・G11）。G13 は独立検証合格で pass 扱い済み、G14・G15・G17 も独立検証は合格で、残りは本番での確認（finish）。G16（ハイブリッド検索）は独立検証 #369 待ち。health の直近 ng は ops-log を参照。
- 本番：最新 tag `r2026.11.30.1`（867b874）。サイトのアイコンのキツツキ化・db:local の修正（#374）を含む。main の未リリース：なし（docs のみ）。
- 待ち行列：P0 0・P1 3（#330 G01、#349 finish、#348 needs-human）。独立検証は #369 のみ open（#365・#367・#371 は合格で閉じた）。G02・G07〜G10・G12 は持ち主のループつき（#331〜#334・#346・#347、P2）。mcp-gap は #341・#343・#370・#345（garden が扱う）。
- needs-human：#348（Search Console の審査リクエスト）、#349（Codex で create_draft を 1 回）。
- 次の焦点：#369 の独立検証 → release。measure が 11/30 の週次で G02・G12 と `ksh_usage`（G01）を判定。
