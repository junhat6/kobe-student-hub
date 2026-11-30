// Q&A（DECISIONS 2026-11-30「Q&A」）の公開 DTO と本人の DTO。形は Apache Answer（Apache-2.0）に寄せる：
// 質問・回答・質問者が選ぶベストアンサー・回答への投票（1人1票の上か下）。コメントの部品（通報の理由・作者の形）を使い回す。
import type { PublicCommentAuthor, CommentReportReason } from './comment-types';
import type { AiDisclosureLevel } from './shared/ai-disclosure';

export const QUESTION_TITLE_MAX = 120;
export const QA_BODY_MAX = 10000;
export const QA_TAG_MAX = 5;
export type QaAuthor = PublicCommentAuthor;
export type QaReportReason = CommentReportReason;

/** 公開の段階。'none' は出さない（記事・作品の「AI による生成」と同じ）。 */
export type QaAiLevel = Exclude<AiDisclosureLevel, 'none'>;

/** 一覧のカード：タイトルとタグ、回答数・解決済みかだけ。本文は詳細で読む。 */
export interface PublicQuestionCard {
  id: string;
  title: string;
  tags: string[];
  answerCount: number;
  solved: boolean;
  publishedAt: number;
  author: QaAuthor;
  ai?: QaAiLevel;
}
export interface PublicQuestionList {
  questions: PublicQuestionCard[];
}

export interface PublicAnswer {
  id: string;
  body: string;
  score: number;
  accepted: boolean;
  publishedAt: number;
  updatedAt: number;
  author: QaAuthor;
  ai?: QaAiLevel;
}
export interface PublicQuestion {
  id: string;
  title: string;
  body: string;
  tags: string[];
  publishedAt: number;
  updatedAt: number;
  author: QaAuthor;
  ai?: QaAiLevel;
  acceptedAnswerId: string | null;
  /** ベストアンサーが先、そのあとは投票の合計の多い順、同じなら古い順。 */
  answers: PublicAnswer[];
}

/** ログインした読み手に足すもの：自分が質問者か、自分の回答・下書き、自分の票、通報済み。 */
export interface ViewerQuestion {
  owner: boolean;
  /** 自分の公開中の回答の ID（直す・消すを出す）。 */
  myAnswerId: string | null;
  /** 自分のこの質問への回答の下書き（あれば）。公開は本人がここから押す。 */
  myDraft: OwnAnswerDraft | null;
  votes: Record<string, 1 | -1>;
  reported: { question: boolean; answers: string[] };
}

export interface OwnQuestionDraft {
  id: string;
  title: string;
  body: string;
  tags: string[];
  aiLevel: AiDisclosureLevel;
  byAgent: boolean;
  status: 'draft' | 'published';
  version: number;
  updatedAt: number;
}
export interface OwnAnswerDraft {
  id: string;
  questionId: string;
  questionTitle: string;
  body: string;
  aiLevel: AiDisclosureLevel;
  byAgent: boolean;
  status: 'draft' | 'published';
  version: number;
  updatedAt: number;
}
/** 本人の Q&A：書きかけと公開中（消したもの・隠されたものは出さない）。 */
export interface OwnQa {
  questions: OwnQuestionDraft[];
  answers: OwnAnswerDraft[];
}

/** ベルに届く印：自分の質問への回答と、自分の回答がベストアンサーに選ばれたこと。 */
export interface QaNotice {
  id: string;
  kind: 'answer' | 'accepted';
  questionId: string;
  answerId: string;
  title: string;
  authorName: string;
  createdAt: number;
}

export type QaModerationStatus = 'published' | 'hidden_by_reports' | 'hidden_by_operator';
export interface QaModerationCase {
  kind: 'question' | 'answer';
  id: string;
  questionId: string;
  title: string;
  body: string;
  status: QaModerationStatus | 'deleted' | 'draft';
  reportCount: number;
  reasons: Partial<Record<QaReportReason, number>>;
  latestReportAt: number;
}

/** タグ：NFKC・前後の空白を落とし、1〜24 文字、5 つまで、重複なし、並びは保つ。 */
export function qaTags(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > QA_TAG_MAX) return null;
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length > 128) return null;
    const tag = raw.normalize('NFKC').trim();
    if (
      !tag ||
      Array.from(tag).length > 24 ||
      /[\p{Cc}\p{Cf}]/u.test(tag) ||
      tag.includes('\0') ||
      tags.includes(tag)
    )
      return null;
    tags.push(tag);
  }
  return tags;
}
