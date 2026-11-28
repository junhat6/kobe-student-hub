import { applyFixtureMigrations } from './helpers/migrations';
import { workerModules } from './helpers/worker-modules';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type {
  CommentModerationCase,
  CommentNotice,
  PublicComments,
  ViewerComments,
} from '../src/comment-types';
import { commentBody, COMMENT_BURST } from '../worker/comments';

// コメント（DECISIONS 2026-11-29）：実 D1 と本番と同じ handler の組み合わせで確かめる。
const O = 'https://app.example.invalid',
  NOW = 1800000000000;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let mf: Miniflare;
let users: Session[];
let article: string;
// One clock for every request: a session's last-seen time never moves backwards.
let clock = NOW;
const PRIVATE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};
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
  const r = await mf.dispatchFetch(O + path, {
    method,
    headers: { ...(n === null ? {} : h(n)), 'X-Test-Now': String(clock), ...extra },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  if (path.startsWith('/api/private/comment'))
    for (const [k, v] of Object.entries(PRIVATE_HEADERS)) expect(r.headers.get(k), k).toBe(v);
  expect(r.headers.has('Set-Cookie')).toBe(false);
  return r;
}
const list = (id = article) => '/api/comments/article/' + id;
const viewer = (id = article) => '/api/private/comments/article/' + id;
async function post(n: number, body: string, parentId?: string) {
  return req(viewer(), 'POST', parentId ? { body, parentId } : { body }, n);
}
async function posted(n: number, body: string, parentId?: string) {
  const r = await post(n, body, parentId);
  expect(r.status).toBe(201);
  return ((await r.json()) as { comment: { id: string } }).comment.id;
}
const publicList = async () =>
  (await (await req(list(), 'GET', undefined, null)).json()) as PublicComments;
const db = () => mf.getD1Database('DB');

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
  for (let n = 0; n < 7; n++) {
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
  // account-6 has no public profile.
  for (let n = 0; n < 6; n++) {
    const r = await req(
      '/fixture/profile',
      'POST',
      {
        displayName: '架空の学生 ' + n,
        department: 'IT',
        yearLabel: '2年',
        bio: 'bio',
        confirmPublic: true,
      },
      n,
    );
    expect(r.status).toBe(200);
  }
  const published = (await (
    await req('/fixture/article', 'POST', { title: '架空の記事' }, 0)
  ).json()) as { contentId: string };
  article = published.contentId;
});
afterAll(async () => {
  await mf?.dispose();
});

describe('comment body', () => {
  it('trims, keeps line breaks and refuses empty, long, control and bidi text', () => {
    expect(commentBody('  a\r\nb  ')).toBe('a\nb');
    expect(commentBody('   ')).toBeNull();
    expect(commentBody('あ'.repeat(1000))).toBe('あ'.repeat(1000));
    expect(commentBody('あ'.repeat(1001))).toBeNull();
    expect(commentBody('a\u0000b')).toBeNull();
    expect(commentBody('a\u202eb')).toBeNull();
    // Bidi marks too (#367): they reorder neighbouring text without being visible.
    for (const mark of ['\u200e', '\u200f', '\u061c'])
      expect(commentBody('a' + mark + 'b')).toBeNull();
    // A zero-width joiner stays: emoji sequences need it.
    expect(commentBody('👩\u200d💻')).toBe('👩\u200d💻');
    expect(commentBody('a\ud800b')).toBeNull();
    expect(commentBody(1)).toBeNull();
  });
});

describe('comments on a published article', () => {
  it('anyone reads an empty list; unknown articles are 404 without a session', async () => {
    const r = await req(list(), 'GET', undefined, null);
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(await r.json()).toEqual({ comments: [] });
    expect((await req(list(crypto.randomUUID()), 'GET', undefined, null)).status).toBe(404);
    expect((await req(list(), 'POST', {}, null)).status).toBe(405);
  });

  it('a signed-in student with a public profile posts; no session or no profile cannot', async () => {
    expect((await req(viewer(), 'POST', { body: 'x' }, null)).status).toBe(401);
    expect((await post(6, 'プロフィールなし')).status).toBe(404);
    expect((await post(2, '')).status).toBe(404);
    expect((await req(viewer(), 'POST', { body: 'x', extra: 1 }, 2)).status).toBe(404);
    const id = await posted(2, 'とても参考になりました');
    const { comments } = await publicList();
    expect(comments).toEqual([
      {
        id,
        parentId: null,
        body: 'とても参考になりました',
        createdAt: NOW,
        author: expect.objectContaining({ name: '架空の学生 2', department: 'IT', year: '2年' }),
      },
    ]);
    // The public DTO carries no account or email.
    expect(JSON.stringify(comments)).not.toMatch(/account-|@st\.kobedenshi/);
  });

  it('replies are one level deep, on the same article, in the API and the table', async () => {
    const parent = (await publicList()).comments[0].id;
    const reply = await posted(0, '読んでくれてありがとう', parent);
    expect((await post(3, '返信への返信', reply)).status).toBe(404);
    expect((await post(3, '別の親', crypto.randomUUID())).status).toBe(404);
    await expect(
      (await db())
        .prepare(
          "INSERT INTO comments(id,target_kind,target_id,parent_id,author_account_id,public_profile_id,body,created_at_ms,updated_at_ms) SELECT ?,'article',?,?,'account-3',public_profile_id,'x',?,? FROM account_public_profiles WHERE owner_account_id='account-3'",
        )
        .bind(crypto.randomUUID(), article, reply, NOW, NOW)
        .run(),
    ).rejects.toThrow();
    const { comments } = await publicList();
    expect(comments.map((c) => [c.id, c.deleted ? null : c.parentId])).toEqual([
      [parent, null],
      [reply, parent],
    ]);
  });

  it('limits posting to 5 in 10 minutes per account', async () => {
    clock = NOW + 60 * 60 * 1000;
    for (let i = 0; i < COMMENT_BURST.count; i++) {
      clock += 1;
      await posted(4, '連投 ' + i);
    }
    clock += 1;
    const r = await post(4, 'もう1件');
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'comment_rate_limited' });
    clock += COMMENT_BURST.windowMs;
    await posted(4, '10分後');
  });

  it('the commenter deletes their own comment; a deleted parent with replies stays as a placeholder', async () => {
    const [parent, reply] = (await publicList()).comments;
    expect((await req('/api/private/comments/' + parent.id, 'DELETE', undefined, 3)).status).toBe(
      404,
    );
    expect((await req('/api/private/comments/' + parent.id, 'DELETE', undefined, 2)).status).toBe(
      200,
    );
    const { comments } = await publicList();
    expect(comments[0]).toEqual({ id: parent.id, parentId: null, deleted: true, createdAt: NOW });
    expect(comments[1].id).toBe(reply.id);
    const row = await (
      await db()
    )
      .prepare('SELECT body,status FROM comments WHERE id=?')
      .bind(parent.id)
      .first();
    expect(row).toEqual({ body: '', status: 'deleted' });
    // Once its reply is gone too, nothing of the thread is shown.
    expect((await req('/api/private/comments/' + reply.id, 'DELETE', undefined, 0)).status).toBe(
      200,
    );
    expect((await publicList()).comments.some((c) => c.id === parent.id)).toBe(false);
  });

  it('the article author hides and restores a comment; others cannot', async () => {
    clock = NOW + 2 * 60 * 60 * 1000;
    const id = await posted(3, '隠される予定');
    const hide = (n: number, hidden: boolean) =>
      req('/api/private/comments/' + id + '/hidden', 'PUT', { hidden }, n);
    expect((await hide(3, true)).status).toBe(404);
    expect((await hide(2, true)).status).toBe(404);
    expect(await (await hide(0, true)).json()).toEqual({ hidden: true });
    expect((await publicList()).comments.some((c) => c.id === id)).toBe(false);
    const owner = (await (await req(viewer(), 'GET', undefined, 0)).json()) as ViewerComments;
    expect(owner.owner).toBe(true);
    expect(owner.hidden.map((c) => c.id)).toEqual([id]);
    const other = (await (await req(viewer(), 'GET', undefined, 3)).json()) as ViewerComments;
    expect(other.owner).toBe(false);
    expect(other.hidden).toEqual([]);
    expect(await (await hide(0, false)).json()).toEqual({ hidden: false });
    const back = (await (await req(viewer(), 'GET', undefined, 3)).json()) as ViewerComments;
    expect(back.mine).toContain(id);
  });

  it('three reports hide a comment until an operator restores it', async () => {
    clock = NOW + 3 * 60 * 60 * 1000;
    const id = await posted(5, '通報される予定');
    const report = (n: number, reason = 'spam') =>
      req('/api/private/comments/' + id + '/report', 'POST', { reason }, n);
    expect((await report(5)).status).toBe(404);
    expect((await report(2, 'free text')).status).toBe(404);
    for (const n of [2, 3]) expect(await (await report(n)).json()).toEqual({ received: true });
    expect(await (await report(2)).json()).toEqual({ received: true });
    expect((await publicList()).comments.some((c) => c.id === id)).toBe(true);
    const seen = (await (await req(viewer(), 'GET', undefined, 2)).json()) as ViewerComments;
    expect(seen.reported).toContain(id);
    expect(await (await report(4, 'harassment')).json()).toEqual({ received: true });
    expect((await publicList()).comments.some((c) => c.id === id)).toBe(false);

    expect((await req('/api/private/comment-moderation', 'GET', undefined, 2)).status).toBe(404);
    const queue = (await (
      await req('/api/private/comment-moderation', 'GET', undefined, 1)
    ).json()) as {
      cases: CommentModerationCase[];
    };
    expect(queue.cases[0]).toMatchObject({
      id,
      targetId: article,
      title: '架空の記事',
      body: '通報される予定',
      status: 'hidden_by_reports',
      reportCount: 3,
      reasons: { spam: 2, harassment: 1 },
    });
    expect(
      (await req('/api/private/comment-moderation/' + id, 'POST', { action: 'restore' }, 2)).status,
    ).toBe(404);
    expect(
      await (
        await req('/api/private/comment-moderation/' + id, 'POST', { action: 'restore' }, 1)
      ).json(),
    ).toEqual({ status: 'visible' });
    expect((await publicList()).comments.some((c) => c.id === id)).toBe(true);
    expect(
      await (
        await req('/api/private/comment-moderation/' + id, 'POST', { action: 'hide' }, 1)
      ).json(),
    ).toEqual({ status: 'hidden_by_operator' });
    expect((await publicList()).comments.some((c) => c.id === id)).toBe(false);
  });

  it('notifies the author of comments and the commenter of replies, never of their own', async () => {
    const at = (clock = NOW + 4 * 60 * 60 * 1000);
    const parent = await posted(3, '質問です');
    clock += 1;
    await posted(0, '答えます', parent);
    const notices = async (n: number) =>
      (
        (await (await req('/api/private/comment-notices', 'GET', undefined, n)).json()) as {
          notices: CommentNotice[];
        }
      ).notices;
    const author = await notices(0);
    expect(author[0]).toMatchObject({
      id: parent,
      kind: 'comment',
      targetKind: 'article',
      targetId: article,
      title: '架空の記事',
      authorName: '架空の学生 3',
      createdAt: at,
    });
    expect(author.every((n) => n.authorName !== '架空の学生 0')).toBe(true);
    const commenter = await notices(3);
    expect(commenter[0]).toMatchObject({ kind: 'reply', authorName: '架空の学生 0' });
    expect((await req('/api/private/comment-notices', 'GET', undefined, null)).status).toBe(401);
  });

  it('a hidden article hides its comments and refuses new ones', async () => {
    await (await db()).prepare("UPDATE content SET status='hidden' WHERE id=?").bind(article).run();
    try {
      expect((await req(list(), 'GET', undefined, null)).status).toBe(404);
      clock = NOW + 5 * 60 * 60 * 1000;
      expect((await post(2, '非公開の記事へ')).status).toBe(404);
    } finally {
      await (
        await db()
      )
        .prepare("UPDATE content SET status='published' WHERE id=?")
        .bind(article)
        .run();
    }
  });

  it('writes need the CSRF proof', async () => {
    const r = await mf.dispatchFetch(O + viewer(), {
      method: 'POST',
      headers: { ...h(2), Authorization: '' },
      body: JSON.stringify({ body: 'csrf なし' }),
    });
    expect(r.status).toBe(401);
  });
});
