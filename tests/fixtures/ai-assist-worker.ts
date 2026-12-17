import { createAiAssistHandler } from '../../worker/ai-assist';
import { createWritingChatHandler } from '../../worker/writing-chat';
import { pruneAiAssistUsage } from '../../worker/ai-assist-usage';
import { createFixtureSession } from '../helpers/coordinated-fixture';
import { ArticlePublicationStore } from '../../worker/publication';
import { PrivateDraftStore } from '../../worker/drafts';

// Test-only fake Workers AI, GitHub API and Analytics Engine for the AI writing help.
const ORIGIN = 'https://app.example.invalid';
let mode: 'ok' | 'fail' | 'garbage' = 'ok';
const seen = {
  calls: 0,
  messages: [] as { role: string; content: string }[][],
  fetched: [] as string[],
};
const points: { indexes: string[]; blobs: string[]; doubles: number[] }[] = [];

const ai = {
  async run(_model: string, input: { messages: { role: string; content: string }[] }) {
    seen.calls++;
    seen.messages.push(input.messages);
    if (mode === 'fail') throw new Error('synthetic AI failure');
    if (mode === 'garbage') return { response: '', usage: { neurons: 3 } };
    const system = input.messages[0].content;
    const usage = { neurons: 12.5, prompt_tokens: 100, completion_tokens: 200 };
    if (system.includes('タイトル案を 3 つ'))
      return {
        response: {
          titles: ['案1', '案2', '案3', '案4'],
          tags: ['#Unity', 'C#', 'Unity'],
          summary: ['一文目です。', '二文目です。', '三文目です。'],
          share: '書きました',
        },
        usage,
      };
    if (system.includes('質問を 3〜5 個'))
      return { response: JSON.stringify({ questions: ['何を作りましたか？', 'なぜ？'] }), usage };
    if (system.includes('一緒に書く編集者'))
      return {
        response: {
          reply: '<b>作ったもの</b>を教えてくれてありがとうございます。どこで詰まりましたか？',
          title: '# 架空の制作記録',
          tags: ['#Unity', 'Unity', 'C#'],
          sections: [
            { heading: '## 作ったもの', body: '架空の 2D ゲームを作りました。' },
            { heading: '', body: '見出しの無い節は捨てる' },
          ],
        },
        usage,
      };
    if (system.includes('語句をやさしく説明'))
      return { response: 'この記事では、壁の摩擦をなくす設定のことです。', usage };
    return {
      response:
        '```markdown\n# 壁に引っかかる問題を直した\n\n## 起きたこと\n本文です。\n（AIメモ：ここに手順を書く）\n```',
      usage,
    };
  },
} as unknown as Ai;
const usage = {
  writeDataPoint(p: { indexes: string[]; blobs: string[]; doubles: number[] }) {
    points.push(p);
  },
} as unknown as AnalyticsEngineDataset;
const github: typeof fetch = async (input) => {
  const url = String(input);
  seen.fetched.push(url);
  if (url.endsWith('/files?per_page=30'))
    return Response.json([{ filename: 'src/Player.cs', additions: 3, deletions: 1 }]);
  if (url.startsWith('https://api.github.com/repos/'))
    return Response.json({ title: 'Fix wall sticking', body: 'Use a zero friction material.' });
  return new Response('no', { status: 404 });
};

export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const url = new URL(request.url);
    const now = Number(request.headers.get('X-Test-Now') ?? 1800000000000);
    if (url.pathname === '/fixture/mode') {
      mode = (url.searchParams.get('mode') as typeof mode) ?? 'ok';
      return Response.json({ mode });
    }
    if (url.pathname === '/fixture/state') return Response.json({ ...seen, points });
    if (url.pathname === '/fixture/prune') {
      await pruneAiAssistUsage(env.DB, now);
      return Response.json({ ok: true });
    }
    if (url.pathname === '/fixture/session')
      return Response.json(
        await createFixtureSession(env.DB, ORIGIN, () => now, {
          provider: 'google',
          subject: 'subject-' + request.headers.get('X-Test-Who'),
          email: 'fixture@st.kobedenshi.ac.jp',
        }),
      );
    if (url.pathname === '/fixture/draft')
      return Response.json(
        await new PrivateDraftStore(env.DB, ORIGIN, () => now).create(
          request,
          await request.json(),
        ),
      );
    if (url.pathname === '/fixture/article-publish') {
      const v = (await request.json()) as { id: string; input: unknown };
      return Response.json(
        await new ArticlePublicationStore(env.DB, ORIGIN, () => now).publish(
          request,
          v.id,
          v.input,
        ),
      );
    }
    const bindings = url.searchParams.has('noai') ? { USAGE: usage } : { AI: ai, USAGE: usage };
    const target = url.searchParams.has('noai')
      ? new Request(ORIGIN + url.pathname, request)
      : request;
    if (
      url.pathname === '/api/private/writing-chat' ||
      url.pathname.startsWith('/api/private/writing-chat/')
    ) {
      const chat = await createWritingChatHandler(env.DB, ORIGIN, bindings, () => now)(target);
      return chat ?? new Response('not found', { status: 404 });
    }
    const response = await createAiAssistHandler(
      env.DB,
      ORIGIN,
      bindings,
      () => now,
      github,
    )(target);
    return response ?? new Response('not found', { status: 404 });
  },
};
