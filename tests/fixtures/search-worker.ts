import { handleSearch } from '../../worker/search-http';
import { syncSearchVectors } from '../../worker/search-index';
import type { SearchBindings } from '../../worker/search';

// Test-only fake Workers AI and Vectorize. The "embedding" puts words of one topic on one axis, so
// a query and an article that share no word can still be near (the case semantic search exists for).
const TOPICS = [
  ['docker', '環境構築', 'コンテナ', 'セットアップ', 'ハマ', 'エラー', 'インストール'],
  ['unity', 'ゲーム', 'c#'],
  ['デザイン', 'figma', '配色'],
];
const ORIGIN = 'https://app.example.invalid';
const vectors = new Map<string, number[]>();
const calls = { embed: 0, texts: [] as string[] };
let mode: 'ok' | 'slow' | 'fail' = 'ok';

function embed(text: string): number[] {
  const lower = text.toLowerCase();
  const v = new Array(1024).fill(0);
  TOPICS.forEach((words, axis) => {
    for (const word of words) if (lower.includes(word)) v[axis] += 1;
  });
  v[1023] = 0.05;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}
const ai = {
  async run(_model: string, input: { text: string[] }) {
    calls.embed++;
    calls.texts.push(...input.text);
    if (mode === 'fail') throw new Error('synthetic AI failure');
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 600));
    return { shape: [input.text.length, 1024], data: input.text.map(embed) };
  },
} as unknown as Ai;
const index = {
  async upsert(items: { id: string; values: number[] }[]) {
    for (const item of items) vectors.set(item.id, item.values);
    return { mutationId: 'm' };
  },
  async deleteByIds(ids: string[]) {
    for (const id of ids) vectors.delete(id);
    return { mutationId: 'm' };
  },
  async query(vector: number[], options: { topK: number }) {
    const matches = [...vectors].map(([id, values]) => ({
      id,
      score: values.reduce((sum, x, i) => sum + x * vector[i], 0),
    }));
    matches.sort((a, b) => b.score - a.score);
    return { count: matches.length, matches: matches.slice(0, options.topK) };
  },
} as unknown as VectorizeIndex;

export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const url = new URL(request.url);
    const bindings: SearchBindings = { AI: ai, SEARCH_INDEX: index };
    if (url.pathname === '/fixture/mode') {
      mode = (url.searchParams.get('mode') as typeof mode) ?? 'ok';
      return Response.json({ mode });
    }
    if (url.pathname === '/fixture/sync')
      return Response.json(await syncSearchVectors(env.DB, bindings));
    if (url.pathname === '/fixture/state')
      return Response.json({
        vectors: [...vectors.keys()].sort(),
        embed: calls.embed,
        texts: calls.texts,
      });
    if (url.pathname === '/fixture/no-bindings')
      return (await handleSearch(
        new Request(ORIGIN + '/api/search' + url.search),
        env.DB,
        ORIGIN,
        {},
      ))!;
    const response = await handleSearch(request, env.DB, ORIGIN, bindings, () => {});
    return response ?? new Response('not found', { status: 404 });
  },
};
