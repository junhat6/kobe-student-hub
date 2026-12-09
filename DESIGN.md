# Kobe Student Hub — Design

## 基準と優先順位

PRDの「記事・作品から学生の知識・経験・活動に出会う」を優先する。Zennの情報構成や機能をそのまま複製しない。学生一覧を主役にせず、記事・作品から投稿者へ自然につなげる。

視覚参考: [awesome-design-md-jp / Zenn DESIGN.md](https://github.com/kzhrknt/awesome-design-md-jp/blob/main/design-md/zenn/DESIGN.md)。2026-11-03参照、対象blob `4e8af0341d989a921132a4e688889fe19edf7f6d`。実サイトから抽出された非公式資料であり、Zenn公式の仕様・提携ではない。ロゴ、固有のブランド名称、画像は流用しない。ライセンスは下記に収録。

記法の参考: [zenn-dev/zenn-editor](https://github.com/zenn-dev/zenn-editor)（MIT）の `packages/zenn-markdown-html`（`:::message`・`:::details`・コードのファイル名・URL 1 行のリンクカードの書き方）。2026-11-29参照、対象commit `2aca3e7425f3b34edd21282d7db37a0a0821fc00`。書き方を合わせただけで、コード・スタイル・画像は写していない（`src/shared/zenn-containers.ts`）。

Q&A の設計の参考: [apache/answer](https://github.com/apache/answer)（Apache-2.0）。質問・回答・質問者が選ぶベストアンサー（1つ、選び直せる）・回答への 1 人 1 票の上下・タグという形と、一覧（左に回答数・解決済みの印）と詳細（回答の左に投票）の並びを合わせた。2026-11-30参照、対象commit `9e6ca4a01d2462491323dbe04cd14ec34303e503`。コード・スタイル・画像・文言は写していない（`migrations/0061_questions.sql`・`worker/questions.ts`・`src/qa/`）。

## 色と文字

| 役割 | 値 | 用途 |
| --- | --- | --- |
| ブランドアクセント | `#3ea8ff` | アイコン、アクティブの線、ボタン背景 |
| 読める青 | `#076db3` | 小さいリンク、ホバー背景＋白文字 |
| 主文字 | `rgba(0,0,0,.82)` | 見出し、本文 |
| 補足文字 | `#596e7d` | 日付、説明、メタデータ |
| 白 | `#ffffff` | カード、ヘッダー |
| 面 | `#f1f5f9` | フィード背景 |
| 境界 | `#d6e3ed` | 入力欄、カード、区切り |

#3ea8ffと白は通常の小さい文字で十分なコントラストにならないため、青背景のボタンは濃い `#10283f` 文字を使う。hoverは `#076db3`＋白。リンクは濃い青。参照の見た目より可読性を優先する。

システムフォントを用い、外部フォントの通信を不要にする。`-apple-system, system-ui, Hiragino Kaku Gothic ProN, Hiragino Sans, Meiryo, sans-serif`。本文16px、行高1.8、字詰めなし。コード14px、`SFMono-Regular, Consolas, Menlo, monospace`。補足は原則12px以上。モバイルの検索入力も16px。

## レイアウトと操作

- 白いカード、12px角丸。入力とボタン8px角丸。線で区切り、影は控えめ。
- 余白は4、8、16、24、32、48pxを基本とする。
- PCは記事・作品の2列と補助サイドバー。スマホは1列、補助情報を減らす。
- 記事では想定読者・前提知識・読後にわかることを本文の前に置く。
- タイトル、タグ、投稿者、関連する記事・作品を明示的なリンクにする。
- 本文の長いコードは横スクロールに閉じ込め、画面全体をはみ出させない。
- 操作対象は44pxを目安に確保。キーボードfocus、本文へのスキップ、入力label、検索0件・読み込み失敗と再試行を用意。
- 未実装機能を動くように見せない。架空サンプルと開発中であることを常に伝える。
- 色だけで状態を伝えず、選択状態はaria-pressed等にも反映。motion削減設定に従う。

## 本文エディターの依存とライセンス

記事の本文欄は CodeMirror 6（#306、C25）。Markdown の文字列をそのまま編集し、開いただけで本文を書き換えない。書く画面を開いたときだけ読み込む別 chunk に置く。

- `@codemirror/state`・`view`・`commands`・`language`・`lang-markdown`（と、その依存の `lang-html`・`lang-css`・`lang-javascript`・`autocomplete`・`lint`）：MIT、Copyright (C) 2018-2021 by Marijn Haverbeke and others
- `@lezer/common`・`lr`・`highlight`・`markdown`・`html`・`css`・`javascript`、`style-mod`、`w3c-keyname`、`crelt`、`@marijn/find-cluster-break`：MIT、Copyright (C) Marijn Haverbeke and others
- MIT の本文は下の reference material の節と同じ（著作権者の行だけが異なる）。配布物の各パッケージの `LICENSE` も保持される。

## 会話のキャンバスの依存とライセンス

「AI と話して書く」のキャンバス（DECISIONS 2026-12-10）は React Flow（`@xyflow/react`）。キャンバスを開いたときだけ読み込む別 chunk に置く。

- `@xyflow/react`・`@xyflow/system`：MIT、Copyright (c) 2019-2025 webkid GmbH
- `zustand`：MIT、Copyright (c) 2019 Paul Henschel。`classcat`：MIT、Copyright © Jorge Bucaran。`use-sync-external-store`：MIT、Copyright (c) Meta Platforms, Inc. and affiliates
- `d3-zoom`・`d3-drag`・`d3-selection`・`d3-transition`・`d3-interpolate`・`d3-color`・`d3-dispatch`・`d3-timer`：ISC、Copyright 2010-2026 Mike Bostock。`d3-ease`：BSD-3-Clause、Copyright 2010-2026 Mike Bostock、Copyright 2001 Robert Penner
- 各パッケージの `LICENSE` は配布物に保持される。

## License for reference material

MIT License

Copyright (c) 2026 awesome-design-md-jp contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
