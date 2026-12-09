import { createNewsroomHandler } from '../../worker/newsroom';
import { createOrdinaryDraftHandler } from '../../worker/ordinary-drafts-http';
import { createEnrollmentHandler } from '../../worker/enrollment-http';
import { createPrivateSessionHandler } from '../../worker/session-http';
import { createAgentHandler } from '../../worker/agent/http';
// Hub の AI 記者のブラウザのセッション（worker/auth/newsroom-session.ts）。worker/index.ts と同じ順に組む。
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const i = (await request.json()) as {
      action: 'newsroom' | 'browser';
      now: number;
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      keyHash?: string;
    };
    const origin = 'https://app.example.invalid';
    const clock = () => i.now;
    const target = new Request(i.url, {
      method: i.method ?? 'GET',
      headers: i.headers,
      body: i.body,
    });
    const response =
      i.action === 'newsroom'
        ? await createNewsroomHandler(
            env.DB,
            origin,
            { NEWSROOM_KEY_SHA256: i.keyHash },
            clock,
          )(target)
        : ((await createAgentHandler(
            env.DB,
            origin,
            { enabled: true },
            clock,
          )(target.clone() as Request)) ??
          (await createPrivateSessionHandler(env.DB, origin, clock)(target)) ??
          (await createEnrollmentHandler(env.DB, origin, clock)(target)) ??
          (await createOrdinaryDraftHandler(env.DB, origin, { enabled: true }, clock)(target)));
    if (!response) return Response.json(null);
    return Response.json({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      setCookies: response.headers.getSetCookie(),
      body: await response.text(),
    });
  },
};
