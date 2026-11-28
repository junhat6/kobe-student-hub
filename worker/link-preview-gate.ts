import { SessionStore } from './auth/sessions';

/**
 * Whether the request carries a live session. Link cards use it only to let a signed-in writer's
 * draft preview fetch a URL no public page links yet (DECISIONS 2026-11-29). No account data is
 * read or written for the card; kept apart from link-preview.ts so that module holds no session.
 */
export function signedInGate(db: D1Database, origin: string) {
  const sessions = new SessionStore(db, origin);
  return async (request: Request) => (await sessions.storageAuthorization(request)) !== null;
}
