import { createFixtureSession } from '../helpers/coordinated-fixture';
import { PrivateDraftStore } from '../../worker/drafts';
import { ArticlePublicationStore } from '../../worker/publication';
import { PublicProfileStore } from '../../worker/public-profile';
import { createOrdinaryDraftHandler } from '../../worker/ordinary-drafts-http';
// Test-only fictional sessions and the production composition of the comment routes.
const origin = 'https://app.example.invalid';
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const url = new URL(request.url);
    const now = Number(request.headers.get('X-Test-Now') ?? 1800000000000);
    const clock = () => now;
    if (url.pathname === '/fixture/session')
      return Response.json(
        await createFixtureSession(env.DB, origin, clock, {
          provider: 'google',
          subject: 'subject-' + request.headers.get('X-Test-Who'),
          email: 'fixture@st.kobedenshi.ac.jp',
        }),
      );
    const target = new Request(origin + '/', {
      method: url.pathname === '/fixture/profile' ? 'POST' : 'POST',
      headers: request.headers,
    });
    if (url.pathname === '/fixture/profile')
      return Response.json(
        await new PublicProfileStore(env.DB, origin, clock).create(target, await request.json()),
      );
    if (url.pathname === '/fixture/article') {
      const input = (await request.json()) as { title: string };
      const draft = (await new PrivateDraftStore(env.DB, origin, clock).create(target, {
        title: input.title,
        body: '# Body',
      })) as { id: string } | null;
      if (!draft) return new Response('no draft', { status: 500 });
      return Response.json(
        await new ArticlePublicationStore(env.DB, origin, clock).publish(target, draft.id, {
          expectedVersion: 1,
          confirmPublic: true,
          summary: 'Summary',
          tags: [],
          minutes: 1,
        }),
      );
    }
    return (
      (await createOrdinaryDraftHandler(
        env.DB,
        origin,
        { enabled: true, operatorIds: ['account-1'] },
        clock,
      )(request)) ?? new Response('unmatched', { status: 418 })
    );
  },
};
