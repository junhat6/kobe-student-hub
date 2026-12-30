import { applyFixtureMigrations } from './helpers/migrations';
import { workerModules } from './helpers/worker-modules';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { PublicComments, ViewerComments, CommentNotice } from '../src/comment-types';
import {
  commentBody,
  COMMENT_BURST,
  COMMENT_DAILY,
  COMMENT_TARGET_LIMIT,
} from '../worker/comments';
import { enrollmentWindow } from '../src/shared/enrollment';
import { linkParts } from '../src/community/Comments';

// R2 独立検証（#367）：作った側のテストとは別に、境界を攻める側から実 D1 と本番と同じ handler で確かめる。
// it.fails は検証時点で境界が破れていたもの（直ったら it に戻す）。
const O = 'https://app.example.invalid',
  NOW = 1800000000000,
  DAY = 24 * 60 * 60 * 1000;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let mf: Miniflare;
let users: Session[];
let clock = NOW;
const USERS = 9; // account-1 is the operator; account-8 has no profile.
const h = (n: number) => ({
  Cookie: [users[n].setCookie, users[n].contextCookie].map((v) => v.split(';')[0]).join('; '),
  Origin: O,
  Authorization: 'Bearer csrf.' + users[n].csrfToken,
  'Content-Type': 'application/json',
});
async function req(
  path: string,
  method = 'GET',
  input?: unknown,
  n: number | null = 0,
  extra: Record<string, string> = {},
) {
  return mf.dispatchFetch(O + path, {
    method,
    headers: { ...(n === null ? {} : h(n)), 'X-Test-Now': String(clock), ...extra },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
}
const db = () => mf.getD1Database('DB');
const list = (a: string) => '/api/comments/article/' + a;
const viewer = (a: string) => '/api/private/comments/article/' + a;
const post = (n: number, a: string, body: string, parentId?: string) =>
  req(viewer(a), 'POST', parentId ? { body, parentId } : { body }, n);
async function posted(n: number, a: string, body: string, parentId?: string) {
  clock += 1;
  const r = await post(n, a, body, parentId);
  expect(r.status, body).toBe(201);
  return ((await r.json()) as { comment: { id: string } }).comment.id;
}
const report = (n: number, id: string, input: unknown = { reason: 'spam' }) =>
  req('/api/private/comments/' + id + '/report', 'POST', input, n);
const hide = (n: number, id: string, hidden: boolean) =>
  req('/api/private/comments/' + id + '/hidden', 'PUT', { hidden }, n);
const decide = (n: number, id: string, action: string) =>
  req('/api/private/comment-moderation/' + id, 'POST', { action }, n);
const ids = async (a: string) =>
  ((await (await req(list(a), 'GET', undefined, null)).json()) as PublicComments).comments.map(
    (c) => c.id,
  );
const status = async (id: string) =>
  (
    await (
      await db()
    )
      .prepare('SELECT status FROM comments WHERE id=?')
      .bind(id)
      .first<{ status: string }>()
  )?.status;
async function article(n: number, title: string) {
  const r = await req('/fixture/article', 'POST', { title }, n);
  expect(r.status).toBe(200);
  return ((await r.json()) as { contentId: string }).contentId;
}
/** Each scenario starts a day later so per-account rate limits never carry over. */
const nextDay = () => (clock = Math.max(clock, NOW) + DAY + 1);

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules('.worker/comments-test.js'),
      compatibilityDate: '2026-11-03',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
    }),
  );
  const d = await db();
  await applyFixtureMigrations(d);
  users = [];
  for (let n = 0; n < USERS; n++) {
    await d
      .prepare(
        "INSERT INTO private_accounts(id,google_subject,email,status,created_at_ms) VALUES(?,?,?,'active',?)",
      )
      .bind('account-' + n, 'subject-' + n, n + '@st.kobedenshi.ac.jp', NOW)
      .run();
    users.push(
      (await (
        await mf.dispatchFetch(O + '/fixture/session', { headers: { 'X-Test-Who': String(n) } })
      ).json()) as Session,
    );
  }
  for (let n = 0; n < USERS - 1; n++) {
    const r = await req(
      '/fixture/profile',
      'POST',
      {
        displayName: '架空の検証者 ' + n,
        department: 'IT',
        yearLabel: '1年',
        bio: 'bio',
        confirmPublic: true,
      },
      n,
    );
    expect(r.status).toBe(200);
  }
});
afterAll(async () => {
  await mf?.dispose();
});

describe('who may write, hide, delete', () => {
  it('needs Origin, same-site fetch, the CSRF proof and a JSON body', async () => {
    const a = await article(0, '検証 CSRF');
    nextDay();
    const base = h(2);
    const tries: Record<string, string>[] = [
      { ...base, Origin: '' },
      { ...base, Origin: 'https://evil.example' },
      { ...base, 'Sec-Fetch-Site': 'cross-site' },
      { ...base, Authorization: 'Bearer csrf.' + users[3].csrfToken },
      { ...base, Authorization: 'Bearer csrf.' + 'A'.repeat(43) },
    ];
    for (const headers of tries) {
      const r = await mf.dispatchFetch(O + viewer(a), {
        method: 'POST',
        headers: { ...headers, 'X-Test-Now': String(clock) },
        body: JSON.stringify({ body: 'csrf' }),
      });
      expect(r.status).toBe(401);
    }
    const plain = await req(viewer(a), 'POST', { body: 'text' }, 2, {
      'Content-Type': 'text/plain',
    });
    expect(plain.status).toBe(415);
    const id = await posted(2, a, '消される?');
    const del = await mf.dispatchFetch(O + '/api/private/comments/' + id, {
      method: 'DELETE',
      headers: { ...h(2), Authorization: '', 'X-Test-Now': String(clock) },
    });
    expect(del.status).toBe(401);
    expect(await status(id)).toBe('visible');
    // Query strings and other verbs are refused.
    expect((await req(list(a) + '?x=1', 'GET', undefined, null)).status).toBe(404);
    expect((await req('/api/private/comments/' + id, 'GET', undefined, 2)).status).toBe(405);
    expect((await req('/api/private/comment-moderation', 'GET', undefined, null)).status).toBe(401);
  });

  it('only the commenter deletes; only the article author hides; nobody else', async () => {
    const a = await article(0, '検証 削除と非表示');
    nextDay();
    const id = await posted(2, a, '他人に消されない');
    for (const n of [0, 1, 3])
      expect((await req('/api/private/comments/' + id, 'DELETE', undefined, n)).status).toBe(404);
    for (const n of [1, 2, 3]) expect((await hide(n, id, true)).status).toBe(404);
    // The operator is not the article author either.
    expect(await status(id)).toBe('visible');
    expect((await hide(0, id, true)).status).toBe(200);
    expect(await status(id)).toBe('hidden_by_owner');
    // The commenter can still delete their hidden comment.
    expect((await req('/api/private/comments/' + id, 'DELETE', undefined, 2)).status).toBe(200);
    expect((await hide(0, id, false)).status).toBe(404);
    expect(await status(id)).toBe('deleted');
  });

  it('a graduate cannot post or report, but can still delete and (as author) hide', async () => {
    const a = await article(0, '検証 卒業');
    nextDay();
    const mine = await posted(3, a, '卒業前に書いた');
    const other = await posted(2, a, '他人のコメント');
    const d = await db();
    const ended = enrollmentWindow({ admissionYear: 2025, graduationYear: 2025 })!;
    expect(ended.endsAtMs).toBeLessThan(NOW);
    const before = await d
      .prepare('SELECT * FROM private_enrollment_periods WHERE owner_account_id IN (?,?)')
      .bind('account-3', 'account-0')
      .all();
    try {
      await d
        .prepare(
          'UPDATE private_enrollment_periods SET admission_year=2025,graduation_year=2025,starts_at_ms=?,ends_at_ms=? WHERE owner_account_id IN (?,?)',
        )
        .bind(ended.startsAtMs, ended.endsAtMs, 'account-3', 'account-0')
        .run();
      clock += 1;
      expect((await post(3, a, '卒業後に書く')).status).toBe(404);
      expect((await post(3, a, '卒業後の返信', other)).status).toBe(404);
      expect((await report(3, other)).status).toBe(404);
      expect((await hide(0, other, true)).status).toBe(200);
      expect((await req('/api/private/comments/' + mine, 'DELETE', undefined, 3)).status).toBe(200);
    } finally {
      for (const r of before.results as Record<string, unknown>[])
        await d
          .prepare(
            'UPDATE private_enrollment_periods SET admission_year=?,graduation_year=?,starts_at_ms=?,ends_at_ms=? WHERE owner_account_id=?',
          )
          .bind(
            r.admission_year,
            r.graduation_year,
            r.starts_at_ms,
            r.ends_at_ms,
            r.owner_account_id,
          )
          .run();
    }
  });

  it('a signed-in account without a public profile cannot post or reply', async () => {
    const a = await article(0, '検証 プロフィールなし');
    nextDay();
    const id = await posted(2, a, '親');
    expect((await post(8, a, 'なし')).status).toBe(404);
    expect((await post(8, a, 'なし', id)).status).toBe(404);
  });
});

describe('replies and targets', () => {
  it('refuses a parent on another article, a reply to a reply, and a hidden or deleted parent', async () => {
    const a = await article(0, '検証 返信 A');
    const b = await article(1, '検証 返信 B');
    nextDay();
    const onB = await posted(2, b, 'B の親');
    expect((await post(3, a, 'A から B の親へ', onB)).status).toBe(404);
    const parent = await posted(2, a, 'A の親');
    const reply = await posted(3, a, 'A の返信', parent);
    expect((await post(4, a, '返信への返信', reply)).status).toBe(404);
    expect((await post(4, a, '型違い', 1 as unknown as string)).status).toBe(404);
    expect((await req(viewer(a), 'POST', { body: 'x', parentId: 'not-uuid' }, 4)).status).toBe(404);
    clock += COMMENT_BURST.windowMs;
    const hiddenParent = await posted(2, a, '隠される親');
    expect((await hide(0, hiddenParent, true)).status).toBe(200);
    expect((await post(4, a, '隠れた親へ', hiddenParent)).status).toBe(404);
    expect((await req('/api/private/comments/' + parent, 'DELETE', undefined, 2)).status).toBe(200);
    expect((await post(4, a, '消えた親へ', parent)).status).toBe(404);
  });

  it('hidden or deleted articles: no public read, no viewer read, no post, no report, no notice', async () => {
    const a = await article(0, '検証 非公開');
    nextDay();
    const id = await posted(2, a, '公開中に書いた');
    const d = await db();
    for (const s of ['hidden', 'deleted']) {
      await d.prepare('UPDATE content SET status=? WHERE id=?').bind(s, a).run();
      try {
        clock += 1;
        expect((await req(list(a), 'GET', undefined, null)).status).toBe(404);
        expect((await req(viewer(a), 'GET', undefined, 3)).status).toBe(404);
        expect((await req(viewer(a), 'GET', undefined, 0)).status).toBe(404);
        expect((await post(3, a, '非公開へ')).status).toBe(404);
        expect((await report(3, id)).status).toBe(404);
        const notices = (await (
          await req('/api/private/comment-notices', 'GET', undefined, 0)
        ).json()) as { notices: CommentNotice[] };
        expect(notices.notices.some((x) => x.id === id)).toBe(false);
      } finally {
        await d.prepare("UPDATE content SET status='published' WHERE id=?").bind(a).run();
      }
    }
    // Unknown target kinds and non-article content ids are 404 too.
    expect((await req('/api/comments/question/' + a, 'GET', undefined, null)).status).toBe(404);
    expect((await post(3, crypto.randomUUID(), 'どこでもない')).status).toBe(404);
  });
});

describe('reports and moderation', () => {
  it('reasons are a fixed list with no extra fields; own, hidden and repeated reports do not count', async () => {
    const a = await article(0, '検証 通報');
    nextDay();
    const id = await posted(2, a, '通報対象');
    expect((await report(2, id)).status).toBe(404);
    expect((await report(3, id, { reason: 'spam', note: '自由記述' })).status).toBe(404);
    expect((await report(3, id, { reason: 'SPAM' })).status).toBe(404);
    expect((await report(3, id, { reason: ['spam'] })).status).toBe(404);
    expect((await report(3, id, { reason: '__proto__' })).status).toBe(404);
    expect((await report(3, id)).status).toBe(200);
    expect((await report(3, id, { reason: 'harassment' })).status).toBe(200);
    const rows = await (
      await db()
    )
      .prepare('SELECT reason FROM comment_reports WHERE comment_id=?')
      .bind(id)
      .all();
    expect(rows.results).toEqual([{ reason: 'spam' }]);
    expect((await hide(0, id, true)).status).toBe(200);
    expect((await report(4, id)).status).toBe(404);
    // The operator cannot restore a comment the author hid.
    expect((await decide(1, id, 'restore')).status).toBe(404);
    expect(await status(id)).toBe('hidden_by_owner');
    // The operator can only act on reported comments.
    const quiet = await posted(2, a, '通報なし');
    expect((await decide(1, quiet, 'hide')).status).toBe(404);
    expect((await decide(1, quiet, 'delete')).status).toBe(404);
  });

  it('the article author cannot bring back what reports or the operator hid', async () => {
    const a = await article(0, '検証 戻す');
    nextDay();
    const id = await posted(2, a, '3件で隠れる');
    for (const n of [3, 4, 5]) expect((await report(n, id)).status).toBe(200);
    expect(await status(id)).toBe('hidden_by_reports');
    expect((await hide(0, id, false)).status).toBe(404);
    expect((await hide(0, id, true)).status).toBe(404);
    expect(await status(id)).toBe('hidden_by_reports');
    expect((await req(viewer(a), 'GET', undefined, 0)).status).toBe(200);
    const v = (await (await req(viewer(a), 'GET', undefined, 0)).json()) as ViewerComments;
    expect(v.hidden.map((c) => c.id)).not.toContain(id);
    expect(await ids(a)).not.toContain(id);
    expect((await decide(1, id, 'hide')).status).toBe(200);
    expect((await hide(0, id, false)).status).toBe(404);
    expect(await status(id)).toBe('hidden_by_operator');
  });

  // 指摘：書き手が「隠す→戻す」をすると updated_at_ms が進み、それより前の通報が数えられなくなる。
  // 同じ人はもう一度通報できない（UNIQUE）ので、書き手は 2 件ごとに数をゼロに戻し続けられる。
  it('three distinct reporters hide a comment even if the author hid and restored it between reports', async () => {
    const a = await article(0, '検証 通報の数え直し');
    nextDay();
    const id = await posted(2, a, '書き手がかばうコメント');
    for (const n of [3, 4]) expect((await report(n, id)).status).toBe(200);
    clock += 1;
    expect((await hide(0, id, true)).status).toBe(200);
    clock += 1;
    expect((await hide(0, id, false)).status).toBe(200);
    clock += 1;
    expect((await report(5, id)).status).toBe(200);
    expect(await status(id)).toBe('hidden_by_reports');
  });
});

describe('rate limits', () => {
  it('parallel posts cannot exceed the 10-minute burst', async () => {
    const a = await article(0, '検証 並列');
    nextDay();
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => post(6, a, '並列 ' + i)));
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(COMMENT_BURST.count);
    expect(codes.filter((c) => c !== 201).every((c) => c === 409)).toBe(true);
  });

  it('deleting does not give back quota; 30 a day across articles', async () => {
    const a = await article(0, '検証 日の上限 A');
    const b = await article(1, '検証 日の上限 B');
    nextDay();
    const start = clock;
    let made = 0;
    while (made < COMMENT_DAILY.count) {
      for (let i = 0; i < COMMENT_BURST.count && made < COMMENT_DAILY.count; i++, made++) {
        const id = await posted(7, made % 2 ? a : b, '日の上限 ' + made);
        expect((await req('/api/private/comments/' + id, 'DELETE', undefined, 7)).status).toBe(200);
      }
      clock += COMMENT_BURST.windowMs + 1;
    }
    expect(clock - start).toBeLessThan(COMMENT_DAILY.windowMs);
    expect((await post(7, a, '31件目')).status).toBe(409);
    clock = start + COMMENT_DAILY.windowMs + 1;
    expect((await post(7, a, '翌日')).status).toBe(201);
  });

  it('one article takes at most COMMENT_TARGET_LIMIT comments, counting deleted ones', async () => {
    const a = await article(0, '検証 記事の上限');
    nextDay();
    const d = await db();
    const profile = (await d
      .prepare(
        "SELECT public_profile_id p FROM account_public_profiles WHERE owner_account_id='account-5'",
      )
      .first<{ p: string }>())!.p;
    const old = clock - 2 * DAY;
    const stmts = Array.from({ length: COMMENT_TARGET_LIMIT - 1 }, (_, i) =>
      d
        .prepare(
          "INSERT INTO comments(id,target_kind,target_id,parent_id,author_account_id,public_profile_id,body,created_at_ms,updated_at_ms) VALUES(?,'article',?,NULL,'account-5',?,'埋める',?,?)",
        )
        .bind(crypto.randomUUID(), a, profile, old + i, old + i),
    );
    await d.batch(stmts);
    await d
      .prepare("UPDATE comments SET status='deleted',body='' WHERE target_id=? AND created_at_ms<?")
      .bind(a, old + 100)
      .run();
    await posted(2, a, '上限の件目');
    clock += 1;
    expect((await post(3, a, '上限を超える件')).status).toBe(404);
    // The public list stops at 200 rows, oldest first (newest comments are not shown).
    expect((await ids(a)).length).toBeLessThanOrEqual(200);
  });
});

describe('public DTO and body text', () => {
  it('public and viewer responses carry no account id, email, status or reporter', async () => {
    const a = await article(0, '検証 DTO');
    nextDay();
    const p = await posted(2, a, 'DTO 親');
    await posted(3, a, 'DTO 返信', p);
    await report(4, p);
    const pub = await (await req(list(a), 'GET', undefined, null)).text();
    const own = await (await req(viewer(a), 'GET', undefined, 0)).text();
    const other = await (await req(viewer(a), 'GET', undefined, 4)).text();
    for (const t of [pub, own, other]) {
      expect(t).not.toMatch(/account-|subject-|@st\.kobedenshi|status|author_account|email/);
    }
    const parsed = JSON.parse(pub) as PublicComments;
    for (const c of parsed.comments) {
      if (c.deleted) continue;
      expect(Object.keys(c).sort()).toEqual(['author', 'body', 'createdAt', 'id', 'parentId']);
      expect(Object.keys(c.author).sort()).toEqual([
        'department',
        'id',
        'initials',
        'name',
        'year',
      ]);
    }
    const v4 = JSON.parse(other) as ViewerComments;
    expect(v4.reported).toEqual([p]);
    expect(v4.owner).toBe(false);
    expect(v4.hidden).toEqual([]);
  });

  it('control, bidi override and NUL text is refused; javascript: stays plain text', async () => {
    for (const bad of ['\u0007', '\u001b[31m', '\u202e', '\u2066', '\u2069', '\u0085', ' '])
      expect(commentBody('a' + bad + 'b'), JSON.stringify(bad)).toBeNull();
    const a = await article(0, '検証 本文');
    nextDay();
    expect((await post(2, a, 'a\u202eb')).status).toBe(404);
    expect((await post(2, a, 'a\u0000b')).status).toBe(404);
    const js = await posted(2, a, 'javascript:alert(1) <img src=x onerror=alert(1)>');
    const body = (
      (await (await req(list(a), 'GET', undefined, null)).json()) as PublicComments
    ).comments.find((c) => c.id === js);
    expect(body && !body.deleted && body.body).toBe(
      'javascript:alert(1) <img src=x onerror=alert(1)>',
    );
    // The table refuses NUL and too-long text even if a Worker bug let it through.
    const d = await db();
    const profile = (await d
      .prepare(
        "SELECT public_profile_id p FROM account_public_profiles WHERE owner_account_id='account-2'",
      )
      .first<{ p: string }>())!.p;
    for (const text of ['a' + String.fromCharCode(0) + 'b', 'あ'.repeat(1001), '   '])
      await expect(
        d
          .prepare(
            "INSERT INTO comments(id,target_kind,target_id,author_account_id,public_profile_id,body,created_at_ms,updated_at_ms) VALUES(?,'article',?,'account-2',?,?,?,?)",
          )
          .bind(crypto.randomUUID(), a, profile, text, clock, clock)
          .run(),
      ).rejects.toThrow();
  });

  // 観察：双方向「マーク」（LRM/RLM/ALM）とゼロ幅文字は通る。上書き（202A-202E・2066-2069）は断る。
  it('refuses bidi marks and keeps zero-width space and joiner (#367 指摘3)', () => {
    expect(commentBody('a\u200fb')).toBeNull();
    expect(commentBody('a\u200eb')).toBeNull();
    expect(commentBody('a\u061cb')).toBeNull();
    expect(commentBody('a\u200bb')).toBe('a\u200bb');
  });
});

describe('table triggers', () => {
  it('refuse a non-visible insert, another account’s profile, body rewrites and undeleting', async () => {
    const a = await article(0, '検証 trigger');
    nextDay();
    const d = await db();
    const prof = async (n: number) =>
      (await d
        .prepare('SELECT public_profile_id p FROM account_public_profiles WHERE owner_account_id=?')
        .bind('account-' + n)
        .first<{ p: string }>())!.p;
    const ins = (status: string, account: string, profile: string) =>
      d
        .prepare(
          "INSERT INTO comments(id,target_kind,target_id,author_account_id,public_profile_id,body,status,created_at_ms,updated_at_ms) VALUES(?,'article',?,?,?,'x',?,?,?)",
        )
        .bind(crypto.randomUUID(), a, account, profile, status, clock, clock)
        .run();
    await expect(ins('hidden_by_owner', 'account-2', await prof(2))).rejects.toThrow();
    await expect(ins('visible', 'account-2', await prof(3))).rejects.toThrow();
    const id = await posted(2, a, '書き換えない');
    await expect(
      d.prepare("UPDATE comments SET body='改ざん' WHERE id=?").bind(id).run(),
    ).rejects.toThrow();
    await expect(
      d.prepare('UPDATE comments SET target_id=? WHERE id=?').bind(crypto.randomUUID(), id).run(),
    ).rejects.toThrow();
    expect((await req('/api/private/comments/' + id, 'DELETE', undefined, 2)).status).toBe(200);
    await expect(
      d.prepare("UPDATE comments SET status='visible',body='戻す' WHERE id=?").bind(id).run(),
    ).rejects.toThrow();
    // Reports: own comment, inactive reporter and a forged body are refused by the table.
    const other = await posted(3, a, '通報の写し');
    const rep = (reporter: string, body: string) =>
      d
        .prepare(
          "INSERT INTO comment_reports(id,comment_id,reporter_account_id,reason,body,created_at_ms) VALUES(?,?,?,'spam',?,?)",
        )
        .bind(crypto.randomUUID(), other, reporter, body, clock)
        .run();
    await expect(rep('account-3', '通報の写し')).rejects.toThrow();
    await expect(rep('account-4', '偽の写し')).rejects.toThrow();
  });
});

describe('links in the body', () => {
  it('only http(s) becomes a link, with the written text kept', () => {
    expect(linkParts('javascript:alert(1)').every((p) => !p.href)).toBe(true);
    const odd = linkParts('JaVaScRiPt:https://x.example data:text/html,https://y.example');
    expect(odd.filter((p) => p.href).map((p) => p.href)).toEqual([
      'https://x.example/',
      'https://y.example/',
    ]);
    expect(linkParts('https://a.example/"onmouseover=alert(1)').find((p) => p.href)!.href).toBe(
      'https://a.example/',
    );
    expect(linkParts('https://google.com@evil.example/').find((p) => p.href)!.text).toBe(
      'https://google.com@evil.example/',
    );
    expect(
      linkParts('see https://a.example/x). end')
        .map((p) => p.text)
        .join(''),
    ).toBe('see https://a.example/x). end');
  });
});
