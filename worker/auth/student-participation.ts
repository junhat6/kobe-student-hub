import { NEWSROOM_ACCOUNT_ID } from './newsroom-scope';
import {
  liveSessionSql,
  liveRestrictedSessionSql,
  liveSessionBindings,
  type SessionStorageProof,
} from './session-guard';

// Identity/session authority and participation are distinct. Never use public year labels.
export const periodSql = `EXISTS(SELECT 1 FROM private_enrollment_periods e WHERE e.owner_account_id=? AND e.policy_version=1 AND e.starts_at_ms<=? AND e.ends_at_ms>? AND e.updated_at_ms<=?)`;
export const liveStudentSessionSql = `(${liveSessionSql} AND ${periodSql})`;
export function liveStudentRestrictedSessionSql(p: SessionStorageProof) {
  return `(${liveRestrictedSessionSql(p)} AND ${periodSql})`;
}
/** One freshly sampled server time is bound to both final session and enrollment predicates. */
export function liveStudentSessionBindings(p: SessionStorageProof) {
  const now = p.clock();
  // liveSessionBindings validates the same timestamp against the inspected proof.
  return [...liveSessionBindings({ ...p, clock: () => now }), p.accountId, now, now, now];
}
/**
 * 記事の下書きを書く文の資格。在籍中の学生に加えて、Hub の AI 記者の1アカウントを認める（在籍期間を持たないため）。
 * AI 記者がブラウザのセッションで届くのは記事の下書きの口だけ（newsroom-scope.ts、SessionStore が断る）。
 * 公開・コメント・いいね・作品・Q&A の文は今までどおり liveStudentSessionSql を使い、AI 記者を通さない。
 */
const authorPeriodSql = `(${periodSql} OR ?='${NEWSROOM_ACCOUNT_ID}')`;
export const liveAuthorSessionSql = `(${liveSessionSql} AND ${authorPeriodSql})`;
export function liveAuthorRestrictedSessionSql(p: SessionStorageProof) {
  return `(${liveRestrictedSessionSql(p)} AND ${authorPeriodSql})`;
}
export function liveAuthorSessionBindings(p: SessionStorageProof) {
  return [...liveStudentSessionBindings(p), p.accountId];
}
