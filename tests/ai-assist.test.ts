import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { workerModules } from './helpers/worker-modules';
import { AI_ASSIST_DAILY_CALLS } from '../src/shared/ai-assist';
import {
  AI_ASSIST_DAILY_NEURONS,
  AI_ASSIST_PERSON_DAILY_NEURONS,
  splitDraft,
  utcDay,
} from '../worker/ai-assist';

// AI の書く手伝い（DECISIONS 2026-12-07）：本人・在籍・回数・全体の量・入力の形・送ったものを残さないこと。
const O = 'https://app.example.invalid',
  NOW = 1800000000000;
type Session = { setCookie: string; contextCookie: string; csrfToken: string };
let mf: Miniflare,
  users: Session[] = [];
const h = (n = 0) => ({
  Cookie: [users[n].setCookie, users[n].contextCookie].map((s) => s.split(';')[0]).join('; '),
  Origin: O,
  Authorization: 'Bearer csrf.' + users[n].csrfToken,
});
async function ask(feature: string, body: unknown, n = 0, extra: Record<string, string> = {}) {
  const response = await mf.dispatchFetch(O + '/api/private/ai-assist/' + feature, {
    method: 'POST',
    headers: { ...h(n), 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  return { status: response.status, value: (await response.json()) as Record<string, unknown> };
}
async function fixture<T>(path: string, input?: unknown, n = 0): Promise<T> {
  const response = await mf.dispatchFetch(O + '/fixture/' + path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: { ...(users[n] ? h(n) : {}), 'Content-Type': 'application/json' },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  return (await response.json()) as T;
}
const db = () => mf.getD1Database('DB');

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules('.worker/ai-assist-test.js'),
      compatibilityDate: '2026-11-03',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
      outboundService() {
        throw Error('Unexpected outbound');
      },
    }),
  );
  const d = await db();
  for (const file of readdirSync('migrations')
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const raw = readFileSync('migrations/' + file, 'utf8');
    for (const sql of (raw.includes('-- @statement')
      ? raw.split(/^-- @statement\s*$/m)
      : raw.split(/;\s*(?:\n|$)/)
    )
      .map((s) => s.replace(/^--.*$/gm, '').trim())
      .filter(Boolean))
      await d.prepare(sql).run();
  }
  for (let n = 0; n < 2; n++) {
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
    await d
      .prepare(
        "INSERT INTO public_profiles(id,display_name,department,year_label,bio,initials,is_sample) VALUES(?,'公開表示名','','','','画',0)",
      )
      .bind('ai-author-' + n)
      .run();
    await d
      .prepare(
        'INSERT INTO account_public_profiles(owner_account_id,public_profile_id) VALUES(?,?)',
      )
      .bind('account-' + n, 'ai-author-' + n)
      .run();
  }
}, 120000);
afterAll(() => mf.dispose());
beforeEach(async () => {
  await (await db()).prepare('DELETE FROM ai_assist_usage').run();
  await mf.dispatchFetch(O + '/fixture/mode?mode=ok');
});

const MEMO = 'Unity で壁に引っかかる。摩擦 0 の PhysicsMaterial2D を壁にだけ付けたら直った。';

describe('AI の書く手伝い', () => {
  it('ログインしていなければ断り、AI を呼ばない', async () => {
    const before = (await fixture<{ calls: number }>('state')).calls;
    const response = await mf.dispatchFetch(O + '/api/private/ai-assist/draft', {
      method: 'POST',
      headers: { Origin: O, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: MEMO }),
    });
    expect(response.status).toBe(401);
    // CSRF の証明が無い本人の cookie も断る
    const noCsrf = await mf.dispatchFetch(O + '/api/private/ai-assist/draft', {
      method: 'POST',
      headers: { Cookie: h().Cookie, Origin: O, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: MEMO }),
    });
    expect(noCsrf.status).toBe(401);
    expect((await fixture<{ calls: number }>('state')).calls).toBe(before);
  });

  it('メモから下書きを作り、回数と量だけを数え、本文は残さない', async () => {
    const r = await ask('draft', { source: MEMO });
    expect(r.status).toBe(200);
    expect(r.value).toEqual({
      title: '壁に引っかかる問題を直した',
      body: '## 起きたこと\n本文です。\n（AIメモ：ここに手順を書く）',
      remaining: AI_ASSIST_DAILY_CALLS - 1,
    });
    const rows = await (await db()).prepare('SELECT * FROM ai_assist_usage').all();
    expect(rows.results).toEqual([
      { day: utcDay(NOW), account_id: 'account-0', calls: 1, neurons: 12.5 },
    ]);
    const state = await fixture<{
      points: { indexes: string[]; blobs: string[]; doubles: number[] }[];
    }>('state');
    const last = state.points.at(-1)!;
    expect(last.indexes).toEqual(['ai']);
    expect(last.blobs.slice(0, 3)).toEqual(['ai', 'draft', 'ok']);
    expect(last.doubles[0]).toBe(12.5);
    expect(JSON.stringify(state.points)).not.toContain('PhysicsMaterial2D');
  });

  it('GitHub の PR の URL があれば、題・説明・変えたファイルを材料に足す', async () => {
    const r = await ask('draft', {
      source: 'これの記事を書きたい https://github.com/example/game/pull/12 よろしく',
    });
    expect(r.status).toBe(200);
    const state = await fixture<{ fetched: string[]; messages: { content: string }[][] }>('state');
    expect(state.fetched).toContain('https://api.github.com/repos/example/game/pulls/12');
    const sent = state.messages.at(-1)![1].content;
    expect(sent).toContain('Fix wall sticking');
    expect(sent).toContain('src/Player.cs（+3 −1）');
  });

  it('提案は形を整える（3 案まで・# を外し重複を除いたタグ・3 文の概要）', async () => {
    const r = await ask('suggest', { title: '', body: MEMO + '本文をもう少し書きました。' });
    expect(r.status).toBe(200);
    expect(r.value).toEqual({
      titles: ['案1', '案2', '案3'],
      tags: ['Unity', 'C#'],
      summary: '一文目です。二文目です。三文目です。',
      share: '書きました',
      remaining: AI_ASSIST_DAILY_CALLS - 1,
    });
  });

  it('インタビューは質問を返し、答えから下書きを作る', async () => {
    const q = await ask('interview', { memo: '学園祭でゲームを展示した' });
    expect(q.value).toEqual({
      questions: ['何を作りましたか？', 'なぜ？'],
      remaining: AI_ASSIST_DAILY_CALLS - 1,
    });
    const d = await ask('interview-draft', {
      memo: '学園祭でゲームを展示した',
      answers: [
        { question: '何を作りましたか？', answer: '2D のアクション' },
        { question: 'なぜ？', answer: '' },
      ],
    });
    expect(d.status).toBe(200);
    const sent = (await fixture<{ messages: { content: string }[][] }>('state')).messages.at(-1)![1]
      .content;
    expect(sent).toContain('答え：2D のアクション');
    expect(sent).not.toContain('質問：なぜ？');
    // 材料の中の区切りは、入れ子・空白つきでも残らない（囲みの外に出られない）。
    await ask('interview', { memo: 'a <mate<material>rial> b </material > c' });
    const wrapped = (await fixture<{ messages: { content: string }[][] }>('state')).messages.at(
      -1,
    )![1].content;
    expect(wrapped).toBe('<material>\na  b  c\n</material>');
    // 答えが 1 つも無ければ断る
    const none = await ask('interview-draft', {
      memo: 'x x',
      answers: [{ question: 'なぜ？', answer: ' ' }],
    });
    expect(none.status).toBe(422);
  });

  it('解説は公開中の記事だけ。記事の文脈を添えて送る', async () => {
    const missing = await ask('explain', {
      articleId: crypto.randomUUID(),
      selection: 'PhysicsMaterial2D',
    });
    expect(missing.status).toBe(404);
    const draft = await fixture<{ id: string; version: number }>('draft', {
      title: '壁の話',
      body: '前置き。\n\n摩擦 0 の PhysicsMaterial2D を壁にだけ付けました。',
    });
    const published = await fixture<{ contentId: string }>('article-publish', {
      id: draft.id,
      input: {
        expectedVersion: draft.version,
        confirmPublic: true,
        summary: '概要',
        tags: [],
        minutes: 1,
        mediaIds: [],
      },
    });
    // 他の学生も、公開中の記事なら解説を使える
    const r = await ask(
      'explain',
      { articleId: published.contentId, selection: 'PhysicsMaterial2D' },
      1,
    );
    expect(r.status).toBe(200);
    expect(r.value.text).toContain('摩擦');
    const sent = (await fixture<{ messages: { content: string }[][] }>('state')).messages.at(-1)![1]
      .content;
    expect(sent).toContain('記事のタイトル：壁の話');
    expect(sent).toContain('選んだ語句：「PhysicsMaterial2D」');
  });

  it('入力の形・長さが違えば、数えずに断る', async () => {
    for (const [feature, body] of [
      ['draft', { source: '短い' }],
      ['draft', { source: 'x'.repeat(4001) }],
      ['draft', { source: MEMO, extra: 1 }],
      ['suggest', { title: 'a', body: '短い' }],
      ['explain', { articleId: 'not-a-uuid', selection: 'x' }],
      ['interview', { memo: '\u0000ab' }],
    ] as const) {
      const r = await ask(feature, body);
      expect(r.status, feature + JSON.stringify(body).slice(0, 40)).toBe(422);
    }
    const unknown = await ask('translate', { source: MEMO });
    expect(unknown.status).toBe(404);
    const rows = await (await db()).prepare('SELECT COUNT(*) n FROM ai_assist_usage').first();
    expect(rows).toEqual({ n: 0 });
  });

  it('1 人 1 日の回数を超えたら 409 ai_limit。ほかの人は使える', async () => {
    await (
      await db()
    )
      .prepare('INSERT INTO ai_assist_usage(day,account_id,calls,neurons) VALUES(?,?,?,0)')
      .bind(utcDay(NOW), 'account-0', AI_ASSIST_DAILY_CALLS - 1)
      .run();
    const last = await ask('draft', { source: MEMO });
    expect(last.status).toBe(200);
    expect(last.value.remaining).toBe(0);
    const over = await ask('draft', { source: MEMO });
    expect(over).toEqual({ status: 409, value: { error: 'ai_limit' } });
    expect((await ask('draft', { source: MEMO }, 1)).status).toBe(200);
  });

  it('1 人 1 日の量を超えそうなら、AI を呼ばずに 409 ai_limit', async () => {
    await (
      await db()
    )
      .prepare('INSERT INTO ai_assist_usage(day,account_id,calls,neurons) VALUES(?,?,1,?)')
      .bind(utcDay(NOW), 'account-0', AI_ASSIST_PERSON_DAILY_NEURONS - 1)
      .run();
    const before = (await fixture<{ calls: number }>('state')).calls;
    expect(await ask('draft', { source: MEMO })).toEqual({
      status: 409,
      value: { error: 'ai_limit' },
    });
    expect((await fixture<{ calls: number }>('state')).calls).toBe(before);
    expect((await ask('draft', { source: MEMO }, 1)).status).toBe(200);
  });

  it('サイト全体の 1 日の量を超えたら 409 ai_busy', async () => {
    await (
      await db()
    )
      .prepare('INSERT INTO ai_assist_usage(day,account_id,calls,neurons) VALUES(?,?,1,?)')
      .bind(utcDay(NOW), 'account-1', AI_ASSIST_DAILY_NEURONS)
      .run();
    const before = (await fixture<{ calls: number }>('state')).calls;
    expect(await ask('draft', { source: MEMO })).toEqual({
      status: 409,
      value: { error: 'ai_busy' },
    });
    expect((await fixture<{ calls: number }>('state')).calls).toBe(before);
  });

  it('AI を呼んだ後の失敗は 503。課金されうるので回数と見積もりの量は残す', async () => {
    await mf.dispatchFetch(O + '/fixture/mode?mode=fail');
    expect((await ask('draft', { source: MEMO })).status).toBe(503);
    await mf.dispatchFetch(O + '/fixture/mode?mode=garbage');
    expect((await ask('draft', { source: MEMO })).status).toBe(503);
    const row = await (
      await db()
    )
      .prepare('SELECT calls,neurons FROM ai_assist_usage WHERE account_id=?')
      .bind('account-0')
      .first();
    // 応答なし（fail）は見積もりのまま、形にならない答え（garbage）は実際の 3 を数える。
    expect(row!.calls).toBe(2);
    expect(row!.neurons as number).toBeGreaterThan(3 + 50);
  });

  it('在籍期間の外では使えない', async () => {
    const d = await db();
    const saved = await d
      .prepare("SELECT * FROM private_enrollment_periods WHERE owner_account_id='account-1'")
      .all();
    await d
      .prepare("DELETE FROM private_enrollment_periods WHERE owner_account_id='account-1'")
      .run();
    try {
      expect(await ask('draft', { source: MEMO }, 1)).toEqual({
        status: 403,
        value: { error: 'not_enrolled' },
      });
    } finally {
      for (const row of saved.results as Record<string, unknown>[]) {
        const keys = Object.keys(row);
        await d
          .prepare(
            `INSERT INTO private_enrollment_periods(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`,
          )
          .bind(...keys.map((k) => row[k]))
          .run();
      }
    }
  });

  it('AI の binding が無い環境では 503（回数は数えない）', async () => {
    const response = await mf.dispatchFetch(O + '/api/private/ai-assist/draft?noai=1', {
      method: 'POST',
      headers: { ...h(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: MEMO }),
    });
    expect(response.status).toBe(503);
    expect(await (await db()).prepare('SELECT COUNT(*) n FROM ai_assist_usage').first()).toEqual({
      n: 0,
    });
  });

  it('GET は 405、古い行は cron で消える', async () => {
    const r = await mf.dispatchFetch(O + '/api/private/ai-assist/draft', { headers: h() });
    expect(r.status).toBe(405);
    await (
      await db()
    )
      .prepare('INSERT INTO ai_assist_usage(day,account_id,calls,neurons) VALUES(?,?,1,1)')
      .bind(utcDay(NOW - 40 * 86_400_000), 'account-0')
      .run();
    await mf.dispatchFetch(O + '/fixture/prune');
    expect(await (await db()).prepare('SELECT COUNT(*) n FROM ai_assist_usage').first()).toEqual({
      n: 0,
    });
  });

  // 最後に置く：セッションの最終利用の時刻が進み、それより前の時刻の要求は通らなくなるため
  it('次の日（UTC）は回数が戻る', async () => {
    await (
      await db()
    )
      .prepare('INSERT INTO ai_assist_usage(day,account_id,calls,neurons) VALUES(?,?,?,0)')
      .bind(utcDay(NOW), 'account-0', AI_ASSIST_DAILY_CALLS)
      .run();
    expect((await ask('draft', { source: MEMO })).status).toBe(409);
    const tomorrow = await ask('draft', { source: MEMO }, 0, {
      'X-Test-Now': String(NOW + 86_400_000),
    });
    expect(tomorrow.status).toBe(200);
    expect(tomorrow.value.remaining).toBe(AI_ASSIST_DAILY_CALLS - 1);
  });
});

describe('splitDraft', () => {
  it('1 行目の見出しをタイトルにし、囲みを外す', () => {
    expect(splitDraft('# 題\n\n本文')).toEqual({ title: '題', body: '本文' });
    expect(splitDraft('本文だけ')).toEqual({ title: '', body: '本文だけ' });
    expect(splitDraft('# 題だけ')).toBeNull();
  });
});
