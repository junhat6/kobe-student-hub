#!/usr/bin/env node
// 本番の /api/search の応答時間（G16 acceptance 4）。問い合わせは公開記事のタグ・題の頭だけ（＋引数で足す語）。
// 使い方: node scripts/loop/measure-search.mjs [回数=3] [足す語...]。1 周目＝初回（キャッシュなし）、2 周目以降＝繰り返し。
// 出すのは時間と件数だけ。検索語は出さない。
const ORIGIN = 'https://hub.junhat6.com';
const rounds = Number(process.argv[2] ?? 3);
const extra = process.argv.slice(3);
const list = await (await fetch(ORIGIN + '/api/articles')).json();
const words = new Set();
for (const c of list.cards) {
  for (const t of c.entry.tags) words.add(t);
  const head = c.entry.title.replace(/[「」『』、。！？!?:：\s].*$/u, '').slice(0, 12);
  if (head.length >= 2) words.add(head);
}
const queries = [...words].slice(0, 20).concat(extra);
const times = { cold: [], warm: [] };
let semantic = 0,
  total = 0,
  errors = 0;
for (let r = 0; r < rounds; r++)
  for (const q of queries) {
    const t0 = performance.now();
    const res = await fetch(ORIGIN + '/api/search?q=' + encodeURIComponent(q), {
      headers: { 'User-Agent': 'ksh-search-latency-check' },
    });
    const body = await res.json().catch(() => null);
    const ms = performance.now() - t0;
    if (res.status !== 200 || !body) {
      errors++;
      continue;
    }
    total++;
    if (body.semantic) semantic++;
    (r === 0 ? times.cold : times.warm).push(ms);
  }
const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length
    ? Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)])
    : null;
};
const all = [...times.cold, ...times.warm];
console.log(
  JSON.stringify({
    queries: queries.length,
    requests: total,
    errors,
    semanticAnswered: semantic,
    all: { n: all.length, p50: pct(all, 50), p95: pct(all, 95) },
    firstTime: { n: times.cold.length, p50: pct(times.cold, 50), p95: pct(times.cold, 95) },
    repeat: { n: times.warm.length, p50: pct(times.warm, 50), p95: pct(times.warm, 95) },
  }),
);
