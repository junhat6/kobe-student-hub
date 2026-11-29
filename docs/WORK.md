# Current work

- 2026-11-29 集客・運用フェーズ（[GROWTH.md](loop/GROWTH.md)）。台帳 [growth.json](loop/growth.json) の items は 5/16 pass（G03〜G06・G11）。G13〜G16（Zenn 記法とリンクカード・コメント・ブックマーク・ハイブリッド検索、いずれも R2）は実装済みで独立検証待ち。health の直近 ng なし（ops-log 14:16 JST）。`ksh_usage` は 0 行のまま（measure が判定）。
- 本番：最新 tag `r2026.11.29.2`（700cb64、朝便の 2 本目。Zenn 式の記法とリンクカード G13・migration 0057。独立検証 #365 合格）。main の未リリース commit はコメント・ブックマーク・検索（G14〜G16）を含む。ブックマーク（#371）の独立検証が済むまで昇格しない（コメント #367・検索 #369 は合格済みだが、migration の都合でブックマークの後ろ）。
- 待ち行列：P0 0・P1 8（独立検証 #365・#367・#369・#371、#330 G01、#247/#349 finish の確認、#348 needs-human、#351・#362 機能）。G02・G07〜G10・G12 は持ち主のループつき（#331〜#334・#346・#347、P2）。
- needs-human：#348（Search Console の審査リクエスト）、#349（Codex で create_draft を 1 回）。
- 次の焦点：R2 の独立検証 4 件（#365・#367・#369・#371）→ release。measure が 11/29 朝に ksh_usage、11/30 の週次で G02・G12。
