import { metadata, minutesFromBody, publicProfileSqlBounds } from './publication';
import { scanDraft, scanForSecrets, describeFindings } from '../src/shared/secret-scan';
import { findAiMemos } from '../src/editor/ai-memo';
import { findPhotoMarkers } from '../src/editor/photo-marker';
import { hasVisibleCharacter } from '../src/project-input';
import { PROJECT_JOURNAL_LIMIT } from '../src/project-types';

/**
 * AI による記事の初めての公開（オーナー決定 2026-12-09、DECISIONS）。経路は2つで、どちらもこのモジュールの文を使う：
 * - mcp：本人が「公開も許可」した AI エージェント接続（worker/agent）。守りは接続・在籍・公開の許可。
 * - newsroom：Hub の AI 記者（worker/newsroom.ts）。守りは運営の鍵と、AI 記者のアカウントが active であること。
 *
 * アプリの公開（worker/publication.ts）と同じ article_publications の行を作るので、公開後の通報・公開停止・運営の措置・
 * 検索の索引・公開の境界（publicBounds）はそのまま効く。違いは3つ：
 * 1. 人が読まずに出るので、アプリでは注意で済ませる「秘密らしき形」「（AIメモ：…）」「（写真：…）」の残りを断る。
 * 2. 「AI による生成」の印を必ず「AI が生成」にする（本人はあとでサイトの下書き画面から変えられる。既存の G17 の扱い）。
 * 3. 1アカウント 24 時間で {@link AI_DAILY_PUBLICATIONS} 本まで（経路を合わせて数える）。
 */
export const AI_DAILY_PUBLICATIONS = 3;
const DAY_MS = 24 * 60 * 60_000;
const BLANKS =
  'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

/** 最後の文に足す、呼び出し側の守り（その時刻に、その主体がこのアカウントで書いてよいこと）。 */
export interface AiActorGuard {
  sql: string;
  bindings: unknown[];
}
export type AiPublishVia = { via: 'mcp'; grantId: string } | { via: 'newsroom' };

export type AiContentProblem =
  | { kind: 'secret'; detail: string }
  | { kind: 'ai_memo' }
  | { kind: 'photo_marker' }
  | { kind: 'blank_title' };

/** 人が読まずに公開されるので、アプリでは注意だけの形も止める。中身（秘密の値）は返さない。 */
export function aiContentProblems(
  title: string,
  body: string,
  publicFields: readonly string[] = [],
): AiContentProblem[] {
  const problems: AiContentProblem[] = [];
  if (!hasVisibleCharacter(title)) problems.push({ kind: 'blank_title' });
  const findings = scanDraft(title, body);
  if (findings.length) problems.push({ kind: 'secret', detail: describeFindings(findings) });
  // 概要・タグ・読み手なども公開ページと一覧に出るので、同じ検査に通す（項目の名前で知らせる）。
  if (publicFields.some((text) => scanForSecrets(text).length))
    problems.push({
      kind: 'secret',
      detail: '- 概要・タグ・読み手などの公開情報の項目（本文ではありません）',
    });
  if (findAiMemos(body).length) problems.push({ kind: 'ai_memo' });
  if (findPhotoMarkers(body).length) problems.push({ kind: 'photo_marker' });
  return problems;
}
export function describeContentProblems(problems: AiContentProblem[]): string {
  return problems
    .map((p) =>
      p.kind === 'secret'
        ? '決まった形の検査で、公開してはいけない情報に見える箇所がありました（中身は出しません。検査は完全ではありません）。値を <API_KEY> のような置き換えにするか消してください。\n' +
          p.detail
        : p.kind === 'ai_memo'
          ? '本文に「（AIメモ：…）」が残っています。読者向けの文ではないので消してください。'
          : p.kind === 'photo_marker'
            ? '本文に「（写真：…）」の印が残っています。画像に置き換えるか消してください。'
            : 'タイトルに見える文字がありません。',
    )
    .join('\n');
}

/** 公開の準備に渡す項目（アプリの公開と同じ検査・正規化を通す）。不正なら null。 */
export function aiPublicationFields(input: {
  expectedVersion: number;
  summary: string;
  tags: string[];
  audience?: string;
  prerequisite?: string;
  outcome?: string;
  minutes?: number;
}) {
  const value: Record<string, unknown> = {
    expectedVersion: input.expectedVersion,
    confirmPublic: true,
    summary: input.summary,
    tags: input.tags,
  };
  for (const key of ['audience', 'prerequisite', 'outcome', 'minutes'] as const)
    if (input[key] !== undefined) value[key] = input[key];
  return metadata(value);
}
export type AiPublicationFields = NonNullable<ReturnType<typeof aiPublicationFields>>;
/** 公開ページに出る項目の文字（秘密の検査に渡す）。 */
export const publicFieldTexts = (f: AiPublicationFields): string[] => [
  f.summary,
  ...(JSON.parse(f.tagsJson) as string[]),
  f.audience,
  f.prerequisite,
  f.outcome,
];

export type AiDraftState = {
  title: string;
  body: string;
  version: number;
  contentId: string | null;
  today: number;
  profile: boolean;
};
/** 下書きの今の版と、公開済みか・今日の AI 公開の本数・公開プロフィールの有無。無ければ null。 */
export async function readAiDraftState(
  db: D1Database,
  accountId: string,
  draftId: string,
  now: number,
): Promise<AiDraftState | null> {
  const row = await db
    .prepare(
      `SELECT d.title,d.body,d.version,(SELECT r.content_id FROM article_publications r WHERE r.draft_id=d.id) content_id,(SELECT count(*) FROM ai_article_publications x WHERE x.account_id=d.owner_account_id AND x.published_at_ms>?) today,EXISTS(SELECT 1 FROM account_public_profiles m WHERE m.owner_account_id=d.owner_account_id) profile FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?`,
    )
    .bind(now - DAY_MS, draftId, accountId)
    .first<{
      title: string;
      body: string;
      version: number;
      content_id: string | null;
      today: number;
      profile: number;
    }>();
  return row
    ? {
        title: row.title,
        body: row.body,
        version: row.version,
        contentId: row.content_id,
        today: row.today,
        profile: row.profile === 1,
      }
    : null;
}

/**
 * 下書き（今の版 = expectedVersion、タイトルは読んだもの）を初めて公開する。1つの batch（1トランザクション）で
 * 公開・AI 公開の記録・「AI が生成」の印を書き、どれかが断られれば何も残らない。公開できたら content id、
 * 断られたら null（理由は呼び出し側が readAiDraftState で読み直して決める）。
 */
export async function aiFirstPublish(
  db: D1Database,
  input: {
    accountId: string;
    draftId: string;
    title: string;
    fields: AiPublicationFields;
    now: number;
    guard: AiActorGuard;
  } & AiPublishVia,
): Promise<string | null> {
  const { accountId, draftId, fields: m, now, guard } = input;
  const contentId = crypto.randomUUID();
  const grantId = input.via === 'mcp' ? input.grantId : null;
  const published = `EXISTS(SELECT 1 FROM article_publications WHERE content_id=? AND draft_id=? AND owner_account_id=?)`;
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO article_publications(content_id,owner_account_id,draft_id,public_profile_id,source_version,summary,tags_json,audience,prerequisite,outcome,minutes,published_at_ms,media_ids_json)
    SELECT ?,d.owner_account_id,d.id,m.public_profile_id,d.version,?,?,?,?,?,COALESCE(?,${minutesFromBody}),?,(SELECT json_group_array(x.id) FROM (SELECT a.id FROM media_assets a WHERE a.owner_account_id=d.owner_account_id AND a.article_draft_id=d.id AND a.created_at_ms<=? AND instr(d.body,'/api/media/'||a.id)>0 ORDER BY a.id LIMIT 24) x) FROM private_article_drafts d JOIN account_public_profiles m ON m.owner_account_id=d.owner_account_id JOIN public_profiles p ON p.id=m.public_profile_id
    WHERE d.id=? AND d.owner_account_id=? AND d.version=? AND d.updated_at_ms<=? AND d.title=? AND length(trim(d.title,${BLANKS}))>0 AND length(d.title)<=200 AND instr(d.title,char(0))=0 AND length(CAST(d.title AS BLOB))<=800 AND length(trim(d.body,${BLANKS}))>0 AND instr(d.body,char(0))=0 AND length(CAST(d.body AS BLOB))<=262144 AND ${publicProfileSqlBounds}
    AND NOT EXISTS(SELECT 1 FROM private_accounts private_id WHERE private_id.id=m.public_profile_id OR private_id.google_subject=m.public_profile_id)
    AND NOT EXISTS(SELECT 1 FROM article_publications prior WHERE prior.draft_id=d.id)
    AND (SELECT count(*) FROM ai_article_publications x WHERE x.account_id=d.owner_account_id AND x.published_at_ms>?)<?
    AND ${guard.sql} RETURNING content_id`,
      )
      .bind(
        contentId,
        m.summary,
        m.tagsJson,
        m.audience,
        m.prerequisite,
        m.outcome,
        m.minutes,
        now,
        now,
        draftId,
        accountId,
        m.expectedVersion,
        now,
        input.title,
        now - DAY_MS,
        AI_DAILY_PUBLICATIONS,
        ...guard.bindings,
      ),
    db
      .prepare(
        `INSERT INTO ai_article_publications(content_id,account_id,via,grant_id,published_at_ms) SELECT ?,?,?,?,? WHERE ${published}`,
      )
      .bind(contentId, accountId, input.via, grantId, now, contentId, draftId, accountId),
    db
      .prepare(
        `INSERT INTO article_ai_disclosures(draft_id,owner_account_id,level,updated_at_ms) SELECT ?,?,'generated',? WHERE ${published} ON CONFLICT(draft_id) DO UPDATE SET level='generated',updated_at_ms=excluded.updated_at_ms`,
      )
      .bind(draftId, accountId, now, contentId, draftId, accountId),
  ]);
  // RETURNING, not meta.changes: D1 counts the rows the publication triggers write as changes too.
  const row = results[0].results[0] as { content_id?: unknown } | undefined;
  return row?.content_id === contentId ? contentId : null;
}

/**
 * #276 と同じ：エージェントが作品の制作日誌として作った下書きは、初めての公開でその作品の日誌に並ぶ（1回だけ）。
 * 公開はもう済んでいるので、ここが断られても記事は公開のまま（ベストエフォート）。
 */
export async function linkAiDraftProject(
  db: D1Database,
  accountId: string,
  draftId: string,
  contentId: string,
  now: number,
  guard: AiActorGuard,
) {
  try {
    await db
      .prepare(
        `INSERT INTO project_journal_links(project_id,article_id,owner_account_id,linked_at_ms) SELECT i.project_id,r.content_id,r.owner_account_id,? FROM agent_draft_projects i JOIN article_publications r ON r.draft_id=i.draft_id AND r.owner_account_id=i.owner_account_id JOIN project_publications project ON project.id=i.project_id AND project.owner_account_id=i.owner_account_id AND project.public_profile_id=r.public_profile_id WHERE i.draft_id=? AND i.owner_account_id=? AND r.content_id=? AND project.status='published' AND (SELECT COUNT(*) FROM project_journal_links l WHERE l.project_id=i.project_id)<${PROJECT_JOURNAL_LIMIT} AND ${guard.sql} ON CONFLICT(project_id,article_id) DO NOTHING`,
      )
      .bind(now, draftId, accountId, contentId, ...guard.bindings)
      .run();
  } catch {
    // The trigger re-checks the same boundary; a refusal leaves the article published, unlinked.
  }
  try {
    await db
      .prepare(`DELETE FROM agent_draft_projects WHERE draft_id=? AND owner_account_id=?`)
      .bind(draftId, accountId)
      .run();
  } catch {
    // Nothing to consume.
  }
}
