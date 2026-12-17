import { createFixtureSession } from '../helpers/coordinated-fixture';
import { ArticlePublicationStore } from '../../worker/publication';
import { PrivateDraftStore } from '../../worker/drafts';
import { createAgentHandler } from '../../worker/agent/http';
import { ProjectStore } from '../../worker/projects';
import { AiDisclosureStore } from '../../worker/ai-disclosures';
import { createNewsroomHandler } from '../../worker/newsroom';
import { createWritingChatHandler } from '../../worker/writing-chat';
// Test-only fictional sessions. The agent handler is composed exactly as production does, enabled.
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const i = (await request.json()) as {
      action: string;
      now: number;
      who?: string;
      url?: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      input?: unknown;
      draft?: unknown;
      enrollment?: boolean;
      taste?: boolean;
      keyHash?: string;
      origin?: string;
      // 待ち受けの長さ（既定は 1 回だけ見て返す）と、呼び出し側が切れるまでの時間（実時間）。
      wait?: { waitMs: number; intervalMs: number };
      abortAfterMs?: number;
    };
    const origin = 'https://app.example.invalid';
    const clock = () => i.now;
    if (i.action === 'session')
      return Response.json(
        await createFixtureSession(
          env.DB,
          origin,
          clock,
          { provider: 'google', subject: 'subject-' + i.who, email: 'fixture@st.kobedenshi.ac.jp' },
          { enrollment: i.enrollment },
        ),
      );
    const abort = new AbortController();
    if (i.abortAfterMs !== undefined) setTimeout(() => abort.abort(), i.abortAfterMs);
    const target = new Request(i.url ?? origin + '/private/x', {
      method: i.method ?? 'GET',
      headers: i.headers,
      body: i.body,
      signal: abort.signal,
    });
    const wait = i.wait ?? { waitMs: 0, intervalMs: 1 };
    if (i.action === 'http') {
      const response = await createAgentHandler(
        env.DB,
        origin,
        // 待ち受けは 1 回だけ見て返す（時計は固定なので、待つ長さは回数で決まる）。
        { enabled: true, tasteEnabled: i.taste !== false, wait },
        clock,
      )(target);
      if (!response) return Response.json(null);
      return Response.json({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    }
    // AI と話して書く の画面の口（本人のセッション）。自分の AI の節が、開いている画面にどう読めるかを見る。
    if (i.action === 'writingChat') {
      const response = await createWritingChatHandler(env.DB, origin, {}, clock)(target);
      if (!response) return Response.json(null);
      return Response.json({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    }
    // Hub の AI 記者（worker/newsroom.ts）, composed as production does with the given key hash.
    if (i.action === 'newsroom') {
      const response = await createNewsroomHandler(
        env.DB,
        i.origin ?? origin,
        { NEWSROOM_KEY_SHA256: i.keyHash },
        clock,
        wait,
      )(target);
      if (!response) return Response.json(null);
      return Response.json({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    }
    // The public 「AI による生成」 level of published articles, as public pages read it.
    if (i.action === 'aiPublic')
      return Response.json(
        Object.fromEntries(
          await new AiDisclosureStore(env.DB, origin, clock).readPublic(i.input as string[], []),
        ),
      );
    if (i.action === 'readPublished')
      return Response.json(
        await new ArticlePublicationStore(env.DB, origin, clock).readPublished(i.draft),
      );
    if (i.action === 'disabled')
      return Response.json((await createAgentHandler(env.DB, origin, {}, clock)(target)) === null);
    if (i.action === 'create')
      return Response.json(
        await new PrivateDraftStore(env.DB, origin, clock).create(target, i.input),
      );
    if (i.action === 'publish')
      return Response.json(
        await new ArticlePublicationStore(env.DB, origin, clock).publish(target, i.draft, i.input),
      );
    if (i.action === 'project') {
      // A published project of the session's student (#276), made through the app's own store.
      const store = new ProjectStore(env.DB, origin, clock);
      const draft = await store.createDraft(target, i.input);
      if (!draft) return Response.json(null);
      return Response.json(
        await store.publish(
          new Request(origin + '/private/x', { method: 'POST', headers: i.headers }),
          draft.id,
          { expectedVersion: draft.version, confirmPublic: true },
        ),
      );
    }
    // #298: the app's own reads and publication of a project draft, to check what MCP wrote.
    if (i.action === 'projectDraft')
      return Response.json(
        await new ProjectStore(env.DB, origin, clock).createDraft(target, i.input),
      );
    if (i.action === 'projectRead')
      return Response.json(await new ProjectStore(env.DB, origin, clock).getDraft(target, i.draft));
    if (i.action === 'projectList')
      return Response.json(await new ProjectStore(env.DB, origin, clock).listDrafts(target));
    if (i.action === 'projectPublish')
      return Response.json(
        await new ProjectStore(env.DB, origin, clock).publish(target, i.draft, i.input),
      );
    if (i.action === 'journal') {
      const store = new ProjectStore(env.DB, origin, clock);
      return Response.json(await store.readPublishedPage(i.draft));
    }
    return Response.json(null, { status: 400 });
  },
};
