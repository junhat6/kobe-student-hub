// コメント（DECISIONS 2026-11-29）の公開 DTO と本人・運営の DTO。対象は種類＋ID で持つ：記事と、Q&A の質問・回答
// （DECISIONS 2026-11-30）。種類を足すときは CommentTargetKind に値を足し、worker/comments.ts の TARGETS に同じ形の定義を足す。

export type CommentTargetKind = 'article' | 'question' | 'answer';
export const COMMENT_TARGET_KINDS: readonly CommentTargetKind[] = ['article', 'question', 'answer'];
export const isCommentTargetKind = (v: unknown): v is CommentTargetKind =>
  v === 'article' || v === 'question' || v === 'answer';
/** 印・運営画面から開くページ。回答へのコメントは、その質問のページ。 */
export const commentTargetPath = (kind: CommentTargetKind, linkId: string) =>
  (kind === 'article' ? '/articles/' : '/questions/') + linkId;

/** 本文の上限（文字）。表の CHECK と同じ。 */
export const COMMENT_MAX_CHARS = 1000;
/** 通報の理由。表の CHECK と同じ列挙で、自由記述は受け取らない。 */
export const COMMENT_REPORT_REASONS = ['spam', 'harassment', 'privacy', 'other'] as const;
export type CommentReportReason = (typeof COMMENT_REPORT_REASONS)[number];

export interface PublicCommentAuthor {
  id: string;
  name: string;
  department: string;
  year: string;
  initials: string;
}

/** 公開のコメント。消したものは返信が残るときだけ、本文・作者なしで出る。 */
export type PublicComment =
  | {
      id: string;
      parentId: string | null;
      body: string;
      createdAt: number;
      author: PublicCommentAuthor;
      deleted?: undefined;
    }
  | { id: string; parentId: null; deleted: true; createdAt: number };

export interface PublicComments {
  comments: PublicComment[];
}

/** ログインした読み手が見るもの：公開の一覧に、自分のコメント・通報済み・（書き手なら）隠したコメントを足す。 */
export interface ViewerComments extends PublicComments {
  /** 自分が書いた表示中のコメントの ID（消すボタンを出す）。 */
  mine: string[];
  /** 自分が通報したコメントの ID。 */
  reported: string[];
  /** 対象（記事）の書き手か。書き手は表示中のコメントを隠し、隠したものを戻せる。 */
  owner: boolean;
  /** 書き手が隠したコメント（書き手にだけ返す）。 */
  hidden: Extract<PublicComment, { deleted?: undefined }>[];
}

/** 書き手に届く印：自分の記事へのコメントと、自分のコメントへの返信。 */
export interface CommentNotice {
  id: string;
  kind: 'comment' | 'reply';
  targetKind: CommentTargetKind;
  targetId: string;
  /** 開くページの対象（記事・質問）。回答へのコメントなら、その質問。 */
  linkId: string;
  title: string;
  authorName: string;
  createdAt: number;
}

export type CommentModerationStatus =
  'visible' | 'hidden_by_owner' | 'hidden_by_reports' | 'hidden_by_operator';

/** 運営が見る通報つきのコメント。 */
export interface CommentModerationCase {
  id: string;
  targetKind: CommentTargetKind;
  targetId: string;
  linkId: string;
  title: string;
  body: string;
  status: CommentModerationStatus | 'deleted';
  reportCount: number;
  reasons: Partial<Record<CommentReportReason, number>>;
  latestReportAt: number;
}
