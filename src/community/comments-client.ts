import { BoundedReadError, boundedReadFailure, readBoundedJson } from '../shared/http-client';
import {
  COMMENT_MAX_CHARS,
  COMMENT_REPORT_REASONS,
  type CommentModerationCase,
  type CommentNotice,
  type CommentReportReason,
  isCommentTargetKind,
  type CommentTargetKind,
  type PublicComment,
  type ViewerComments,
} from '../comment-types';

// コメントの API を読む・書く（DECISIONS 2026-11-29）。返ってきた形を確かめてから画面に渡す。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CSRF = /^[A-Za-z0-9_-]{43}$/;
const MAX_LIST = 200;
const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, n: number): v is string =>
  typeof v === 'string' && Array.from(v).length <= n;
const ms = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 253402300799999;
const id = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export type ShownComment = Extract<PublicComment, { deleted?: undefined }>;
function shownComment(v: unknown): v is ShownComment {
  if (!obj(v) || !id(v.id) || !ms(v.createdAt) || v.deleted !== undefined) return false;
  if (v.parentId !== null && !id(v.parentId)) return false;
  const a = v.author;
  return (
    str(v.body, COMMENT_MAX_CHARS) &&
    !!v.body.trim() &&
    obj(a) &&
    typeof a.id === 'string' &&
    SLUG.test(a.id) &&
    str(a.name, 80) &&
    str(a.department, 80) &&
    str(a.year, 32) &&
    str(a.initials, 8)
  );
}
function publicComment(v: unknown): v is PublicComment {
  if (obj(v) && v.deleted === true)
    return id(v.id) && v.parentId === null && ms(v.createdAt) && Object.keys(v).length === 4;
  return shownComment(v);
}
function comments(v: unknown): PublicComment[] {
  if (!obj(v) || !Array.isArray(v.comments) || v.comments.length > MAX_LIST)
    throw new BoundedReadError();
  if (!v.comments.every(publicComment)) throw new BoundedReadError();
  return v.comments;
}
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_LIST && v.every(id);

export type PostFailure = 'limited' | 'signed-out' | 'unavailable';
export class CommentPostError extends Error {
  constructor(readonly reason: PostFailure) {
    super('コメントを送れませんでした。');
    this.name = 'CommentPostError';
  }
}

export function createCommentsClient(fetcher: typeof fetch = fetch) {
  const base = (kind: CommentTargetKind, target: string) => {
    if (!id(target)) throw new BoundedReadError('missing');
    return `${kind}/${target}`;
  };
  const write = (csrf: string) => {
    if (!CSRF.test(csrf)) throw new BoundedReadError('signed-out');
    return csrf;
  };
  return {
    /** 誰でも読める一覧（cookie を送らない）。 */
    async readPublic(kind: CommentTargetKind, target: string, signal?: AbortSignal) {
      return comments(
        await readBoundedJson('/api/comments/' + base(kind, target), {
          fetcher,
          credentials: 'omit',
          maxBytes: 1024 * 1024,
          signal,
        }),
      );
    },
    /** ログインした読み手の一覧。 */
    async readViewer(
      kind: CommentTargetKind,
      target: string,
      signal?: AbortSignal,
    ): Promise<ViewerComments> {
      const v = await readBoundedJson('/api/private/comments/' + base(kind, target), {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 2 * 1024 * 1024,
        signal,
      });
      const list = comments(v);
      if (
        !obj(v) ||
        !ids(v.mine) ||
        !ids(v.reported) ||
        typeof v.owner !== 'boolean' ||
        !Array.isArray(v.hidden) ||
        v.hidden.length > MAX_LIST ||
        !v.hidden.every(shownComment)
      )
        throw new BoundedReadError();
      return {
        comments: list,
        mine: v.mine,
        reported: v.reported,
        owner: v.owner,
        hidden: v.hidden,
      };
    },
    async post(
      csrf: string,
      kind: CommentTargetKind,
      target: string,
      body: string,
      parentId?: string,
    ): Promise<ShownComment> {
      try {
        const v = await readBoundedJson('/api/private/comments/' + base(kind, target), {
          fetcher,
          credentials: 'same-origin',
          method: 'POST',
          csrf: write(csrf),
          body: parentId ? { body, parentId } : { body },
          status: 201,
          maxBytes: 16 * 1024,
        });
        if (!obj(v) || !shownComment(v.comment)) throw new BoundedReadError();
        return v.comment;
      } catch (error) {
        const kind = boundedReadFailure(error);
        throw new CommentPostError(
          kind === 'conflict' ? 'limited' : kind === 'signed-out' ? 'signed-out' : 'unavailable',
        );
      }
    },
    async remove(csrf: string, comment: string) {
      if (!id(comment)) throw new BoundedReadError('missing');
      const v = await readBoundedJson('/api/private/comments/' + comment, {
        fetcher,
        credentials: 'same-origin',
        method: 'DELETE',
        csrf: write(csrf),
        maxBytes: 1024,
      });
      if (!obj(v) || v.deleted !== true) throw new BoundedReadError();
    },
    async setHidden(csrf: string, comment: string, hidden: boolean) {
      if (!id(comment)) throw new BoundedReadError('missing');
      const v = await readBoundedJson('/api/private/comments/' + comment + '/hidden', {
        fetcher,
        credentials: 'same-origin',
        method: 'PUT',
        csrf: write(csrf),
        body: { hidden },
        maxBytes: 1024,
      });
      if (!obj(v) || v.hidden !== hidden) throw new BoundedReadError();
    },
    async report(csrf: string, comment: string, reason: CommentReportReason) {
      if (!id(comment) || !COMMENT_REPORT_REASONS.includes(reason))
        throw new BoundedReadError('missing');
      const v = await readBoundedJson('/api/private/comments/' + comment + '/report', {
        fetcher,
        credentials: 'same-origin',
        method: 'POST',
        csrf: write(csrf),
        body: { reason },
        maxBytes: 1024,
      });
      if (!obj(v) || v.received !== true) throw new BoundedReadError();
    },
    async notices(signal?: AbortSignal): Promise<CommentNotice[]> {
      const v = await readBoundedJson('/api/private/comment-notices', {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 64 * 1024,
        signal,
      });
      if (!obj(v) || !Array.isArray(v.notices) || v.notices.length > 20)
        throw new BoundedReadError();
      for (const n of v.notices)
        if (
          !obj(n) ||
          !id(n.id) ||
          (n.kind !== 'comment' && n.kind !== 'reply') ||
          !isCommentTargetKind(n.targetKind) ||
          !id(n.targetId) ||
          !id(n.linkId) ||
          !str(n.title, 200) ||
          !str(n.authorName, 80) ||
          !ms(n.createdAt)
        )
          throw new BoundedReadError();
      return v.notices as CommentNotice[];
    },
    async moderationQueue(): Promise<CommentModerationCase[]> {
      const v = await readBoundedJson('/api/private/comment-moderation', {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 256 * 1024,
      });
      if (!obj(v) || !Array.isArray(v.cases) || v.cases.length > 30) throw new BoundedReadError();
      for (const c of v.cases)
        if (
          !obj(c) ||
          !id(c.id) ||
          !id(c.targetId) ||
          !id(c.linkId) ||
          !isCommentTargetKind(c.targetKind) ||
          !str(c.title, 200) ||
          !str(c.body, COMMENT_MAX_CHARS) ||
          typeof c.status !== 'string' ||
          !Number.isSafeInteger(c.reportCount) ||
          !ms(c.latestReportAt) ||
          !obj(c.reasons)
        )
          throw new BoundedReadError();
      return v.cases as CommentModerationCase[];
    },
    async decide(csrf: string, comment: string, action: 'hide' | 'restore') {
      if (!id(comment)) throw new BoundedReadError('missing');
      const v = await readBoundedJson('/api/private/comment-moderation/' + comment, {
        fetcher,
        credentials: 'same-origin',
        method: 'POST',
        csrf: write(csrf),
        body: { action },
        maxBytes: 1024,
      });
      if (!obj(v) || typeof v.status !== 'string') throw new BoundedReadError();
      return v.status;
    },
  };
}
