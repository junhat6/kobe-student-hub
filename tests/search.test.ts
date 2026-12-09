import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { workerModules } from './helpers/worker-modules';
import { applyFixtureMigrations } from './helpers/migrations';
import type { PublicSearchResult } from '../src/types';
import { fuseRanks, keywordParts, normalizeSearchQuery } from '../worker/search';
import { FLOW_FIGURE } from './fixtures/svg-figures';
import { cleanSearchText } from '../worker/search-index';

// 2026-11-29 意味検索：公開中の記事・作品だけが索引に入り、非公開・削除で消え、意味検索が落ちても返ること。
const O = 'https://app.example.invalid';
const NOW = 1800000000000;
let mf: Miniflare;
let db: D1Database;
const id = () => crypto.randomUUID();
const ids = {
  docker: id(),
  unity: id(),
  hidden: id(),
  sample: id(),
  project: id(),
  privateAuthor: id(),
};

async function article(
  contentId: string,
  title: string,
  body: string,
  options: { status?: string; sample?: number; tags?: string[] } = {},
) {
  const tags = JSON.stringify(options.tags ?? []);
  if (options.sample) {
    await db
      .prepare(
        "INSERT INTO content(id,kind,title,summary,body,tags_json,author_id,audience,prerequisite,outcome,updated_at,minutes,related_ids_json,status,is_sample) VALUES(?,'article',?,'',?,?,'search-author','','','','2027-01-15',5,'[]','published',1)",
      )
      .bind(contentId, title, body, tags)
      .run();
    return;
  }
  // 本番と同じ経路：下書き → article_publications の trigger が content を作る。
  const draft = id();
  await db
    .prepare(
      "INSERT INTO private_article_drafts(id,owner_account_id,title,body,version,updated_at_ms) VALUES(?,'account-a',?,?,1,0)",
    )
    .bind(draft, title, body)
    .run();
  await db
    .prepare(
      "INSERT INTO article_publications(content_id,owner_account_id,draft_id,public_profile_id,source_version,summary,tags_json,audience,prerequisite,outcome,minutes,published_at_ms) VALUES(?,'account-a',?,'search-author',1,'',?,'','','',5,?)",
    )
    .bind(contentId, draft, tags, NOW)
    .run();
  if (options.status)
    await db
      .prepare('UPDATE content SET status=? WHERE id=?')
      .bind(options.status, contentId)
      .run();
}
async function search(q: string, path = '/api/search?q=' + encodeURIComponent(q)) {
  const response = await mf.dispatchFetch(O + path);
  return { status: response.status, body: (await response.json()) as PublicSearchResult };
}
/** 画面と同じく、初回（キャッシュなし）はキーワードだけで返り、裏で作った意味の結果を読み直しで受け取る。 */
async function searchSettled(q: string) {
  const first = await search(q);
  for (let i = 0; i < 40; i++) {
    const again = await search(q);
    if (again.body.semantic) return { first, again };
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('semantic result never arrived');
}
const titles = (r: PublicSearchResult) => [
  ...r.articles.map((c) => c.entry.title),
  ...r.projects.map((c) => c.project.title),
];
const sync = async () => (await mf.dispatchFetch(O + '/fixture/sync')).json();
const state = async () =>
  (await (await mf.dispatchFetch(O + '/fixture/state')).json()) as {
    vectors: string[];
    embed: number;
    texts: string[];
  };
const mode = (m: string) => mf.dispatchFetch(O + '/fixture/mode?mode=' + m);

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules('.worker/search-test.js'),
      compatibilityDate: '2026-11-03',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
    }),
  );
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  await applyFixtureMigrations(db);
  await db
    .prepare(
      "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES('account-a','subject-a','a@st.kobedenshi.ac.jp','active',0)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES('search-author','検索太郎','','','','検',0)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES('account-a','search-author')",
    )
    .run();
  await article(
    ids.docker,
    'Docker のビルドが通らないときの直し方',
    'コンテナを立ち上げるとエラーが出た。原因はポートの重複だった。',
    { tags: ['Docker'] },
  );
  await article(ids.unity, 'Unity で2Dゲームを作った', 'C# のスクリプトで敵の動きを書いた。');
  await article(ids.hidden, '非公開の Docker メモ', 'コンテナの下書き的なメモ', {
    status: 'hidden',
  });
  await article(ids.sample, 'サンプルの Docker 記事', 'コンテナ', { sample: 1 });
  // 索引が古い場合の再現：非公開の記事を指す行が索引に残っていても、公開判定で落ちて結果に出ない。
  await article(ids.privateAuthor, 'Docker 入門の記録', 'コンテナの基本', { status: 'hidden' });
  await db
    .prepare("INSERT INTO search_documents(kind,item_id,listed,revision) VALUES('article',?,1,1)")
    .bind(ids.privateAuthor)
    .run();
  await db
    .prepare(
      "INSERT INTO search_text(rowid,title,body) SELECT doc,'Docker 入門の記録','コンテナの基本' FROM search_documents WHERE item_id=?",
    )
    .bind(ids.privateAuthor)
    .run();
  await db
    .prepare(
      "INSERT INTO project_publications(id,owner_account_id,draft_id,public_profile_id,source_version,title,description,github_url,demo_url,published_at_ms,status) VALUES(?,'account-a',NULL,'search-author',1,'配色を選ぶツール','Figma の色をそろえるためのツール','','',?,'published')",
    )
    .bind(ids.project, NOW)
    .run();
}, 60000);
afterAll(() => mf?.dispose());

describe('search index contents', () => {
  it('indexes only published, non-sample articles and published projects', async () => {
    const rows = await db
      .prepare('SELECT kind,item_id,listed FROM search_documents ORDER BY doc')
      .all<{ kind: string; item_id: string; listed: number }>();
    const indexed = rows.results.map((r) => r.item_id);
    expect(indexed).toEqual(
      expect.arrayContaining([ids.docker, ids.unity, ids.privateAuthor, ids.project]),
    );
    expect(indexed).not.toContain(ids.hidden);
    expect(indexed).not.toContain(ids.sample);
    const text = await db.prepare('SELECT count(*) n FROM search_text').first<{ n: number }>();
    expect(text?.n).toBe(4);
    // 下書きの表は索引の trigger の対象にない
    const drafts = await db
      .prepare(
        "SELECT count(*) n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'search_%' AND (tbl_name LIKE '%draft%')",
      )
      .first<{ n: number }>();
    expect(drafts?.n).toBe(0);
  });

  it('embeds pending public items once, from public rows only', async () => {
    await sync();
    const s = await state();
    expect(s.vectors).toEqual(['a:' + ids.docker, 'a:' + ids.unity, 'p:' + ids.project].sort());
    // 索引に古い行が残っていても、埋め込む文は公開中の行からしか読まないので、非公開の記事は埋め込まれない。
    expect(s.texts.join('\n')).not.toContain('コンテナの基本');
    expect(s.texts.join('\n')).not.toContain('非公開の Docker メモ');
    const before = s.embed;
    await sync();
    expect((await state()).embed).toBe(before);
  });
});

describe('GET /api/search', () => {
  it('finds articles by 2-character and longer keywords, and by author name', async () => {
    expect(titles((await search('docker')).body)).toContain(
      'Docker のビルドが通らないときの直し方',
    );
    expect(titles((await search('ゲーム')).body)).toEqual(['Unity で2Dゲームを作った']);
    expect(titles((await search('ポートの重複')).body)).toEqual([
      'Docker のビルドが通らないときの直し方',
    ]);
    expect(titles((await search('検索太郎')).body)).toEqual(
      expect.arrayContaining(['Unity で2Dゲームを作った', '配色を選ぶツール']),
    );
  });

  it('finds by meaning when no word matches', async () => {
    const started = Date.now();
    const { first, again } = await searchSettled('環境構築でハマった');
    // 初回はキャッシュが無いので新しい埋め込みを待たずに返す（#381）。
    expect(first.status).toBe(200);
    expect(first.body.semantic).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
    const { status, body } = again;
    expect(status).toBe(200);
    expect(body.semantic).toBe(true);
    expect(titles(body)[0]).toBe('Docker のビルドが通らないときの直し方');
    expect(titles(body)).not.toContain('Unity で2Dゲームを作った');
  });

  it('never returns hidden, sample, or non-public-author items even if the index has them', async () => {
    const all = titles((await search('docker')).body).concat(
      titles((await search('コンテナ')).body),
    );
    expect(all).not.toContain('非公開の Docker メモ');
    expect(all).not.toContain('サンプルの Docker 記事');
    expect(all).not.toContain('Docker 入門の記録');
  });

  it('removes an article from both indexes when it stops being public, and re-adds it', async () => {
    await db.prepare("UPDATE content SET status='hidden' WHERE id=?").bind(ids.docker).run();
    expect(titles((await search('ポートの重複')).body)).toEqual([]);
    expect(titles((await searchSettled('環境構築で困った')).again.body)).not.toContain(
      'Docker のビルドが通らないときの直し方',
    );
    await sync();
    expect((await state()).vectors).not.toContain('a:' + ids.docker);
    const row = await db
      .prepare('SELECT count(*) n FROM search_documents WHERE item_id=?')
      .bind(ids.docker)
      .first<{ n: number }>();
    expect(row?.n).toBe(0);

    await db.prepare("UPDATE content SET status='published' WHERE id=?").bind(ids.docker).run();
    expect(titles((await search('ポートの重複')).body)).toHaveLength(1);
    await sync();
    expect((await state()).vectors).toContain('a:' + ids.docker);
  });

  it('re-embeds after a public revision and removes deleted projects', async () => {
    await db
      .prepare("UPDATE content SET body='ネットワーク設定の見直しで直った' WHERE id=?")
      .bind(ids.unity)
      .run();
    expect(titles((await search('ネットワーク設定')).body)).toEqual(['Unity で2Dゲームを作った']);
    const before = (await state()).texts.length;
    await sync();
    const after = (await state()).texts.slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]).toContain('ネットワーク設定の見直し');

    await db
      .prepare("UPDATE project_publications SET status='deleted' WHERE id=?")
      .bind(ids.project)
      .run();
    expect(titles((await search('配色')).body)).toEqual([]);
    await sync();
    expect((await state()).vectors).not.toContain('p:' + ids.project);
  });

  it('answers with keyword results when semantic search is slow, failing, or unbound', async () => {
    await mode('slow');
    const started = Date.now();
    const slow = await search('コンテナ ポート');
    expect(Date.now() - started).toBeLessThan(550);
    expect(slow.body.semantic).toBe(false);
    expect(titles(slow.body)).toContain('Docker のビルドが通らないときの直し方');
    await mode('fail');
    const failed = await search('コンテナ 重複');
    expect(failed.status).toBe(200);
    expect(failed.body.semantic).toBe(false);
    expect(titles(failed.body)).toContain('Docker のビルドが通らないときの直し方');
    await mode('ok');
    const unbound = await mf.dispatchFetch(
      O + '/fixture/no-bindings?q=' + encodeURIComponent('ゲーム'),
    );
    const body = (await unbound.json()) as PublicSearchResult;
    expect(body.semantic).toBe(false);
    expect(titles(body)).toEqual(['Unity で2Dゲームを作った']);
  });

  it('accepts only q, within bounds, with GET', async () => {
    expect((await search('', '/api/search?q=')).status).toBe(400);
    expect((await search('', '/api/search')).status).toBe(400);
    expect((await search('', '/api/search?q=a&type=article')).status).toBe(400);
    expect((await search('', '/api/search?q=' + 'あ'.repeat(101))).status).toBe(400);
    const post = await mf.dispatchFetch(O + '/api/search?q=docker', { method: 'POST' });
    expect(post.status).toBe(405);
    const ok = await mf.dispatchFetch(O + '/api/search?q=%22docker%22%20OR%20*');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('helpers', () => {
  it('normalizes width and spacing', () => {
    expect(normalizeSearchQuery('  ＤＯＣＫＥＲ　環境 ')).toBe('docker 環境');
    expect(normalizeSearchQuery('\u0000')).toBeNull();
  });
  it('splits unspaced sentences into kanji and katakana runs of 3 or more', () => {
    expect(keywordParts('環境構築でハマった')).toEqual(['環境構築']);
    expect(keywordParts('インターンの体験談')).toEqual(['インターン', '体験談']);
    expect(keywordParts('あっさりした麺が食べたい')).toEqual([]);
    expect(keywordParts('docker')).toEqual([]);
    expect(keywordParts('next.js w1-abc-def')).toEqual([]);
    expect(keywordParts('wslの環境構築 docker')).toEqual(['環境構築']);
  });
  it('fuses rankings so items found by both lead', () => {
    const a = { kind: 'article' as const, id: '1' };
    const b = { kind: 'article' as const, id: '2' };
    const c = { kind: 'project' as const, id: '3' };
    expect(
      fuseRanks([
        [a, b],
        [b, c],
      ]).map((h) => h.id),
    ).toEqual(['2', '1', '3']);
  });
});

// Q&A（DECISIONS 2026-11-30）：公開中の質問も同じ検索に入る（別の表・負の rowid）。下書き・隠したものは出ない。
describe('questions in search', () => {
  const question = id();
  const asked = async (status: string) => {
    await db
      .prepare(
        'UPDATE questions SET status=?,status_changed_at_ms=status_changed_at_ms+1 WHERE id=?',
      )
      .bind(status, question)
      .run();
  };
  it('finds a published question by keyword and meaning, and drops it when hidden', async () => {
    await db
      .prepare(
        "INSERT INTO questions(id,owner_account_id,title,body,tags_json,status,version,created_at_ms,updated_at_ms,status_changed_at_ms) VALUES(?,'account-a','セットアップの質問','WSL で npm が止まる','[\"WSL\"]','draft',1,?,?,?)",
      )
      .bind(question, NOW, NOW, NOW)
      .run();
    expect((await search('npm が止まる')).body.questions ?? []).toEqual([]);
    await db
      .prepare(
        "UPDATE questions SET status='published',public_profile_id='search-author',published_at_ms=? WHERE id=?",
      )
      .bind(NOW, question)
      .run();
    const keyword = (await search('npm が止まる')).body;
    expect(keyword.questions?.map((q) => q.title)).toEqual(['セットアップの質問']);
    await sync();
    expect((await state()).vectors).toContain('q:' + question);
    const meaning = (await searchSettled('インストールで困った')).again.body;
    expect(meaning.questions?.map((q) => q.id)).toContain(question);
    expect(JSON.stringify(meaning.questions)).not.toContain('account-a');
    // 意味検索の id 列はキャッシュに残っていても、公開の確かめで落ちる。
    await asked('hidden_by_operator');
    expect((await search('npm が止まる')).body.questions ?? []).toEqual([]);
    expect((await search('インストールで困った')).body.questions ?? []).toEqual([]);
  });
});

// 本文に貼った SVG（DECISIONS 2026-12-09）：キーワード索引にはタグ・属性の文字を入れず、図の中の文字だけを残す。
describe('SVG figures in the keyword index', () => {
  const figure = id();
  const indexed = async () =>
    (
      await db
        .prepare(
          "SELECT t.body FROM search_text t JOIN search_documents d ON d.doc=t.rowid WHERE d.kind='article' AND d.item_id=?",
        )
        .bind(figure)
        .first<{ body: string }>()
    )?.body ?? '';
  // キーワード索引だけを見る（/api/search は意味検索の結果も混ぜるため）。
  const keyword = async (q: string) =>
    (
      await db
        .prepare(
          'SELECT c.title FROM search_text t JOIN search_documents d ON d.doc=t.rowid JOIN content c ON c.id=d.item_id WHERE search_text MATCH ? ORDER BY c.title',
        )
        .bind('"' + q + '"')
        .all<{ title: string }>()
    ).results.map((r) => r.title);
  const found = async (q: string) => (await keyword(q)).includes('図で説明する手順');

  it('drops tags and attributes, keeps the text inside the figure, after a publish and a revision', async () => {
    await article(figure, '図で説明する手順', `前の段落。\n\n${FLOW_FIGURE}\n\n後ろの段落。`);
    await sync();
    const body = await indexed();
    for (const markup of ['<svg', 'viewBox', 'stroke', 'rect', 'marker', 'translate', '#3b4a5c'])
      expect(body).not.toContain(markup);
    expect(body).toContain('前の段落。');
    expect(body).toContain('後ろの段落。');
    expect(body).toContain('感想をもらって、次のメモへ');
    // tspan は同じ文の一部としてつながる。別の text どうしは空白で分かれる。
    expect(body).toContain('見出しと例を足す');
    expect(body).toContain('記事ができるまでの流れ');
    expect(await found('stroke-width')).toBe(false);
    expect(await found('viewBox')).toBe(false);
    expect(await found('感想をもらって')).toBe(true);

    // 改稿で trigger が本文をそのまま入れ直しても、次の消化でまた除かれる。
    await db
      .prepare('UPDATE content SET body=? WHERE id=?')
      .bind(`改稿した。\n\n${FLOW_FIGURE.replace('読む人に届く', '読者に届ける')}`, figure)
      .run();
    expect(await indexed()).toContain('viewBox');
    await sync();
    expect(await indexed()).not.toContain('viewBox');
    expect(await indexed()).toContain('読者に届ける');
    expect(await found('読者に届ける')).toBe(true);
  });

  it('rebuilds rows indexed before migration 0065, and keeps SVG inside code blocks as text', async () => {
    const code = id();
    await article(code, 'SVG の書き方', '```svg\n<svg viewBox="0 0 1 1"><rect/></svg>\n```');
    // 0065 の前に入った行：text_revision が無く、本文がそのまま入っている。
    await db
      .prepare(
        "UPDATE search_documents SET text_revision=NULL WHERE kind='article' AND item_id IN (?,?)",
      )
      .bind(figure, code)
      .run();
    await db
      .prepare(
        "UPDATE search_text SET body=(SELECT c.body FROM content c WHERE c.id=?) WHERE rowid=(SELECT doc FROM search_documents WHERE kind='article' AND item_id=?)",
      )
      .bind(figure, figure)
      .run();
    expect(await indexed()).toContain('viewBox');
    await sync();
    expect(await indexed()).not.toContain('viewBox');
    const rows = await db
      .prepare(
        "SELECT count(*) n FROM search_documents WHERE kind='article' AND listed=1 AND (text_revision IS NULL OR text_revision<>revision)",
      )
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
    // コードブロックの中の SVG は文字のまま（記事の画面でも文字として出る）。
    expect(await keyword('viewBox')).toEqual(['SVG の書き方']);
  });

  // 読んでから書くまでの間に非公開・改稿・作り直しが入っても、古い本文や別の記事の本文を入れない（独立検証の指摘）。
  const secretFigure = (word: string) =>
    `<svg viewBox="0 0 10 10"><text x="1" y="5">${word}</text></svg>`;
  const docOf = async (item: string) =>
    (
      await db
        .prepare("SELECT doc FROM search_documents WHERE kind='article' AND item_id=?")
        .bind(item)
        .first<{ doc: number }>()
    )?.doc;
  const interrupted = (before: () => Promise<void>) =>
    ({
      prepare: (sql: string) => db.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        await before();
        return db.batch(statements);
      },
    }) as unknown as D1Database;

  it('does not put a hidden article figure text into another article that reuses its doc', async () => {
    const hidden = id();
    const other = id();
    await article(hidden, '隠れる記事', `前置き\n\n${secretFigure('ひみつのことば')}`);
    const doc = await docOf(hidden);
    await cleanSearchText(
      interrupted(async () => {
        await db.prepare("UPDATE content SET status='hidden' WHERE id=?").bind(hidden).run();
        await article(other, '別の公開記事', '別の記事の本文');
      }),
    );
    // 末尾の doc は消えた後に使い回される。この試しはその場合を作っている。
    expect(await docOf(other)).toBe(doc);
    expect(await keyword('ひみつのこと')).toEqual([]);
    await cleanSearchText(db);
    expect(await keyword('別の記事の本文')).toEqual(['別の公開記事']);
    expect(await keyword('ひみつのこと')).toEqual([]);
  });

  it('does not write an old body over an article that was hidden, rewritten and shown again', async () => {
    const item = id();
    await article(item, '作り直す記事', `前置き\n\n${secretFigure('けしたことば')}`);
    await cleanSearchText(
      interrupted(async () => {
        await db.prepare("UPDATE content SET status='hidden' WHERE id=?").bind(item).run();
        await db
          .prepare("UPDATE content SET body=?,status='published' WHERE id=?")
          .bind(`前置き\n\n${secretFigure('あたらしいことば')}`, item)
          .run();
      }),
    );
    expect(await keyword('けしたこと')).toEqual([]);
    await cleanSearchText(db);
    expect(await keyword('けしたこと')).toEqual([]);
    expect(await keyword('あたらしいこと')).toEqual(['作り直す記事']);
    const left = await db
      .prepare(
        "SELECT count(*) n FROM search_documents WHERE kind='article' AND item_id=? AND text_revision<>revision",
      )
      .bind(item)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it('never indexes hidden, sample or draft articles through the rewrite', async () => {
    const sample = id();
    await article(sample, 'サンプルの図', secretFigure('さんぷるのことば'), { sample: 1 });
    const hidden = id();
    await article(hidden, '隠した図', secretFigure('かくしたことば'), { status: 'hidden' });
    await db
      .prepare(
        "INSERT INTO private_article_drafts(id,owner_account_id,title,body,version,updated_at_ms) VALUES(?,'account-a','下書きの図',?,1,0)",
      )
      .bind(id(), secretFigure('したがきのことば'))
      .run();
    await cleanSearchText(db);
    for (const word of ['さんぷるのこと', 'かくしたこと', 'したがきのこと'])
      expect(await keyword(word)).toEqual([]);
  });
});
