import { applyFixtureMigrations } from './helpers/migrations';
import { workerModules } from './helpers/worker-modules';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type {
  OwnQa,
  OwnQuestionDraft,
  PublicQuestion,
  PublicQuestionCard,
  QaModerationCase,
  QaNotice,
  ViewerQuestion,
} from '../src/qa-types';
import { QUESTION_BURST, questionFields } from '../worker/questions';
import { enrollmentWindow } from '../src/shared/enrollment';

// Q&A（DECISIONS 2026-11-30）：実 D1 と本番と同じ handler の組み合わせで確かめる。データは架空。
const O = 'https://app.example.invalid',
  NOW = 1800000000000,
  DAY = 24 * 60 * 60_000;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let mf: Miniflare;
let users: Session[];
let clock = NOW;
const nextDay = () => (clock += DAY + 1);
const h = (n: number) => ({
  Cookie: [users[n].setCookie, users[n].contextCookie].map((v) => v.split(';')[0]).join('; '),
  Origin: O,
  Authorization: 'Bearer csrf.' + users[n].csrfToken,
  'Content-Type': 'application/json',
});
async function req(path: string, method = 'GET', input?: unknown, n: number | null = 0) {
  clock += 1;
  const r = await mf.dispatchFetch(O + path, {
    method,
    headers: { ...(n === null ? {} : h(n)), 'X-Test-Now': String(clock) },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  if (path.startsWith('/api/private/')) {
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
    expect(r.headers.get('Vary')).toBe('Cookie');
  }
  expect(r.headers.has('Set-Cookie')).toBe(false);
  return r;
}
const db = () => mf.getD1Database('DB');
async function draft(n: number, title: string, body = '本文です。', tags: string[] = []) {
  const r = await req('/api/private/questions', 'POST', { title, body, tags }, n);
  expect(r.status).toBe(201);
  return ((await r.json()) as { question: OwnQuestionDraft }).question;
}
async function ask(n: number, title: string, tags: string[] = []) {
  const d = await draft(n, title, '本文です。', tags);
  const r = await req(
    `/api/private/questions/${d.id}/publish`,
    'POST',
    { expectedVersion: d.version, confirmPublic: true },
    n,
  );
  expect(r.status).toBe(200);
  return d.id;
}
async function answer(n: number, questionId: string, body = '回答です。') {
  const r = await req(`/api/private/questions/${questionId}/answers`, 'POST', { body }, n);
  expect(r.status).toBe(201);
  const a = ((await r.json()) as { answer: { id: string; version: number } }).answer;
  const p = await req(
    `/api/private/answers/${a.id}/publish`,
    'POST',
    { expectedVersion: a.version, confirmPublic: true },
    n,
  );
  expect(p.status).toBe(200);
  return a.id;
}
const readPublic = async (id: string) =>
  (await (await req('/api/questions/' + id, 'GET', undefined, null)).json()) as PublicQuestion;
const list = async (query = '') =>
  (
    (await (await req('/api/questions' + query, 'GET', undefined, null)).json()) as {
      questions: PublicQuestionCard[];
    }
  ).questions;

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
});
afterAll(async () => {
  await mf?.dispose();
});

describe('question fields', () => {
  it('needs a one-line title, keeps an empty draft body and bounds tags', () => {
    expect(questionFields({ title: ' 題 ', body: '', tags: ['WSL', 'Docker'] })).toEqual({
      title: '題',
      body: '',
      tags: ['WSL', 'Docker'],
      aiLevel: 'none',
    });
    expect(questionFields({ title: '一行目\n二行目', body: '', tags: [] })).toBeNull();
    expect(questionFields({ title: '題', body: '', tags: ['a', 'b', 'c', 'd', 'e', 'f'] })).toBe(
      null,
    );
    expect(questionFields({ title: '題', body: '', tags: ['a', 'a'] })).toBeNull();
    expect(questionFields({ title: '題', body: '', tags: [], extra: 1 })).toBeNull();
    expect(questionFields({ title: '題', body: '', tags: [], aiLevel: 'generated' })?.aiLevel).toBe(
      'generated',
    );
  });
});

describe('questions', () => {
  it('a draft is private to its owner until the owner publishes it', async () => {
    const d = await draft(0, '架空の質問 下書き', '', ['WSL']);
    expect(d.status).toBe('draft');
    expect((await req('/api/questions/' + d.id, 'GET', undefined, null)).status).toBe(404);
    expect((await req('/api/private/questions/' + d.id, 'GET', undefined, 1)).status).toBe(404);
    expect((await req('/api/private/questions/' + d.id, 'GET', undefined, 0)).status).toBe(200);
    // An empty body cannot be published.
    const empty = await req(
      `/api/private/questions/${d.id}/publish`,
      'POST',
      { expectedVersion: 1, confirmPublic: true },
      0,
    );
    expect(empty.status).toBe(409);
    expect(await empty.json()).toEqual({ error: 'qa_body_required' });
    const saved = await req(
      '/api/private/questions/' + d.id,
      'PUT',
      { title: d.title, body: '試したこと', tags: ['WSL'], expectedVersion: 1 },
      0,
    );
    expect(saved.status).toBe(200);
    const stale = await req(
      `/api/private/questions/${d.id}/publish`,
      'POST',
      { expectedVersion: 1, confirmPublic: true },
      0,
    );
    expect(await stale.json()).toEqual({ error: 'version_conflict' });
    // Another account cannot publish or change it.
    expect(
      (
        await req(
          `/api/private/questions/${d.id}/publish`,
          'POST',
          { expectedVersion: 2, confirmPublic: true },
          1,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          `/api/private/questions/${d.id}/publish`,
          'POST',
          { expectedVersion: 2, confirmPublic: true },
          0,
        )
      ).status,
    ).toBe(200);
    const q = await readPublic(d.id);
    expect(q.title).toBe('架空の質問 下書き');
    expect(q.author.name).toBe('架空の学生 0');
    expect(q.ai).toBeUndefined();
    // The public DTO says nothing about accounts or e-mail.
    const text = JSON.stringify(q);
    expect(text).not.toContain('account-');
    expect(text).not.toContain('@st.kobedenshi');
  });

  it('publishing needs a public profile; writes need the CSRF proof', async () => {
    const d = await draft(6, '架空の質問 プロフィールなし');
    const r = await req(
      `/api/private/questions/${d.id}/publish`,
      'POST',
      { expectedVersion: 1, confirmPublic: true },
      6,
    );
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'public_profile_required' });
    const forged = await mf.dispatchFetch(O + '/api/private/questions', {
      method: 'POST',
      headers: { ...h(0), Authorization: 'Bearer csrf.wrong', 'X-Test-Now': String(clock) },
      body: JSON.stringify({ title: '題', body: '', tags: [] }),
    });
    expect(forged.status).toBe(401);
    expect(
      (await req('/api/private/questions', 'POST', { title: '題', body: '', tags: [] }, null))
        .status,
    ).toBe(401);
  });

  it('limits how often one person publishes questions', async () => {
    nextDay();
    for (let i = 0; i < QUESTION_BURST.count; i++) await ask(2, '架空の質問 連投 ' + i);
    const d = await draft(2, '架空の質問 連投 over');
    const r = await req(
      `/api/private/questions/${d.id}/publish`,
      'POST',
      { expectedVersion: 1, confirmPublic: true },
      2,
    );
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'qa_rate_limited' });
  });

  it('lists by new, unanswered and solved, and by tag', async () => {
    nextDay();
    const open = await ask(0, '架空の質問 未回答', ['Docker']);
    const solved = await ask(0, '架空の質問 解決', ['Docker']);
    const a = await answer(1, solved);
    expect(
      (await req(`/api/private/questions/${solved}/accepted`, 'PUT', { answerId: a }, 0)).status,
    ).toBe(200);
    const all = await list();
    expect(all.map((q) => q.id).slice(0, 2)).toEqual([solved, open]);
    expect((await list('?filter=unanswered')).map((q) => q.id)).toContain(open);
    expect((await list('?filter=unanswered')).map((q) => q.id)).not.toContain(solved);
    expect((await list('?filter=solved')).map((q) => q.id)).toEqual([solved]);
    expect((await list('?tag=Docker')).map((q) => q.id).sort()).toEqual([open, solved].sort());
    expect((await req('/api/questions?other=1', 'GET', undefined, null)).status).toBe(400);
    const card = all.find((q) => q.id === solved)!;
    expect(card).toMatchObject({ answerCount: 1, solved: true, tags: ['Docker'] });
  });
});

describe('answers, votes and the best answer', () => {
  let q: string;
  let a1: string;
  let a2: string;
  it('one answer per person; drafts stay private', async () => {
    nextDay();
    q = await ask(0, '架空の質問 回答の検証');
    a1 = await answer(1, q, '一つ目の回答');
    const again = await req(`/api/private/questions/${q}/answers`, 'POST', { body: '二つ目' }, 1);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'already_answered' });
    const r = await req(`/api/private/questions/${q}/answers`, 'POST', { body: '下書き' }, 2);
    const drafted = ((await r.json()) as { answer: { id: string; version: number } }).answer;
    expect((await readPublic(q)).answers.map((x) => x.id)).toEqual([a1]);
    const viewer = (await (
      await req(`/api/private/questions/${q}/viewer`, 'GET', undefined, 2)
    ).json()) as ViewerQuestion;
    expect(viewer.myDraft?.id).toBe(drafted.id);
    expect(viewer.owner).toBe(false);
    const p = await req(
      `/api/private/answers/${drafted.id}/publish`,
      'POST',
      { expectedVersion: drafted.version, confirmPublic: true },
      2,
    );
    expect(p.status).toBe(200);
    a2 = drafted.id;
  });

  it('votes are one per person, never on your own answer, and order the answers', async () => {
    expect((await req(`/api/private/answers/${a1}/vote`, 'PUT', { value: 1 }, 1)).status).toBe(404);
    expect(
      await (await req(`/api/private/answers/${a2}/vote`, 'PUT', { value: 1 }, 3)).json(),
    ).toEqual({ score: 1, mine: 1 });
    expect(
      await (await req(`/api/private/answers/${a2}/vote`, 'PUT', { value: 1 }, 3)).json(),
    ).toEqual({ score: 1, mine: 1 });
    await req(`/api/private/answers/${a2}/vote`, 'PUT', { value: 1 }, 4);
    await req(`/api/private/answers/${a1}/vote`, 'PUT', { value: -1 }, 4);
    let read = await readPublic(q);
    expect(read.answers.map((x) => [x.id, x.score])).toEqual([
      [a2, 2],
      [a1, -1],
    ]);
    expect(
      await (await req(`/api/private/answers/${a1}/vote`, 'PUT', { value: 0 }, 4)).json(),
    ).toEqual({ score: 0, mine: 0 });
    expect((await req(`/api/private/answers/${a2}/vote`, 'PUT', { value: 2 }, 4)).status).toBe(404);
    // The best answer comes first, whatever the votes.
    expect(
      (await req(`/api/private/questions/${q}/accepted`, 'PUT', { answerId: a1 }, 1)).status,
    ).toBe(404);
    expect(
      await (await req(`/api/private/questions/${q}/accepted`, 'PUT', { answerId: a1 }, 0)).json(),
    ).toEqual({ acceptedAnswerId: a1 });
    read = await readPublic(q);
    expect(read.acceptedAnswerId).toBe(a1);
    expect(read.answers.map((x) => [x.id, x.accepted])).toEqual([
      [a1, true],
      [a2, false],
    ]);
  });

  it('the asker hears about answers and the answerer hears about the best answer', async () => {
    const asker = (
      (await (await req('/api/private/qa-notices', 'GET', undefined, 0)).json()) as {
        notices: QaNotice[];
      }
    ).notices.filter((n) => n.questionId === q);
    expect(asker.map((n) => [n.kind, n.answerId, n.authorName]).sort()).toEqual(
      [
        ['answer', a1, '架空の学生 1'],
        ['answer', a2, '架空の学生 2'],
      ].sort(),
    );
    const answerer = (
      (await (await req('/api/private/qa-notices', 'GET', undefined, 1)).json()) as {
        notices: QaNotice[];
      }
    ).notices.filter((n) => n.questionId === q);
    expect(answerer.map((n) => [n.kind, n.answerId, n.authorName])).toEqual([
      ['accepted', a1, '架空の学生 0'],
    ]);
    expect((await req('/api/private/qa-notices', 'GET', undefined, null)).status).toBe(401);
  });

  it('deleting the best answer clears it; the own list shows drafts and published', async () => {
    expect((await req('/api/private/answers/' + a1, 'DELETE', undefined, 0)).status).toBe(404);
    expect((await req('/api/private/answers/' + a1, 'DELETE', undefined, 1)).status).toBe(200);
    const read = await readPublic(q);
    expect(read.acceptedAnswerId).toBeNull();
    expect(read.answers.map((x) => x.id)).toEqual([a2]);
    const own = (await (await req('/api/private/qa', 'GET', undefined, 2)).json()) as OwnQa;
    expect(own.answers.some((x) => x.id === a2 && x.status === 'published')).toBe(true);
    expect(JSON.stringify(own)).not.toContain('account-');
  });

  it('a graduate can no longer ask, answer or vote, but can still delete', async () => {
    nextDay();
    const open = await ask(0, '架空の質問 卒業の検証');
    const mine = await answer(3, open);
    const d = await db();
    const ended = enrollmentWindow({ admissionYear: 2025, graduationYear: 2025 })!;
    const before = await d
      .prepare('SELECT * FROM private_enrollment_periods WHERE owner_account_id=?')
      .bind('account-3')
      .all();
    try {
      await d
        .prepare(
          'UPDATE private_enrollment_periods SET admission_year=2025,graduation_year=2025,starts_at_ms=?,ends_at_ms=? WHERE owner_account_id=?',
        )
        .bind(ended.startsAtMs, ended.endsAtMs, 'account-3')
        .run();
      expect(
        (await req('/api/private/questions', 'POST', { title: '題', body: '', tags: [] }, 3))
          .status,
      ).toBe(404);
      expect((await req(`/api/private/answers/${a2}/vote`, 'PUT', { value: -1 }, 3)).status).toBe(
        404,
      );
      // Withdrawing a vote is cleanup.
      expect((await req(`/api/private/answers/${a2}/vote`, 'PUT', { value: 0 }, 3)).status).toBe(
        200,
      );
      expect((await req('/api/private/answers/' + mine, 'DELETE', undefined, 3)).status).toBe(200);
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
});

describe('reports and the operator', () => {
  it('three reports hide a question; the operator restores it; others cannot', async () => {
    nextDay();
    const q = await ask(0, '架空の質問 通報の検証');
    const path = '/api/private/qa-reports/question/' + q;
    expect((await req(path, 'POST', { reason: 'spam' }, 0)).status).toBe(404);
    expect((await req(path, 'POST', { reason: 'other-reason' }, 2)).status).toBe(404);
    for (const n of [2, 3])
      expect((await req(path, 'POST', { reason: 'spam' }, n)).status).toBe(200);
    // Reporting twice counts once.
    expect((await req(path, 'POST', { reason: 'spam' }, 3)).status).toBe(200);
    expect((await req('/api/questions/' + q, 'GET', undefined, null)).status).toBe(200);
    expect((await req(path, 'POST', { reason: 'harassment' }, 4)).status).toBe(200);
    expect((await req('/api/questions/' + q, 'GET', undefined, null)).status).toBe(404);
    expect((await list()).map((x) => x.id)).not.toContain(q);
    expect((await req('/api/private/qa-moderation', 'GET', undefined, 0)).status).toBe(404);
    const cases = (
      (await (await req('/api/private/qa-moderation', 'GET', undefined, 1)).json()) as {
        cases: QaModerationCase[];
      }
    ).cases;
    const c = cases.find((x) => x.id === q)!;
    expect(c).toMatchObject({
      kind: 'question',
      status: 'hidden_by_reports',
      reportCount: 3,
      reasons: { spam: 2, harassment: 1 },
    });
    expect(JSON.stringify(cases)).not.toContain('account-');
    expect(
      (await req('/api/private/qa-moderation/question/' + q, 'POST', { action: 'restore' }, 0))
        .status,
    ).toBe(404);
    expect(
      await (
        await req('/api/private/qa-moderation/question/' + q, 'POST', { action: 'restore' }, 1)
      ).json(),
    ).toEqual({ status: 'published' });
    expect((await req('/api/questions/' + q, 'GET', undefined, null)).status).toBe(200);
    // Reports are counted again from the decision: one more does not hide it.
    expect((await req(path, 'POST', { reason: 'spam' }, 5)).status).toBe(200);
    expect((await req('/api/questions/' + q, 'GET', undefined, null)).status).toBe(200);
  });
});

describe('withdrawing a vote on a hidden answer', () => {
  it('succeeds without revealing the score (#379)', async () => {
    nextDay();
    const q = await ask(0, '架空の質問 隠れた回答の票');
    const a = await answer(1, q);
    expect((await req(`/api/private/answers/${a}/vote`, 'PUT', { value: 1 }, 2)).status).toBe(200);
    await (
      await db()
    )
      .prepare("UPDATE answers SET status='hidden_by_operator' WHERE id=?")
      .bind(a)
      .run();
    expect(
      await (await req(`/api/private/answers/${a}/vote`, 'PUT', { value: 0 }, 2)).json(),
    ).toEqual({ score: 0, mine: 0 });
    const left = await (
      await db()
    )
      .prepare('SELECT count(*) n FROM answer_votes WHERE answer_id=?')
      .bind(a)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect((await req(`/api/private/answers/${a}/vote`, 'PUT', { value: 1 }, 2)).status).toBe(404);
  });
});

describe('search index', () => {
  it('a published question is in the keyword index under a negative rowid until it is removed', async () => {
    nextDay();
    const q = await ask(0, '架空の質問 索引の検証', ['索引タグ']);
    const d = await db();
    const doc = await d
      .prepare("SELECT doc,listed FROM search_qa_documents WHERE kind='question' AND item_id=?")
      .bind(q)
      .first<{ doc: number; listed: number }>();
    expect(doc?.listed).toBe(1);
    const hit = await d
      .prepare('SELECT rowid FROM search_text WHERE search_text MATCH \'"索引の検証"\'')
      .all<{ rowid: number }>();
    expect(hit.results.map((r) => r.rowid)).toEqual([-doc!.doc]);
    // Articles keep positive rowids, so the two kinds never share one.
    const positive = await d
      .prepare(
        'SELECT count(*) n FROM search_text WHERE rowid>0 AND rowid IN (SELECT doc FROM search_qa_documents)',
      )
      .first<{ n: number }>();
    expect(positive?.n).toBe(0);
    expect((await req('/api/private/questions/' + q, 'DELETE', undefined, 0)).status).toBe(200);
    const gone = await d
      .prepare('SELECT count(*) n FROM search_text WHERE search_text MATCH \'"索引の検証"\'')
      .first<{ n: number }>();
    expect(gone?.n).toBe(0);
    expect((await req('/api/questions/' + q, 'GET', undefined, null)).status).toBe(404);
  });
  it('drafts never enter the index', async () => {
    await draft(0, '架空の質問 下書きは索引に入らない');
    const d = await db();
    const n = await d
      .prepare('SELECT count(*) n FROM search_text WHERE search_text MATCH \'"索引に入らない"\'')
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe('comments on questions and answers', () => {
  it('reuse the comment routes and require the question to be public', async () => {
    nextDay();
    const q = await ask(0, '架空の質問 コメントの検証');
    const a = await answer(1, q);
    for (const [kind, id] of [
      ['question', q],
      ['answer', a],
    ]) {
      const r = await req(`/api/private/comments/${kind}/${id}`, 'POST', { body: '補足です' }, 2);
      expect(r.status).toBe(201);
      const listed = (await (
        await req(`/api/comments/${kind}/${id}`, 'GET', undefined, null)
      ).json()) as { comments: { body: string }[] };
      expect(listed.comments.map((c) => c.body)).toEqual(['補足です']);
    }
    expect((await req('/api/private/questions/' + q, 'DELETE', undefined, 0)).status).toBe(200);
    expect((await req(`/api/comments/answer/${a}`, 'GET', undefined, null)).status).toBe(404);
    expect(
      (await req(`/api/private/comments/question/${q}`, 'POST', { body: '後から' }, 2)).status,
    ).toBe(404);
  });
});
