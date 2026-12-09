import { validMediaIds } from '../src/shared/media';
import { readingMinutes } from '../src/shared/svg-figure';
import {
  liveStudentSessionSql as writerLive,
  liveStudentSessionBindings as writerBindings,
} from './auth/student-participation';
import {
  liveSessionSql as live,
  liveSessionBindings as liveSessionBindings,
} from './auth/session-guard';
import { SessionStore } from './auth/sessions';
import { MAX_JAPAN_DATE_MS, publicMoment } from './japan-date';
import { PROJECT_JOURNAL_LIMIT } from '../src/project-types';
import { hasVisibleCharacter } from '../src/project-input';
import type {
  Entry,
  Profile,
  PublicAuthorArticles,
  PublishedArticleDetail,
  PublishedArticleSummary,
  PublicDiscovery,
} from '../src/types';
const slug = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v);
const draftId = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const chars = (v: unknown, max: number): v is string =>
  typeof v === 'string' &&
  v.length <= max * 2 &&
  Array.from(v).length <= max &&
  !v.includes('\0') &&
  new TextDecoder().decode(new TextEncoder().encode(v)) === v;
const nonblank = (v: string) => v.trim().length > 0;
const profileBounds = `p.is_sample=0 AND length(p.id) BETWEEN 1 AND 128 AND instr(p.id,char(0))=0 AND length(CAST(p.id AS BLOB))<=512 AND substr(p.id,1,1) GLOB '[A-Za-z0-9]' AND p.id NOT GLOB '*[^A-Za-z0-9_-]*' AND length(trim(p.display_name,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))>0 AND length(p.display_name)<=80 AND instr(p.display_name,char(0))=0 AND length(CAST(p.display_name AS BLOB))<=320 AND length(p.department)<=80 AND instr(p.department,char(0))=0 AND length(CAST(p.department AS BLOB))<=320 AND length(p.year_label)<=32 AND instr(p.year_label,char(0))=0 AND length(CAST(p.year_label AS BLOB))<=128 AND length(p.bio)<=800 AND instr(p.bio,char(0))=0 AND length(CAST(p.bio AS BLOB))<=3200 AND length(p.initials)<=8 AND instr(p.initials,char(0))=0 AND length(CAST(p.initials AS BLOB))<=32`;
function tags(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 5) return null;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 128) return null;
    const tag = item.normalize('NFKC').trim();
    if (!nonblank(tag) || !chars(tag, 24) || /[\p{Cc}\p{Cf}]/u.test(tag) || result.includes(tag))
      return null;
    result.push(tag);
  }
  return result.sort();
}
/** The publish request's public fields, checked and normalized. Shared with AI publishing (#ai-publish). */
export function metadata(value: unknown) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return null;
  const v = value as Record<string, unknown>;
  const allowed = [
    'expectedVersion',
    'expectedPublicationVersion',
    'confirmPublic',
    'summary',
    'tags',
    'audience',
    'prerequisite',
    'outcome',
    'minutes',
    'mediaIds',
  ];
  if (
    Reflect.ownKeys(v).some((k) => typeof k !== 'string' || !allowed.includes(k)) ||
    !['expectedVersion', 'confirmPublic', 'summary', 'tags'].every((k) => Object.hasOwn(v, k))
  )
    return null;
  if (
    typeof v.expectedVersion !== 'number' ||
    !Number.isSafeInteger(v.expectedVersion) ||
    v.expectedVersion < 1 ||
    v.confirmPublic !== true ||
    !chars(v.summary, 300) ||
    (Object.hasOwn(v, 'minutes') &&
      (typeof v.minutes !== 'number' ||
        !Number.isInteger(v.minutes) ||
        v.minutes < 1 ||
        v.minutes > 240))
  )
    return null;
  if (
    Object.hasOwn(v, 'expectedPublicationVersion') &&
    (typeof v.expectedPublicationVersion !== 'number' ||
      !Number.isSafeInteger(v.expectedPublicationVersion) ||
      v.expectedPublicationVersion < 1)
  )
    return null;
  if (Object.hasOwn(v, 'mediaIds') && !validMediaIds(v.mediaIds)) return null;
  const normalized = tags(v.tags);
  if (!normalized) return null;
  const optional: Record<string, string> = {};
  for (const key of ['audience', 'prerequisite', 'outcome']) {
    if (Object.hasOwn(v, key) && !chars(v[key], 200)) return null;
    optional[key] = (v[key] as string) ?? '';
  }
  return {
    mediaJson: JSON.stringify(v.mediaIds ?? []),
    expectedVersion: v.expectedVersion,
    expectedPublicationVersion: v.expectedPublicationVersion as number | undefined,
    summary: v.summary,
    tagsJson: JSON.stringify(normalized),
    audience: optional.audience,
    prerequisite: optional.prerequisite,
    outcome: optional.outcome,
    /** null: derive it from the published body with {@link minutesFromBody} (#307). */
    minutes: (v.minutes as number | undefined) ?? null,
  };
}
/**
 * #307: reading time when the publish request leaves it out — about 600 characters a minute (the
 * rate the publish panel used to prefill), kept in 1..240. The Worker computes it with
 * {@link readingMinutes} from the draft row at the published version (pasted SVG figures are not
 * counted as text); this SQL on the same row is only the fallback. `d` is the private_article_drafts alias.
 */
export const minutesFromBody = `MIN(240,MAX(1,(length(d.body)+599)/600))`;

type PublicRow = {
  id: string;
  title: string;
  summary: string;
  body: string;
  tags_json: string;
  author_id: string;
  audience: string;
  prerequisite: string;
  outcome: string;
  updated_at: string;
  public_date: string;
  /** UTC ms of the latest public revision; its Japan day is public_date when present (#308). */
  public_at_ms: number | null;
  minutes: number;
  related_ids_json: string;
  display_name: string;
  department: string;
  year_label: string;
  bio: string;
  initials: string;
};
const calendarDay = (value: unknown) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0000-01-01')
    return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
/**
 * Public article date: the Japan calendar day of the latest public revision. content.updated_at
 * is written by migration triggers as the UTC day, so it is only the fallback; the public DTO,
 * discovery snapshot checks and detail pages all read this one expression.
 */
export const publicArticleDateSql = `COALESCE((SELECT strftime('%Y-%m-%d',MAX(japan_day.published_at_ms)/1000,'unixepoch','+9 hours') FROM article_publication_revisions japan_day WHERE japan_day.content_id=c.id AND japan_day.published_at_ms<=${MAX_JAPAN_DATE_MS}),c.updated_at)`;
const publicColumns = `c.id,c.title,c.summary,c.body,c.tags_json,c.author_id,c.audience,c.prerequisite,c.outcome,c.updated_at,${publicArticleDateSql} public_date,(SELECT MAX(japan_moment.published_at_ms) FROM article_publication_revisions japan_moment WHERE japan_moment.content_id=c.id AND japan_moment.published_at_ms<=${MAX_JAPAN_DATE_MS}) public_at_ms,c.minutes,c.related_ids_json,p.display_name,p.department,p.year_label,p.bio,p.initials`;
/**
 * Detail-page only: the Japan day of the first public revision and whether a later revision exists,
 * so readers can tell a new article from a rewritten one. Lists keep the single latest date.
 */
const publicationDatesSql = `(SELECT strftime('%Y-%m-%d',first.published_at_ms/1000,'unixepoch','+9 hours') FROM article_publication_revisions first WHERE first.content_id=c.id AND first.revision=1 AND first.published_at_ms<=${MAX_JAPAN_DATE_MS}) first_public_date,(SELECT first_moment.published_at_ms FROM article_publication_revisions first_moment WHERE first_moment.content_id=c.id AND first_moment.revision=1) first_public_at_ms,EXISTS(SELECT 1 FROM article_publication_revisions later WHERE later.content_id=c.id AND later.revision>1) revised`;
const publicBounds = `c.kind='article' AND c.status='published' AND c.is_sample=0 AND ${profileBounds} AND NOT EXISTS(SELECT 1 FROM private_accounts private_id WHERE private_id.id=p.id OR private_id.google_subject=p.id) AND length(trim(c.title,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))>0 AND length(c.title)<=200 AND length(CAST(c.title AS BLOB))<=800 AND instr(c.body,char(0))=0 AND length(CAST(c.body AS BLOB))<=262144 AND length(c.summary)<=300 AND length(CAST(c.summary AS BLOB))<=1200 AND length(c.tags_json)<=1024 AND length(CAST(c.tags_json AS BLOB))<=1024 AND length(c.related_ids_json)<=4096 AND length(CAST(c.related_ids_json AS BLOB))<=4096 AND length(c.audience)<=200 AND length(CAST(c.audience AS BLOB))<=800 AND length(c.prerequisite)<=200 AND length(CAST(c.prerequisite AS BLOB))<=800 AND length(c.outcome)<=200 AND length(CAST(c.outcome AS BLOB))<=800 AND c.minutes BETWEEN 1 AND 240 AND length(c.updated_at)=10`;
/** Static SQL fragments for server repositories only; aliases p (profile), c (content). Provenance JOIN remains mandatory. */
export const publicProfileSqlBounds = profileBounds;
export const publicArticleSqlBounds = publicBounds;
/** Shared bounded profile decoder; never derives public fields from account/provider data. */
export function decodePublicProfile(
  r: Pick<
    PublicRow,
    'author_id' | 'display_name' | 'department' | 'year_label' | 'bio' | 'initials'
  >,
): Profile | null {
  if (
    !slug(r.author_id) ||
    !chars(r.display_name, 80) ||
    !nonblank(r.display_name) ||
    !chars(r.department, 80) ||
    !chars(r.year_label, 32) ||
    !chars(r.bio, 800) ||
    !chars(r.initials, 8)
  )
    return null;
  return {
    id: r.author_id,
    name: r.display_name,
    department: r.department,
    year: r.year_label,
    bio: r.bio,
    initials: r.initials,
  };
}
/** `{ publishedAt }` only when the time is behind the public day (#308); otherwise nothing. */
const momentField = (ms: unknown, day: string): { publishedAt?: string } => {
  const publishedAt = publicMoment(ms, day);
  return publishedAt ? { publishedAt } : {};
};
function publicDto(r: PublicRow): { entry: Entry; author: Profile } | null {
  const author = decodePublicProfile(r);
  if (!author) return null;
  if (
    !chars(r.title, 200) ||
    !nonblank(r.title) ||
    !chars(r.summary, 300) ||
    !chars(r.audience, 200) ||
    !chars(r.prerequisite, 200) ||
    !chars(r.outcome, 200)
  )
    return null;
  const parsed: unknown = JSON.parse(r.tags_json);
  const checked = tags(parsed);
  if (!checked || !Array.isArray(parsed) || JSON.stringify(checked) !== JSON.stringify(parsed))
    return null;
  const related: unknown = JSON.parse(r.related_ids_json);
  if (
    !Array.isArray(related) ||
    related.length > 20 ||
    !related.every(slug) ||
    !slug(r.author_id) ||
    !Number.isInteger(r.minutes) ||
    !nonblank(r.body)
  )
    return null;
  // The stored UTC day must still be a real date (fail closed on a corrupted projection);
  // readers see the Japan day of the latest revision, which can be one day later.
  if (!calendarDay(r.updated_at) || !calendarDay(r.public_date)) return null;
  return {
    entry: {
      id: r.id,
      kind: 'article',
      title: r.title,
      summary: r.summary,
      body: r.body,
      tags: checked,
      authorId: r.author_id,
      audience: r.audience,
      prerequisite: r.prerequisite,
      outcome: r.outcome,
      updatedAt: r.public_date,
      ...momentField(r.public_at_ms, r.public_date),
      minutes: r.minutes,
      relatedIds: related,
    },
    author,
  };
}
function articleSummary(entry: Entry): PublishedArticleSummary {
  return {
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
    tags: entry.tags,
    audience: entry.audience,
    prerequisite: entry.prerequisite,
    outcome: entry.outcome,
    updatedAt: entry.updatedAt,
    ...(entry.publishedAt && { publishedAt: entry.publishedAt }),
    minutes: entry.minutes,
  };
}
/** Unconnected publication prototype. Active accounts do not prove current enrollment/admission. */
export class ArticlePublicationStore {
  private readonly sessions: SessionStore;
  constructor(
    private readonly db: D1Database,
    origin: string,
    clock: () => number = Date.now,
  ) {
    this.sessions = new SessionStore(db, origin, clock);
  }
  async publish(
    request: Request,
    id: unknown,
    input: unknown,
  ): Promise<{ contentId: string } | null> {
    const m = metadata(input);
    if (request.method !== 'POST' || !draftId(id) || !m) return null;
    try {
      const p = await this.sessions.storageAuthorization(request);
      if (!p || p.nowMs > 253402300799999) return null;
      if (m.expectedPublicationVersion !== undefined) return await this.revise(id, m, p);
      // Receipt-only retry: the original saved snapshot remains immutable after later private edits.
      const existing = await this.db
        .prepare(
          `SELECT r.content_id FROM article_publications r JOIN private_article_drafts d ON d.id=r.draft_id JOIN account_public_profiles m ON m.owner_account_id=d.owner_account_id JOIN public_profiles p ON p.id=m.public_profile_id JOIN content c ON c.id=r.content_id
    WHERE r.draft_id=? AND r.owner_account_id=? AND d.owner_account_id=r.owner_account_id AND r.public_profile_id=m.public_profile_id AND r.source_version=? AND r.summary=? AND r.tags_json=? AND r.audience=? AND r.prerequisite=? AND r.outcome=? AND (? IS NULL OR r.minutes=?) AND r.media_ids_json=? AND r.published_at_ms<=? AND c.kind='article' AND c.status='published' AND c.is_sample=0 AND c.author_id=r.public_profile_id AND ${profileBounds}
    AND NOT EXISTS(SELECT 1 FROM private_accounts private_id WHERE private_id.id=m.public_profile_id OR private_id.google_subject=m.public_profile_id)
    AND ${writerLive}`,
        )
        .bind(
          id,
          p.accountId,
          m.expectedVersion,
          m.summary,
          m.tagsJson,
          m.audience,
          m.prerequisite,
          m.outcome,
          m.minutes,
          m.minutes,
          m.mediaJson,
          p.nowMs,
          ...writerBindings(p),
        )
        .first<{ content_id: string }>();
      if (existing) return { contentId: existing.content_id };
      const draft = await this.visibleDraftTitle(id, m.expectedVersion, p);
      if (draft === null) return null;
      const row = await this.db
        .prepare(
          `INSERT INTO article_publications(content_id,owner_account_id,draft_id,public_profile_id,source_version,summary,tags_json,audience,prerequisite,outcome,minutes,published_at_ms,media_ids_json)
    SELECT ?,d.owner_account_id,d.id,m.public_profile_id,d.version,?,?,?,?,?,COALESCE(?,${minutesFromBody}),?,? FROM private_article_drafts d JOIN account_public_profiles m ON m.owner_account_id=d.owner_account_id JOIN public_profiles p ON p.id=m.public_profile_id
    WHERE d.id=? AND d.owner_account_id=? AND d.version=? AND d.updated_at_ms<=? AND d.title=? AND length(trim(d.title,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))>0 AND length(d.title)<=200 AND instr(d.title,char(0))=0 AND length(CAST(d.title AS BLOB))<=800 AND length(trim(d.body,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))>0 AND instr(d.body,char(0))=0 AND length(CAST(d.body AS BLOB))<=262144 AND ${profileBounds} AND NOT EXISTS(SELECT 1 FROM private_accounts private_id WHERE private_id.id=m.public_profile_id OR private_id.google_subject=m.public_profile_id)
    AND ${writerLive}
    ON CONFLICT(draft_id) DO UPDATE SET content_id=article_publications.content_id WHERE article_publications.owner_account_id=excluded.owner_account_id AND article_publications.public_profile_id=excluded.public_profile_id AND article_publications.source_version=excluded.source_version AND article_publications.summary=excluded.summary AND article_publications.tags_json=excluded.tags_json AND article_publications.audience=excluded.audience AND article_publications.prerequisite=excluded.prerequisite AND article_publications.outcome=excluded.outcome AND article_publications.minutes=excluded.minutes AND article_publications.media_ids_json=excluded.media_ids_json AND EXISTS(SELECT 1 FROM content c WHERE c.id=article_publications.content_id AND c.author_id=article_publications.public_profile_id AND c.kind='article' AND c.status='published' AND c.is_sample=0) RETURNING content_id`,
        )
        .bind(
          crypto.randomUUID(),
          m.summary,
          m.tagsJson,
          m.audience,
          m.prerequisite,
          m.outcome,
          m.minutes ?? draft.minutes,
          p.nowMs,
          m.mediaJson,
          id,
          p.accountId,
          m.expectedVersion,
          p.nowMs,
          draft.title,
          ...writerBindings(p),
        )
        .first<{ content_id: string }>();
      if (!row) return null;
      await this.linkAgentProject(id, row.content_id, p);
      return { contentId: row.content_id };
    } catch {
      return null;
    }
  }
  /**
   * #286: the stored draft title at the version being published, or null when it has no character a
   * reader can see (only blank, joiners, marks or U+1D159-like blanks). SQL trim() only knows the
   * listed white space, so this check runs in the Worker with the same rule as project titles (#265),
   * and the publishing statement binds this exact title so a later edit cannot slip past it.
   * Saving such a draft stays allowed: it is private, and refusing the save could lose autosaved text.
   */
  private async visibleDraftTitle(
    id: string,
    version: number,
    p: NonNullable<Awaited<ReturnType<SessionStore['storageAuthorization']>>>,
  ): Promise<{ title: string; minutes: number } | null> {
    const row = await this.db
      .prepare(
        `SELECT d.title,d.body FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=? AND d.version=? AND ${writerLive}`,
      )
      .bind(id, p.accountId, version, ...writerBindings(p))
      .first<{ title: unknown; body: unknown }>();
    return row &&
      typeof row.title === 'string' &&
      typeof row.body === 'string' &&
      hasVisibleCharacter(row.title)
      ? { title: row.title, minutes: readingMinutes(row.body) }
      : null;
  }
  /**
   * #276: a draft an agent created for one of the student's projects joins that project's journal
   * when the student publishes it for the first time. Used once: the intent row is removed, so a
   * link the student later removes on the project screen never comes back. Best effort — the
   * publication has already happened, so a stopped project, the 20-link limit or a database
   * without migration 0048 only skips the link (the student can still add it on the project screen).
   */
  private async linkAgentProject(
    draftId: string,
    contentId: string,
    p: NonNullable<Awaited<ReturnType<SessionStore['storageAuthorization']>>>,
  ) {
    try {
      await this.db
        .prepare(
          `INSERT INTO project_journal_links(project_id,article_id,owner_account_id,linked_at_ms) SELECT i.project_id,r.content_id,r.owner_account_id,? FROM agent_draft_projects i JOIN article_publications r ON r.draft_id=i.draft_id AND r.owner_account_id=i.owner_account_id JOIN project_publications project ON project.id=i.project_id AND project.owner_account_id=i.owner_account_id AND project.public_profile_id=r.public_profile_id WHERE i.draft_id=? AND i.owner_account_id=? AND r.content_id=? AND project.status='published' AND (SELECT COUNT(*) FROM project_journal_links l WHERE l.project_id=i.project_id)<${PROJECT_JOURNAL_LIMIT} AND ${writerLive} ON CONFLICT(project_id,article_id) DO NOTHING`,
        )
        .bind(p.nowMs, draftId, p.accountId, contentId, ...writerBindings(p))
        .run();
    } catch {
      // The trigger re-checks the same boundary; a refusal leaves the article published, unlinked.
    }
    try {
      await this.db
        .prepare(
          `DELETE FROM agent_draft_projects WHERE draft_id=? AND owner_account_id=? AND ${live}`,
        )
        .bind(draftId, p.accountId, ...liveSessionBindings(p))
        .run();
    } catch {
      // Before migration 0048 there is nothing to consume.
    }
  }
  /** One guarded INSERT creates immutable evidence and updates the public projection in its trigger. */
  private async revise(
    id: string,
    m: NonNullable<ReturnType<typeof metadata>>,
    p: NonNullable<Awaited<ReturnType<SessionStore['storageAuthorization']>>>,
  ): Promise<{ contentId: string } | null> {
    const draft = await this.visibleDraftTitle(id, m.expectedVersion, p);
    if (draft === null) return null;
    const result = await this.db
      .prepare(
        `INSERT INTO article_publication_revisions(content_id,revision,source_version,title,body,summary,tags_json,audience,prerequisite,outcome,minutes,media_ids_json,published_at_ms)
      SELECT r.content_id,current.revision+1,d.version,d.title,d.body,?,?,?,?,?,COALESCE(?,${minutesFromBody}),?,? FROM private_article_drafts d JOIN article_publications r ON r.draft_id=d.id AND r.owner_account_id=d.owner_account_id JOIN account_public_profiles map ON map.owner_account_id=d.owner_account_id AND map.public_profile_id=r.public_profile_id JOIN public_profiles p ON p.id=r.public_profile_id JOIN content c ON c.id=r.content_id AND c.author_id=r.public_profile_id JOIN article_publication_revisions current ON current.content_id=r.content_id AND current.revision=(SELECT MAX(revision) FROM article_publication_revisions WHERE content_id=r.content_id)
      WHERE d.id=? AND d.owner_account_id=? AND d.version=? AND d.updated_at_ms<=? AND d.title=? AND current.source_version=? AND current.source_version<d.version AND current.published_at_ms<=? AND current.revision<1000 AND ${publicBounds} AND ${writerLive}
      AND NOT EXISTS(SELECT 1 FROM article_publication_stops WHERE content_id=r.content_id)
      AND NOT EXISTS(SELECT 1 FROM article_reports report WHERE report.content_id=r.content_id AND report.round=COALESCE((SELECT round FROM article_moderation_state WHERE content_id=r.content_id),1)) RETURNING content_id`,
      )
      .bind(
        m.summary,
        m.tagsJson,
        m.audience,
        m.prerequisite,
        m.outcome,
        m.minutes ?? draft.minutes,
        m.mediaJson,
        p.nowMs,
        id,
        p.accountId,
        m.expectedVersion,
        p.nowMs,
        draft.title,
        m.expectedPublicationVersion,
        p.nowMs,
        ...writerBindings(p),
      )
      .first<{ content_id: string }>();
    return result ? { contentId: result.content_id } : null;
  }
  async readPublished(id: unknown): Promise<PublishedArticleDetail | null> {
    if (!slug(id)) return null;
    try {
      const row = await this.db
        .prepare(
          `SELECT ${publicColumns},${publicationDatesSql} FROM content c JOIN article_publications publication ON publication.content_id=c.id AND publication.public_profile_id=c.author_id JOIN public_profiles p ON p.id=c.author_id WHERE c.id=? AND ${publicBounds}`,
        )
        .bind(id)
        .first<
          PublicRow & {
            first_public_date: string | null;
            first_public_at_ms: number | null;
            revised: number;
          }
        >();
      const value = row ? publicDto(row) : null;
      if (!row || !value) return null;
      // A missing or corrupted first revision only drops the extra dates; the article stays readable.
      return calendarDay(row.first_public_date) &&
        row.first_public_date! <= value.entry.updatedAt &&
        (row.revised === 0 || row.revised === 1)
        ? {
            ...value,
            publication: {
              publishedOn: row.first_public_date!,
              ...momentField(row.first_public_at_ms, row.first_public_date!),
              revised: row.revised === 1,
            },
          }
        : value;
    } catch {
      return null;
    }
  }
  /** Server-only controlled selection, not a public bulk endpoint. Caller restores its own selected order. */
  async readPublishedSelection(
    ids: readonly string[],
  ): Promise<{ entry: Entry; author: Profile }[] | null> {
    if (
      !Array.isArray(ids) ||
      ids.length > 20 ||
      ids.some((id) => !draftId(id)) ||
      new Set(ids).size !== ids.length
    )
      return null;
    if (!ids.length) return [];
    try {
      const rows = await this.db
        .prepare(
          `SELECT ${publicColumns} FROM content c JOIN article_publications publication ON publication.content_id=c.id AND publication.public_profile_id=c.author_id JOIN public_profiles p ON p.id=c.author_id WHERE c.id IN (${ids.map(() => '?').join(',')}) AND ${publicBounds} ORDER BY c.id ASC`,
        )
        .bind(...ids)
        .all<PublicRow>();
      if (rows.results.length !== ids.length) return null;
      const result: { entry: Entry; author: Profile }[] = [];
      for (const row of rows.results) {
        if (!draftId(row.id) || !ids.includes(row.id)) return null;
        const value = publicDto(row);
        if (!value) return null;
        result.push(value);
      }
      return result;
    } catch {
      return null;
    }
  }
  /** Both public lists share the same bounded candidate and full-article validation. */
  private async boundedPublications(
    authorId?: string,
  ): Promise<{ entry: Entry; author: Profile }[] | null> {
    const authorFilter = authorId === undefined ? '' : 'AND c.author_id=?';
    const values = authorId === undefined ? [] : [authorId];
    // No raw body is loaded until every selected candidate satisfies the SQL size/privacy bounds.
    const candidates = await this.db
      .prepare(
        `SELECT c.id,CASE WHEN ${publicBounds} THEN 1 ELSE 0 END public_valid FROM content c JOIN article_publications publication ON publication.content_id=c.id AND publication.public_profile_id=c.author_id LEFT JOIN public_profiles p ON p.id=c.author_id WHERE c.kind='article' AND c.status='published' AND c.is_sample=0 ${authorFilter} ORDER BY publication.published_at_ms DESC,c.id ASC LIMIT 20`,
      )
      .bind(...values)
      .all<{ id: string; public_valid: number }>();
    const ids = candidates.results.map((row) => row.id);
    if (!ids.length) return [];
    if (ids.some((id) => !draftId(id)) || candidates.results.some((row) => row.public_valid !== 1))
      return null;
    const rows = await this.db
      .prepare(
        `SELECT ${publicColumns} FROM content c JOIN article_publications publication ON publication.content_id=c.id AND publication.public_profile_id=c.author_id JOIN public_profiles p ON p.id=c.author_id WHERE c.id IN (${ids.map(() => '?').join(',')}) AND ${publicBounds} ${authorFilter} ORDER BY publication.published_at_ms DESC,c.id ASC LIMIT 20`,
      )
      .bind(...ids, ...values)
      .all<PublicRow>();
    if (rows.results.length !== ids.length) return null;
    const result: { entry: Entry; author: Profile }[] = [];
    for (const row of rows.results) {
      if (!draftId(row.id)) return null;
      const value = publicDto(row);
      if (!value || (authorId !== undefined && value.author.id !== authorId)) return null;
      result.push(value);
    }
    return result;
  }
  /** Public, session-independent author view: a bounded subset, never a complete catalog. */
  async readPublishedAuthorSelection(
    authorId: unknown,
  ): Promise<{ author: Profile | null; entries: PublishedArticleSummary[] } | null> {
    if (!slug(authorId)) return null;
    try {
      const rows = await this.boundedPublications(authorId);
      if (rows === null) return null;
      const result = {
        author: rows[0]?.author ?? null,
        entries: rows.map((row) => articleSummary(row.entry)),
      };
      return new TextEncoder().encode(JSON.stringify(result)).byteLength <= 256 * 1024
        ? result
        : null;
    } catch {
      return null;
    }
  }
  /** Legacy single-kind contract: no published articles still means no author page. */
  async readPublishedAuthor(authorId: unknown): Promise<PublicAuthorArticles | null> {
    const value = await this.readPublishedAuthorSelection(authorId);
    return value?.author && value.entries.length
      ? { author: value.author, entries: value.entries }
      : null;
  }
  /**
   * Search hydration: the given ids that are public right now, in the given order. Every id goes
   * through the same public bounds as the recent list, so a stale search index cannot show a
   * hidden, stopped or deleted article. One malformed row is dropped instead of failing the list.
   */
  async readPublishedCards(ids: readonly string[]): Promise<PublicDiscovery['cards']> {
    const wanted = [...new Set(ids)].filter(draftId).slice(0, 20);
    if (!wanted.length) return [];
    const rows = await this.db
      .prepare(
        `SELECT ${publicColumns} FROM content c JOIN article_publications publication ON publication.content_id=c.id AND publication.public_profile_id=c.author_id JOIN public_profiles p ON p.id=c.author_id WHERE c.id IN (${wanted.map(() => '?').join(',')}) AND ${publicBounds} LIMIT 20`,
      )
      .bind(...wanted)
      .all<PublicRow>();
    const byId = new Map<string, PublicDiscovery['cards'][number]>();
    for (const row of rows.results) {
      const value = draftId(row.id) ? publicDto(row) : null;
      if (!value) continue;
      byId.set(value.entry.id, {
        entry: articleSummary(value.entry),
        author: {
          id: value.author.id,
          name: value.author.name,
          department: value.author.department,
          year: value.author.year,
          initials: value.author.initials,
        },
      });
    }
    return wanted.flatMap((id) => byId.get(id) ?? []);
  }
  /** Anonymous recent publications only. Empty is genuine absence, not a failed lookup. */
  async readRecentPublished(): Promise<PublicDiscovery | null> {
    try {
      const rows = await this.boundedPublications();
      if (rows === null) return null;
      const result: PublicDiscovery = {
        cards: rows.map(({ entry, author }) => ({
          entry: articleSummary(entry),
          author: {
            id: author.id,
            name: author.name,
            department: author.department,
            year: author.year,
            initials: author.initials,
          },
        })),
      };
      return new TextEncoder().encode(JSON.stringify(result)).byteLength <= 256 * 1024
        ? result
        : null;
    } catch {
      return null;
    }
  }
  async getOwnReceipt(
    request: Request,
    id: unknown,
  ): Promise<{
    publication: { contentId: string; sourceVersion: number; entry: Entry; author: Profile } | null;
  } | null> {
    if (request.method !== 'GET' || !draftId(id)) return null;
    try {
      const proof = await this.sessions.storageAuthorization(request);
      if (!proof || proof.nowMs > 253402300799999) return null;
      const row = await this.db
        .prepare(
          `SELECT r.content_id receipt_id,(SELECT source_version FROM article_publication_revisions current WHERE current.content_id=r.content_id ORDER BY revision DESC LIMIT 1) source_version,${publicColumns} FROM private_article_drafts d
    LEFT JOIN article_publications r ON r.draft_id=d.id LEFT JOIN account_public_profiles m ON m.owner_account_id=d.owner_account_id
    LEFT JOIN content c ON c.id=r.content_id AND c.author_id=r.public_profile_id LEFT JOIN public_profiles p ON p.id=c.author_id
    WHERE d.id=? AND d.owner_account_id=? AND d.updated_at_ms<=?
    AND ${live}
    AND (r.content_id IS NULL OR (r.owner_account_id=d.owner_account_id AND r.public_profile_id=m.public_profile_id AND r.published_at_ms<=? AND ${publicBounds}))`,
        )
        .bind(id, proof.accountId, proof.nowMs, ...liveSessionBindings(proof), proof.nowMs)
        .first<PublicRow & { receipt_id: string | null; source_version: number }>();
      if (!row) return null;
      if (row.receipt_id === null) return { publication: null };
      if (
        !draftId(row.receipt_id) ||
        !Number.isSafeInteger(row.source_version) ||
        row.source_version < 1
      )
        return null;
      const projected = publicDto(row);
      return projected
        ? {
            publication: {
              contentId: row.receipt_id,
              sourceVersion: row.source_version,
              ...projected,
            },
          }
        : null;
    } catch {
      return null;
    }
  }
}
