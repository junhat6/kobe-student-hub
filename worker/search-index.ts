/**
 * 意味検索の索引（Vectorize）を D1 の search_documents に合わせる。
 *
 * search_documents は migration 0058 の trigger が公開・更新・非公開・削除と同じ文の中で書く：
 * - listed=1 で vector_revision が revision と違う行 → 埋め込みを作り直して upsert する
 * - listed=0 の行 → Vectorize から消して、行も消す
 * 書き込みの後（waitUntil）と 15 分ごとの cron が呼ぶ。1回で扱う件数に上限を置き、残りは次の回に回す。
 * 既存の公開分も vector_revision が NULL なので、最初の数回でまとめて埋め込まれる（一度だけ）。
 * 埋め込む文は公開中の行（content / project_publications の status='published'）からだけ読む。下書きは読まない。
 * Vectorize に置くのは id（a:<uuid> / p:<uuid>）とベクトルだけで、本文・メタデータは置かない。
 */
import {
  SEARCH_DIMENSIONS,
  SEARCH_MODEL,
  vectorId,
  type SearchBindings,
  type SearchKind,
} from './search';
import { withSvgText } from '../src/shared/svg-figure';

const EMBED_BATCH = 16;
const REMOVE_BATCH = 100;
/** 1件の埋め込みに渡す文字数。費用と速さのため、題・概要・タグと本文の頭だけを使う。 */
export const EMBED_CHARS = 2000;

interface PendingRow {
  doc: number;
  kind: SearchKind;
  item_id: string;
  revision: number;
  listed: number;
}
interface TextRow {
  title: string | null;
  summary: string | null;
  tags_json: string | null;
  body: string | null;
}

function embeddingText(row: TextRow): string {
  let tags = '';
  try {
    const parsed = JSON.parse(row.tags_json ?? '[]') as unknown;
    if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === 'string').join(' ');
  } catch {
    tags = '';
  }
  // 本文に貼った SVG の図は、タグ・属性を除き、図の中の文字だけを埋め込む（DECISIONS 2026-12-09）。
  const body = typeof row.body === 'string' ? withSvgText(row.body) : row.body;
  return [row.title, row.summary, tags, body]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
    .slice(0, EMBED_CHARS);
}

async function publicText(db: D1Database, row: PendingRow): Promise<string | null> {
  const text =
    row.kind === 'question'
      ? await db
          .prepare(
            "SELECT title,NULL summary,tags_json,body FROM questions WHERE id=? AND status='published' AND public_profile_id IS NOT NULL",
          )
          .bind(row.item_id)
          .first<TextRow>()
      : row.kind === 'article'
        ? await db
            .prepare(
              "SELECT title,summary,tags_json,body FROM content WHERE id=? AND kind='article' AND is_sample=0 AND status='published'",
            )
            .bind(row.item_id)
            .first<TextRow>()
        : await db
            .prepare(
              "SELECT title,NULL summary,NULL tags_json,description body FROM project_publications WHERE id=? AND status='published'",
            )
            .bind(row.item_id)
            .first<TextRow>();
  if (!text) return null;
  const value = embeddingText(text);
  return value.trim() ? value : null;
}

export interface SearchSyncResult {
  embedded: number;
  removed: number;
  pending: boolean;
}

/**
 * 印の付いた行を消化する。binding が無い環境（preview・テスト）では何もしない。
 * 記事・作品（search_documents）と Q&A の質問（search_qa_documents、migration 0061）を順に見る。
 */
export async function syncSearchVectors(
  db: D1Database,
  bindings: SearchBindings,
): Promise<SearchSyncResult> {
  const total: SearchSyncResult = { embedded: 0, removed: 0, pending: false };
  try {
    total.pending = await cleanSearchText(db);
  } catch {
    // migration 0065 の前の DB など。キーワード索引は trigger が入れた本文のまま使える。
  }
  for (const table of TABLES) {
    const one = await syncTable(db, bindings, table);
    total.embedded += one.embedded;
    total.removed += one.removed;
    total.pending ||= one.pending;
  }
  return total;
}
const TABLES = ['search_documents', 'search_qa_documents'] as const;

/**
 * 1 回に入れ直す本文の量（UTF-8 のバイト数の合計）。図を解く CPU は本文の量に比例するので、
 * 本数でなく量で区切る（256KB の本文 1 本でも必ず進む）。Workers の CPU 中は時刻が進まないため時間では区切らない。
 */
export const TEXT_BYTES = 256 * 1024;
const TEXT_CANDIDATES = 64;

/**
 * キーワード索引（search_text）の記事の行から、本文に貼った SVG のタグ・属性を除く（migration 0065）。
 * trigger は本文をそのまま入れるので、revision が text_revision と違う記事の行を見て：
 * - 本文に「<svg」が無い行は、印だけ付ける（1 つの文）
 * - ある行は、図を「text・title・desc の文字」に置き換えた本文で入れ直す
 * 入れ直しは 1 つの batch（トランザクション）で、最初の文が「同じ doc・同じ記事・同じ revision・まだ公開中で、
 * 題・概要・タグ・本文が読んだときと同じ」ことを確かめて仮の印を付け、その印がある行だけを書き換える。
 * doc は消えた後に別の記事や作り直しで使い回されうるので、doc と revision だけでは確かめない（独立検証の指摘）。
 * 合わなければ何もせず、次の回が読み直す。戻り値は、まだ残りがあるか。
 */
export async function cleanSearchText(db: D1Database): Promise<boolean> {
  await db
    .prepare(
      `UPDATE search_documents SET text_revision=revision WHERE kind='article' AND listed=1 AND (text_revision IS NULL OR text_revision<>revision) AND NOT EXISTS(SELECT 1 FROM content c WHERE c.id=search_documents.item_id AND instr(lower(c.body),'<svg')>0)`,
    )
    .run();
  const candidates = await db
    .prepare(
      `SELECT d.doc,d.item_id,d.revision,length(CAST(c.body AS BLOB)) bytes FROM search_documents d JOIN content c ON c.id=d.item_id AND c.kind='article' AND c.is_sample=0 AND c.status='published' WHERE d.kind='article' AND d.listed=1 AND (d.text_revision IS NULL OR d.text_revision<>d.revision) ORDER BY d.doc LIMIT ${TEXT_CANDIDATES + 1}`,
    )
    .all<{ doc: number; item_id: string; revision: number; bytes: number }>();
  const chosen: typeof candidates.results = [];
  let bytes = 0;
  // 1 件多く読み、残りがあるかを知る（選ぶのは TEXT_CANDIDATES 件まで）。
  for (const row of candidates.results.slice(0, TEXT_CANDIDATES)) {
    if (chosen.length && bytes + row.bytes > TEXT_BYTES) break;
    chosen.push(row);
    bytes += row.bytes;
  }
  if (!chosen.length) return false;
  const statements: D1PreparedStatement[] = [];
  for (const row of chosen) {
    const c = await db
      .prepare(
        "SELECT title,summary,tags_json,body FROM content WHERE id=? AND kind='article' AND is_sample=0 AND status='published'",
      )
      .bind(row.item_id)
      .first<{ title: string; summary: string; tags_json: string; body: string }>();
    if (!c) continue;
    const staged = `EXISTS(SELECT 1 FROM search_documents WHERE doc=? AND text_revision=-1-revision)`;
    statements.push(
      db
        .prepare(
          `UPDATE search_documents SET text_revision=-1-revision WHERE doc=? AND item_id=? AND revision=? AND listed=1 AND kind='article' AND EXISTS(SELECT 1 FROM content c WHERE c.id=? AND c.kind='article' AND c.is_sample=0 AND c.status='published' AND c.title=? AND c.summary=? AND c.tags_json=? AND c.body=?)`,
        )
        .bind(
          row.doc,
          row.item_id,
          row.revision,
          row.item_id,
          c.title,
          c.summary,
          c.tags_json,
          c.body,
        ),
      db.prepare(`DELETE FROM search_text WHERE rowid=? AND ${staged}`).bind(row.doc, row.doc),
      db
        .prepare(`INSERT INTO search_text(rowid,title,body) SELECT ?,?,? WHERE ${staged}`)
        .bind(
          row.doc,
          c.title,
          c.summary + '\n' + c.tags_json + '\n' + withSvgText(c.body),
          row.doc,
        ),
      db
        .prepare(
          `UPDATE search_documents SET text_revision=revision WHERE doc=? AND text_revision=-1-revision`,
        )
        .bind(row.doc),
    );
  }
  if (statements.length) await db.batch(statements);
  return candidates.results.length > chosen.length;
}

async function syncTable(
  db: D1Database,
  bindings: SearchBindings,
  table: (typeof TABLES)[number],
): Promise<SearchSyncResult> {
  const result: SearchSyncResult = { embedded: 0, removed: 0, pending: false };
  const { AI: ai, SEARCH_INDEX: index } = bindings;
  if (!ai || !index) return result;

  const removals = await db
    .prepare(
      `SELECT doc,kind,item_id,revision,listed FROM ${table} WHERE listed=0 ORDER BY doc LIMIT ${REMOVE_BATCH}`,
    )
    .all<PendingRow>();
  if (removals.results.length) {
    await index.deleteByIds(
      removals.results.map((row) => vectorId({ kind: row.kind, id: row.item_id })),
    );
    await db.batch(
      removals.results.map((row) =>
        db
          .prepare(`DELETE FROM ${table} WHERE doc=? AND listed=0 AND revision=?`)
          .bind(row.doc, row.revision),
      ),
    );
    result.removed = removals.results.length;
  }

  const pending = await db
    .prepare(
      `SELECT doc,kind,item_id,revision,listed FROM ${table} WHERE listed=1 AND (vector_revision IS NULL OR vector_revision<>revision) ORDER BY doc LIMIT ${EMBED_BATCH + 1}`,
    )
    .all<PendingRow>();
  result.pending = pending.results.length > EMBED_BATCH || removals.results.length === REMOVE_BATCH;
  const rows = pending.results.slice(0, EMBED_BATCH);
  if (!rows.length) return result;
  const texts = await Promise.all(rows.map((row) => publicText(db, row)));
  const ready = rows.flatMap((row, i) => (texts[i] ? [{ row, text: texts[i]! }] : []));
  if (!ready.length) return result;

  const output = (await ai.run(SEARCH_MODEL, {
    text: ready.map((item) => item.text),
  } as never)) as { data?: unknown };
  const vectors = Array.isArray(output?.data) ? (output.data as unknown[]) : [];
  if (vectors.length !== ready.length) return result;
  const upserts: VectorizeVector[] = [];
  const embedded: typeof ready = [];
  ready.forEach((item, i) => {
    const values = vectors[i];
    if (
      Array.isArray(values) &&
      values.length === SEARCH_DIMENSIONS &&
      values.every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      upserts.push({ id: vectorId({ kind: item.row.kind, id: item.row.item_id }), values });
      embedded.push(item);
    }
  });
  if (!upserts.length) return result;
  await index.upsert(upserts);
  const marks = await db.batch(
    embedded.map(({ row }) =>
      db
        .prepare(`UPDATE ${table} SET vector_revision=? WHERE doc=? AND revision=? AND listed=1`)
        .bind(row.revision, row.doc, row.revision),
    ),
  );
  // 埋め込んでいる間に非公開・削除になったもの：行が消えていれば（一度も埋め込まれていなかった印）
  // いま入れたベクトルを消す。listed=0 で残っていれば次の回が消す。改稿で revision が進んだなら次の回が作り直す。
  const raced = embedded.filter((_, i) => (marks[i]?.meta?.changes ?? 0) === 0);
  if (raced.length) {
    const still = await db.batch<{ n: number }>(
      raced.map(({ row }) =>
        db
          .prepare(`SELECT COUNT(*) n FROM ${table} WHERE kind=? AND item_id=?`)
          .bind(row.kind, row.item_id),
      ),
    );
    const gone = raced.filter((_, i) => (still[i]?.results[0]?.n ?? 0) === 0);
    if (gone.length)
      await index.deleteByIds(gone.map(({ row }) => vectorId({ kind: row.kind, id: row.item_id })));
  }
  result.embedded = embedded.length - raced.length;
  return result;
}

/** 印が残る間は続けて消化する（cron 用。1回の呼び出しで最大 rounds 回）。 */
export async function drainSearchVectors(
  db: D1Database,
  bindings: SearchBindings,
  rounds = 4,
): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    const done = await syncSearchVectors(db, bindings);
    if (!done.pending) return;
  }
}
