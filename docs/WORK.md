# Current work

- 2026-12-03 集客・運用フェーズ（[GROWTH.md](loop/GROWTH.md)）。台帳 [growth.json](loop/growth.json) の items は 9/18 pass（G01・G03〜G06・G09・G11・G13・G16）。G14・G15・G17・G18 は独立検証は合格で、残りは本番での確認（#382〜#385、P2）。health の直近 ng は ops-log を参照。
- 本番：最新 tag `r2026.12.10.2`（2f0f2ab、夜便の続き）。内容：サイトのアイコンと manifest だけ X-Robots-Tag の noindex を外し、ホームの head は /icon-192.png を指す（Google 検索のアイコン用。robots.txt・sitemap・ページの noindex は変えない）。Markdown の部品を描画ごとに作り直さず、親が描画し直しても読み込んだ動画が閉じない（夜便の full CI を止めていた）。本番のヘッダと head を確かめ、Search Console に sitemap を再送信した。前便 r2026.12.10.1 は AI と話して書くのキャンバス。
- 待ち行列：P0 0・P1 0。open の loop:growth は P2（#331〜#334・#346・#347 は持ち主のループつき、#352〜#361 は育てる候補）。mcp-gap は #341・#343・#370・#345（garden）、#380（finish）。#386・#392 は置かない判断で閉じた。
- needs-human：なし。
- 次の焦点：G14・G15・G17・G18 の本番確認（finish）、measure の週次で G02・G12 を判定。
