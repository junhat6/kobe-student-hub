// 本文の SVG（src/shared/svg-figure.ts）の試験用の図。どれも試験のために作ったもので、
// 実在の会社・人の名前や文言は入れていない。680×440 ほどの説明図で、rect・text・path の矢印・
// tspan・transform・marker・グラデーションを使う。

/** 白い背景の rect を持ち、色が直書きの図（AI や作図ツールが出す形）。width・height も直書き。 */
export const FLOW_FIGURE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 440" width="640" height="414" font-family="sans-serif">
  <title>記事ができるまでの流れ</title>
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="#3b4a5c"/>
    </marker>
    <linearGradient id="band" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#e8f1ff"/>
      <stop offset="1" stop-color="#f6fbff"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="680" height="440" fill="#ffffff"/>
  <rect x="20" y="20" width="640" height="60" rx="10" fill="url(#band)" stroke="#9db7d9"/>
  <text x="340" y="58" text-anchor="middle" font-size="22" font-weight="bold" fill="#1d2a3a">記事ができるまで</text>
  <g transform="translate(40 120)">
    <rect width="160" height="80" rx="8" fill="#fff4d6" stroke="#d6a400" stroke-width="2"/>
    <text x="80" y="35" text-anchor="middle" font-size="18" fill="#3a2a00">メモ</text>
    <text x="80" y="60" text-anchor="middle" font-size="13" fill="#6b5500">気づいたことを書く</text>
  </g>
  <g transform="translate(260 120)">
    <rect width="160" height="80" rx="8" fill="#e3f6e8" stroke="#2f9e57" stroke-width="2"/>
    <text x="80" y="35" text-anchor="middle" font-size="18" fill="#0f3d1f">下書き</text>
    <text x="80" y="60" text-anchor="middle" font-size="13" fill="#1f6b3a">見出しと<tspan font-weight="bold">例</tspan>を足す</text>
  </g>
  <g transform="translate(480 120)">
    <rect width="160" height="80" rx="8" fill="#e6ecff" stroke="#3d5bd9" stroke-width="2"/>
    <text x="80" y="35" text-anchor="middle" font-size="18" fill="#13205c">公開</text>
    <text x="80" y="60" text-anchor="middle" font-size="13" fill="#2b3f99">読む人に届く</text>
  </g>
  <path d="M200,160 L258,160" stroke="#3b4a5c" stroke-width="2.5" fill="none" marker-end="url(#arrow)"/>
  <path d="M420,160 L478,160" stroke="#3b4a5c" stroke-width="2.5" fill="none" marker-end="url(#arrow)"/>
  <path d="M560,200 C560,300 120,300 120,210" stroke="#8a97a8" stroke-width="2" stroke-dasharray="6 4" fill="none" marker-end="url(#arrow)"/>
  <text x="340" y="292" text-anchor="middle" font-size="14" fill="#4a5868">感想をもらって、次のメモへ</text>
  <rect x="40" y="320" width="180" height="90" rx="8" fill="#f3f4f6" stroke="#c4cad3"/>
  <text x="130" y="350" text-anchor="middle" font-size="14" fill="#222">
    <tspan x="130" dy="0">1 日目</tspan>
    <tspan x="130" dy="22">メモを 3 つ</tspan>
  </text>
  <rect x="250" y="320" width="180" height="90" rx="8" fill="#f3f4f6" stroke="#c4cad3"/>
  <text x="340" y="350" text-anchor="middle" font-size="14" fill="#222">
    <tspan x="340" dy="0">2 日目</tspan>
    <tspan x="340" dy="22">下書きにまとめる</tspan>
  </text>
  <rect x="460" y="320" width="180" height="90" rx="8" fill="#f3f4f6" stroke="#c4cad3"/>
  <text x="550" y="350" text-anchor="middle" font-size="14" fill="#222">
    <tspan x="550" dy="0">3 日目</tspan>
    <tspan x="550" dy="22">読み直して公開</tspan>
  </text>
  <rect x="20" y="96" width="10" height="10" fill="#d6a400"/>
  <rect x="20" y="226" width="10" height="10" fill="#8a97a8"/>
  <text x="36" y="105" font-size="12" fill="#3a2a00">書きはじめ</text>
  <text x="36" y="235" font-size="12" fill="#4a5868">くり返し</text>
  <text x="20" y="312" font-size="13" font-weight="bold" fill="#1d2a3a">3 日の例</text>
  <text x="660" y="432" text-anchor="end" font-size="11" fill="#6b7480">図：記事用に作成</text>
</svg>`;

/** 背景を持たない図。文字は黒・currentColor で、地の色はページ任せ。width・height は無い。 */
export const BRANCH_FIGURE = `<svg viewBox="0 0 680 440" xmlns="http://www.w3.org/2000/svg">
  <title>ブランチを分けて試す</title>
  <desc>main から分けたブランチで試し、よければ戻す</desc>
  <defs>
    <marker id="tip" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M0 0 L10 5 L0 10 Z" fill="currentColor"/>
    </marker>
  </defs>
  <g stroke="currentColor" stroke-width="3" fill="none">
    <path d="M40 120 H640" marker-end="url(#tip)"/>
    <path d="M160 120 C200 120 200 280 260 280 H460 C520 280 520 120 560 120" stroke-dasharray="8 6" marker-end="url(#tip)"/>
  </g>
  <g font-size="16">
    <text x="40" y="100">main</text>
    <text x="270" y="310">試すブランチ</text>
    <text x="560" y="100" text-anchor="middle">戻す</text>
  </g>
  <g fill="currentColor">
    <circle cx="160" cy="120" r="9"/>
    <circle cx="300" cy="280" r="9"/>
    <circle cx="420" cy="280" r="9"/>
    <circle cx="560" cy="120" r="9"/>
  </g>
  <g font-size="13" style="fill:#000">
    <text x="300" y="250" text-anchor="middle">試す 1</text>
    <text x="420" y="250" text-anchor="middle">試す 2</text>
    <text x="160" y="150" text-anchor="middle">分ける</text>
    <text x="560" y="150" text-anchor="middle" transform="rotate(-4 560 150)">まとめる</text>
  </g>
  <rect x="40" y="350" width="600" height="60" rx="6" fill="none" stroke="#000" stroke-opacity="0.4"/>
  <text x="340" y="386" text-anchor="middle" font-size="15">うまくいかなければ、<tspan font-style="italic">ブランチごと</tspan>捨てればよい</text>
</svg>`;

/** 危ないものを全部混ぜた図。無害化の後には、rect と text だけが残る。 */
export const HOSTILE_FIGURE = `<?xml version="1.0"?>
<!DOCTYPE svg [ <!ENTITY x "<script>alert(1)</script>"> ]>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 50" onload="alert(1)" style="position:fixed;inset:0;width:100vw">
  <script>alert(1)</script>
  <style>rect{fill:url(https://example.com/x)}</style>
  <foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></div></foreignObject>
  <image href="https://example.com/track.png" width="10" height="10"/>
  <use href="https://example.com/sprite.svg#a"/>
  <use xlink:href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=#a"/>
  <a href="javascript:alert(1)"><text x="0" y="10">link</text></a>
  <animate attributeName="href" to="javascript:alert(1)"/>
  <set attributeName="onclick" to="alert(1)"/>
  <rect id="ok" x="1" y="1" width="10" height="10" onclick="alert(1)" onmouseover="alert(1)" fill="url(https://example.com/p.svg#g)" stroke="url('javascript:alert(1)')" class="danger" filter="url(#f)" mask="url(#m)"/>
  <rect x="20" y="1" width="10" height="10" style="fill: red; background-image: url(https://example.com/x); position: absolute" transform="translate(1 1) url(x)"/>
  <rect x="40" y="1" width="10" height="10" fill="u\\72l(https://example.com/x)" stroke="var(--x)"/>
  <text x="0" y="40" font-family="'Noto Sans JP', sans-serif">&x; &lt;b&gt; &#x3042;</text>
</svg>`;
