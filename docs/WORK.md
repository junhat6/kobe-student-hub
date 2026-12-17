# Current work

- 2026-12-03 集客・運用フェーズ（[GROWTH.md](loop/GROWTH.md)）。台帳 [growth.json](loop/growth.json) の items は 9/18 pass（G01・G03〜G06・G09・G11・G13・G16）。G14・G15・G17・G18 は独立検証は合格で、残りは本番での確認（#382〜#385、P2）。health の直近 ng は ops-log を参照。
- 本番：最新 tag `r2026.12.17.3`（3eaa618、オーナーの「今すぐ出していいよ」で臨時便。edc07a3 も同乗）。内容：自分の AI でも書くセッションを続ける（[DECISIONS](DECISIONS.md) 2026-12-17。MCP の `wait_for_writing_request`・`list_writing_sessions`・`add_writing_turn` の `request_id`、画面の札「Hub の AI／自分の AI 待ち受け中／切れています」、切れている間は再開の 1 行とコピー、頼みは消えず「Hub の AI に頼む」で回せる、待ち受けは 1 人 3 つまで・切断と取り消しで止まる、migration 0068）。R2 は Codex の独立検証 3 回目で条件つき合格（must-fix なし、should-fix は 3eaa618 で対応）。本番で AI 記者の下書きに本物の Claude Code を鍵の口（CLI の wait / chat --request）でつなぎ、待ち受け中→画面から頼む→記事に提案→閉じる→41 秒で「切れています」と再開の 1 行→切れている間の頼みが残る→1 行で再開して答える、と既存の Hub の AI の 1 往復を通し、試しの下書きは消した。
- 待ち行列：P0 0・P1 0。open の loop:growth は P2（#331〜#334・#346・#347 は持ち主のループつき、#352〜#361 は育てる候補）。mcp-gap は #341・#343・#370・#345（garden）、#380（finish）。#386・#392 は置かない判断で閉じた。
- needs-human：なし。
- 次の焦点：G14・G15・G17・G18 の本番確認（finish）、measure の週次で G02・G12 を判定。
