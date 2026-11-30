/**
 * 記事・作品のハイブリッド検索（2026-11-29 オーナー依頼）。
 *
 * - キーワード：D1 の FTS5（trigram）。日本語を分かち書きせずに部分一致で引ける。3文字以上の語は
 *   索引（MATCH）で、2文字以下の語は同じ表の上で instr() で絞る（公開分だけの小さな表なので走査で足りる）。
 * - 意味：Workers AI の多言語埋め込み（bge-m3）で問い合わせ文を1本だけ埋め込み、Vectorize で近いものを引く。
 *   問い合わせ文ごとの結果（id の並び）を Cache API に短く置く。時間切れ・失敗ならキーワードだけで返す。
 * - 2つの順位は RRF で混ぜ、最後に既存の公開判定（ArticlePublicationStore / ProjectStore）で絞って
 *   公開 DTO にする。索引が古くても、いま公開されていないものは出ない。
 *
 * 問い合わせ文はログ・計測・Issue に出さない（キャッシュの鍵も SHA-256 にする）。
 */
import { ArticlePublicationStore } from './publication';
import { ProjectStore } from './projects';
import { CardImageStore } from './card-images';
import { QuestionStore } from './questions';
import type { PublicSearchResult } from '../src/types';

export const SEARCH_MODEL = '@cf/baai/bge-m3';
export const SEARCH_DIMENSIONS = 1024;
/**
 * 画面の検索（/api/search）が意味検索のキャッシュの読み取りに待つ上限。新しい埋め込みは待たない。
 * 2026-11-30 の本番計測で、キャッシュの無い初回の埋め込み＋問い合わせは 245〜384ms かかり、待ちを 220ms・150ms と
 * 下げても一度も間に合わなかった（待った分だけ初回の p95 が延びた。#381）。そこで外れた初回は待たずにキーワードだけで返し、
 * 意味検索は裏で最後まで走らせてキャッシュする。画面が少し後に読み直して意味の結果を受け取る（src/community/Search.tsx）。
 * MCP は読み直さないので、budgetMs を渡して新しい埋め込みも待つ。
 */
export const SEMANTIC_BUDGET_MS = 150;
/**
 * bge-m3 の cosine 類似度は関係の有無で差が小さい（2026-11-29 の較正：関係あり 0.54〜0.58、
 * 関係なし 0.26〜0.46、無関係な問い合わせの最上位 0.34）。そこで「下限 0.45 以上」かつ
 * 「最上位から WINDOW 以内」だけを残す。件数が少なくても無関係なものを並べないため。
 * 2026-11-30 の本番の較正で 0.05 → 0.08：「あっさりした麺が食べたい」の麺の記事は 0.59〜0.51 に並び、
 * 0.05 では上の 2 件しか残らなかった（無関係な記事は 0.46 以下）。
 */
export const SEMANTIC_MIN_SCORE = 0.45;
export const SEMANTIC_WINDOW = 0.08;
const SEMANTIC_TOP_K = 20;
const KEYWORD_LIMIT = 40;
const RESULT_LIMIT = 20;
const CACHE_SECONDS = 600;
const CACHE_ORIGIN = 'https://search-cache.invalid';
const RRF_K = 60;

export type SearchKind = 'article' | 'project' | 'question';
export interface SearchHit {
  kind: SearchKind;
  id: string;
}
export interface SearchBindings {
  AI?: Ai;
  SEARCH_INDEX?: VectorizeIndex;
}
type EmbeddingResult = { data?: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTROL = /[\p{Cc}\p{Cf}]/gu;

/** NFKC・空白の正規化。1〜100文字だけを受け付ける（それ以外は null）。 */
export function normalizeSearchQuery(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 400) return null;
  const text = raw.normalize('NFKC').replace(CONTROL, ' ').replace(/\s+/gu, ' ').trim();
  const length = Array.from(text).length;
  return length >= 1 && length <= 100 ? text.toLocaleLowerCase('ja') : null;
}

const PREFIX: Record<SearchKind, string> = { article: 'a:', project: 'p:', question: 'q:' };
export const vectorId = (hit: SearchHit) => PREFIX[hit.kind] + hit.id;
export function hitFromVectorId(value: string): SearchHit | null {
  const kind = value.startsWith('a:')
    ? 'article'
    : value.startsWith('p:')
      ? 'project'
      : value.startsWith('q:')
        ? 'question'
        : null;
  const id = value.slice(2);
  return kind && UUID.test(id) ? { kind, id } : null;
}

/**
 * 空白の無い文（「環境構築でハマった」）は語全体では索引に当たらない。語全体で当たらないときに限って、漢字・カタカナの
 * ひと続きのうち 3 文字以上のもの（「環境構築」）を、弱い別の順位として足す。
 * ひらがなは助詞・活用で切れ目が決まらないので使わない（意味検索に任せる）。英字は分かち書きされるので使わない。
 */
export function keywordParts(query: string): string[] {
  const terms = new Set(query.split(' ').filter(Boolean));
  const parts = new Set<string>();
  for (const term of terms) {
    for (const run of term.match(/[\p{Script=Han}々]+|[\p{Script=Katakana}ー]+/gu) ?? [])
      if (Array.from(run).length >= 3 && !terms.has(run)) parts.add(run);
  }
  return [...parts].slice(0, 5);
}

/**
 * キーワード索引の行と、その対象。記事・作品は search_documents（rowid＝doc）、Q&A の質問は
 * search_qa_documents（rowid＝-doc。migration 0061）。どちらも公開中（listed=1）だけ。
 */
const DOCS = `(SELECT doc,kind,item_id FROM search_documents WHERE listed=1 UNION ALL SELECT -doc,kind,item_id FROM search_qa_documents WHERE listed=1)`;

/** キーワード：FTS5 の公開分の索引と、投稿者名の一致。D1 への往復は1回（batch）。 */
export async function keywordHits(
  db: D1Database,
  query: string,
): Promise<{ exact: SearchHit[]; parts: SearchHit[] }> {
  const terms = [...new Set(query.split(' ').filter(Boolean))].slice(0, 5);
  if (!terms.length) return { exact: [], parts: [] };
  const parts = keywordParts(query);
  const long = terms.filter((term) => Array.from(term).length >= 3);
  const short = terms.filter((term) => Array.from(term).length < 3);
  const shortSql = short
    .map(() => '(instr(lower(t.title),?)>0 OR instr(lower(t.body),?)>0)')
    .join(' AND ');
  const shortValues = short.flatMap((term) => [term, term]);
  const text = long.length
    ? db
        .prepare(
          `SELECT d.kind,d.item_id FROM search_text t JOIN ${DOCS} d ON d.doc=t.rowid WHERE search_text MATCH ?${shortSql ? ' AND ' + shortSql : ''} ORDER BY bm25(search_text,5.0,1.0) LIMIT ${KEYWORD_LIMIT}`,
        )
        .bind(long.map((term) => '"' + term.replaceAll('"', '""') + '"').join(' '), ...shortValues)
    : db
        .prepare(
          `SELECT d.kind,d.item_id FROM search_text t JOIN ${DOCS} d ON d.doc=t.rowid WHERE ${shortSql} ORDER BY (instr(lower(t.title),?)>0) DESC,d.doc DESC LIMIT ${KEYWORD_LIMIT}`,
        )
        .bind(...shortValues, short[0]);
  const author = db
    .prepare(
      `SELECT d.kind,d.item_id FROM search_documents d JOIN content c ON d.kind='article' AND c.id=d.item_id JOIN public_profiles p ON p.id=c.author_id WHERE d.listed=1 AND instr(lower(p.display_name),?)>0
       UNION ALL SELECT d.kind,d.item_id FROM search_documents d JOIN project_publications r ON d.kind='project' AND r.id=d.item_id JOIN public_profiles p ON p.id=r.public_profile_id WHERE d.listed=1 AND instr(lower(p.display_name),?)>0
       UNION ALL SELECT d.kind,d.item_id FROM search_qa_documents d JOIN questions q ON d.kind='question' AND q.id=d.item_id JOIN public_profiles p ON p.id=q.public_profile_id WHERE d.listed=1 AND instr(lower(p.display_name),?)>0 LIMIT 20`,
    )
    .bind(query, query, query);
  const partial = db
    .prepare(
      `SELECT d.kind,d.item_id FROM search_text t JOIN ${DOCS} d ON d.doc=t.rowid WHERE search_text MATCH ? ORDER BY bm25(search_text,5.0,1.0) LIMIT ${KEYWORD_LIMIT}`,
    )
    .bind(parts.map((part) => '"' + part.replaceAll('"', '""') + '"').join(' OR '));
  const [matched, authored, pieces] = await db.batch<{ kind: SearchKind; item_id: string }>(
    parts.length ? [text, author, partial] : [text, author],
  );
  return {
    exact: toHits([...matched.results, ...authored.results]),
    parts: toHits(pieces?.results ?? []),
  };
}

function toHits(rows: readonly { kind: SearchKind; item_id: string }[]): SearchHit[] {
  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  for (const row of rows) {
    const hit = { kind: row.kind, id: row.item_id };
    if (!Object.hasOwn(PREFIX, hit.kind) || !UUID.test(hit.id)) continue;
    const key = vectorId(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(hit);
  }
  return hits;
}

async function cacheKey(query: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(SEARCH_MODEL + '\n' + query),
  );
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return new Request(`${CACHE_ORIGIN}/semantic/v1/${hex}`);
}
function defaultCache(): Cache | null {
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;
  } catch {
    return null;
  }
}

/** 意味検索のキャッシュ（問い合わせ文ごとの id 列）。外れ・失敗・binding なしは null。 */
export async function cachedSemanticHits(
  bindings: SearchBindings,
  query: string,
  cache: Cache | null = defaultCache(),
): Promise<SearchHit[] | null> {
  if (!bindings.AI || !bindings.SEARCH_INDEX || !cache) return null;
  const cached = await cache.match(await cacheKey(query)).catch(() => undefined);
  if (!cached) return null;
  const ids = (await cached.json().catch(() => null)) as unknown;
  return Array.isArray(ids)
    ? ids.flatMap((id) => (typeof id === 'string' ? (hitFromVectorId(id) ?? []) : []))
    : null;
}

/** 意味検索：問い合わせ文の埋め込み1本と Vectorize の問い合わせ1回。結果の id 列を短くキャッシュする。 */
export async function freshSemanticHits(
  bindings: SearchBindings,
  query: string,
  cache: Cache | null = defaultCache(),
): Promise<SearchHit[] | null> {
  if (!bindings.AI || !bindings.SEARCH_INDEX) return null;
  const result = (await bindings.AI.run(SEARCH_MODEL, {
    text: [query],
  } as never)) as EmbeddingResult;
  const vector = Array.isArray(result?.data) ? (result.data[0] as unknown) : null;
  if (
    !Array.isArray(vector) ||
    vector.length !== SEARCH_DIMENSIONS ||
    !vector.every((v) => typeof v === 'number' && Number.isFinite(v))
  )
    return null;
  const found = await bindings.SEARCH_INDEX.query(vector as number[], {
    topK: SEMANTIC_TOP_K,
    returnValues: false,
    returnMetadata: 'none',
  });
  const top = found.matches.reduce(
    (best, match) => (typeof match.score === 'number' ? Math.max(best, match.score) : best),
    -Infinity,
  );
  const ids = found.matches
    .filter(
      (match) =>
        typeof match.score === 'number' &&
        match.score >= SEMANTIC_MIN_SCORE &&
        match.score >= top - SEMANTIC_WINDOW,
    )
    .map((match) => match.id)
    .filter((id) => hitFromVectorId(id) !== null);
  if (cache)
    await cache
      .put(
        await cacheKey(query),
        new Response(JSON.stringify(ids), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': `max-age=${CACHE_SECONDS}`,
          },
        }),
      )
      .catch(() => {});
  return ids.map((id) => hitFromVectorId(id)!);
}

/** Reciprocal Rank Fusion。両方に出たものが上に来る。 */
export function fuseRanks(lists: readonly (readonly SearchHit[])[]): SearchHit[] {
  const scores = new Map<string, { hit: SearchHit; score: number; first: number }>();
  let order = 0;
  for (const list of lists)
    list.forEach((hit, rank) => {
      const key = vectorId(hit);
      const entry = scores.get(key) ?? { hit, score: 0, first: order++ };
      entry.score += 1 / (RRF_K + rank + 1);
      scores.set(key, entry);
    });
  return [...scores.values()]
    .sort((a, b) => b.score - a.score || a.first - b.first)
    .map((entry) => entry.hit);
}

function withinBudget<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface SearchOptions {
  /**
   * キャッシュに無いとき、新しい埋め込みを待つ上限（MCP）。省くと待たない（画面。キャッシュに当たった分だけ使う）。
   */
  budgetMs?: number;
  cache?: Cache | null;
  /** 待たない・時間切れでも意味検索を最後まで走らせ、次の同じ問い合わせをキャッシュから返すため。 */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** 検索の本体。返すのは公開 DTO のカードだけ。 */
export async function searchPublic(
  db: D1Database,
  origin: string,
  bindings: SearchBindings,
  query: string,
  options: SearchOptions = {},
  clock: () => number = Date.now,
): Promise<PublicSearchResult> {
  const cache = options.cache === undefined ? defaultCache() : options.cache;
  const semantic = async () => {
    const cached = await withinBudget(
      cachedSemanticHits(bindings, query, cache),
      SEMANTIC_BUDGET_MS,
    );
    if (cached) return cached;
    const fresh = freshSemanticHits(bindings, query, cache).catch(() => null);
    options.waitUntil?.(fresh);
    return options.budgetMs ? withinBudget(fresh, options.budgetMs) : null;
  };
  const [keyword, meaning] = await Promise.all([keywordHits(db, query), semantic()]);
  // 語全体の一致・意味を混ぜる。語全体で何も当たらないときだけ、語の一部の一致を弱い3つ目の順位として足す
  // （当たっているのに一部でも引くと、関係の薄いものが増える）。意味と重なったものが上に来る。
  const parts = keyword.exact.length ? [] : keyword.parts;
  const ranked = fuseRanks([keyword.exact, meaning ?? [], parts].filter((list) => list.length));
  const articleIds = ranked.filter((hit) => hit.kind === 'article').map((hit) => hit.id);
  const projectIds = ranked.filter((hit) => hit.kind === 'project').map((hit) => hit.id);
  const questionIds = ranked.filter((hit) => hit.kind === 'question').map((hit) => hit.id);
  const [articles, projects, questions] = await Promise.all([
    new ArticlePublicationStore(db, origin, clock).readPublishedCards(
      articleIds.slice(0, RESULT_LIMIT),
    ),
    new ProjectStore(db, origin, clock).readPublishedCards(projectIds.slice(0, RESULT_LIMIT)),
    new QuestionStore(db, origin, [], clock).readPublishedCards(questionIds.slice(0, RESULT_LIMIT)),
  ]);
  if (articles.length || projects.length) {
    const paths = await new CardImageStore(db, origin, clock).readPublicPaths(
      articles.map((card) => card.entry.id),
      projects.map((card) => card.project.id),
    );
    for (const card of articles) {
      const image = paths.get(card.entry.id);
      if (image) card.entry = { ...card.entry, image };
    }
    for (const card of projects) {
      const image = paths.get(card.project.id);
      if (image) card.project = { ...card.project, image };
    }
  }
  return { articles, projects, questions, semantic: meaning !== null };
}
