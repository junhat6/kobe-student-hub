/**
 * AI の書く手伝い（DECISIONS 2026-12-07）。画面と Worker が同じ形・上限を使う。
 *
 * - draft：雑なメモ・エラーログ・GitHub の PR の URL から記事の下書きを作る
 * - suggest：タイトル案・タグ・3 行の概要・X に投稿する紹介文を提案する
 * - interview：テーマやメモから、本人にしか答えられない質問を 3〜5 個作る
 * - interview-draft：質問への答えから下書きを作る
 * - explain：公開記事の中で選んだ語句を、その記事の文脈で解説する
 *
 * 文章が AI に送られるのは本人がボタンを押したときだけ。本文・応答はサーバーに残さない（回数と量だけ数える）。
 */
export const AI_ASSIST_PATH = '/api/private/ai-assist';
export const AI_ASSIST_FEATURES = [
  'draft',
  'suggest',
  'interview',
  'interview-draft',
  'explain',
] as const;
export type AiAssistFeature = (typeof AI_ASSIST_FEATURES)[number];
export const isAiAssistFeature = (v: unknown): v is AiAssistFeature =>
  typeof v === 'string' && (AI_ASSIST_FEATURES as readonly string[]).includes(v);

/** 1 人 1 日（UTC）の回数。すべての手伝いと AI と話して書く会話で合わせて数える（会話のため 30 から上げた）。 */
export const AI_ASSIST_DAILY_CALLS = 40;
/** 入力の長さ（文字数）の上限。 */
export const AI_ASSIST_LIMITS = {
  source: 4000,
  title: 200,
  body: 8000,
  memo: 1500,
  question: 200,
  answer: 800,
  answers: 5,
  selection: 120,
} as const;
/** 要求の JSON の上限（バイト）。上の上限を満たす入力が UTF-8 と JSON の escape で収まる大きさ。 */
export const AI_ASSIST_BODY_BYTES = 64 * 1024;

export type AiAssistInput =
  | { feature: 'draft'; source: string }
  | { feature: 'suggest'; title: string; body: string }
  | { feature: 'interview'; memo: string }
  | {
      feature: 'interview-draft';
      memo: string;
      answers: { question: string; answer: string }[];
    }
  | { feature: 'explain'; articleId: string; selection: string };

export interface AiDraftResult {
  title: string;
  body: string;
  remaining: number;
}
export interface AiSuggestResult {
  titles: string[];
  tags: string[];
  summary: string;
  share: string;
  remaining: number;
}
export interface AiInterviewResult {
  questions: string[];
  remaining: number;
}
export interface AiExplainResult {
  text: string;
  remaining: number;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const length = (v: string) => Array.from(v).length;
/** 改行・タブは許し、ほかの制御文字は断る。`min` 文字以上 `max` 文字以下。 */
export function aiText(v: unknown, max: number, min = 0): v is string {
  return (
    typeof v === 'string' &&
    v.length <= max * 2 &&
    !CONTROL.test(v) &&
    length(v) <= max &&
    length(v.trim()) >= min
  );
}
const exactKeys = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

/** 送られた JSON を、機能ごとの決まった形に確かめる。少しでも違えば null。 */
export function parseAiAssistInput(feature: AiAssistFeature, value: unknown): AiAssistInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const L = AI_ASSIST_LIMITS;
  switch (feature) {
    case 'draft':
      return exactKeys(v, ['source']) && aiText(v.source, L.source, 10)
        ? { feature, source: v.source }
        : null;
    case 'suggest':
      return exactKeys(v, ['title', 'body']) &&
        aiText(v.title, L.title) &&
        aiText(v.body, L.body, 30)
        ? { feature, title: v.title, body: v.body }
        : null;
    case 'interview':
      return exactKeys(v, ['memo']) && aiText(v.memo, L.memo, 2) ? { feature, memo: v.memo } : null;
    case 'interview-draft': {
      if (!exactKeys(v, ['memo', 'answers']) || !aiText(v.memo, L.memo, 2)) return null;
      if (!Array.isArray(v.answers) || v.answers.length < 1 || v.answers.length > L.answers)
        return null;
      const answers: { question: string; answer: string }[] = [];
      for (const a of v.answers) {
        if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
        const r = a as Record<string, unknown>;
        if (
          !exactKeys(r, ['question', 'answer']) ||
          !aiText(r.question, L.question, 1) ||
          !aiText(r.answer, L.answer)
        )
          return null;
        answers.push({ question: r.question, answer: r.answer });
      }
      if (!answers.some((a) => a.answer.trim())) return null;
      return { feature, memo: v.memo, answers };
    }
    case 'explain':
      return exactKeys(v, ['articleId', 'selection']) &&
        typeof v.articleId === 'string' &&
        UUID.test(v.articleId) &&
        aiText(v.selection, L.selection, 1)
        ? { feature, articleId: v.articleId, selection: v.selection }
        : null;
  }
}

// Not tied to today's limit: a tab loaded before the limit changes must still accept the answer.
const remaining = (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1000;
const strings = (v: unknown, max: number, each: number) =>
  Array.isArray(v) && v.length <= max && v.every((s) => aiText(s, each, 1));
const isObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function isAiDraftResult(v: unknown): v is AiDraftResult {
  return (
    isObject(v) &&
    exactKeys(v, ['title', 'body', 'remaining']) &&
    aiText(v.title, 200) &&
    aiText(v.body, 20000, 1) &&
    remaining(v.remaining)
  );
}
export function isAiSuggestResult(v: unknown): v is AiSuggestResult {
  return (
    isObject(v) &&
    exactKeys(v, ['titles', 'tags', 'summary', 'share', 'remaining']) &&
    strings(v.titles, 3, 80) &&
    strings(v.tags, 5, 24) &&
    aiText(v.summary, 300) &&
    aiText(v.share, 200) &&
    remaining(v.remaining)
  );
}
export function isAiInterviewResult(v: unknown): v is AiInterviewResult {
  return (
    isObject(v) &&
    exactKeys(v, ['questions', 'remaining']) &&
    Array.isArray(v.questions) &&
    v.questions.length >= 1 &&
    strings(v.questions, AI_ASSIST_LIMITS.answers, AI_ASSIST_LIMITS.question) &&
    remaining(v.remaining)
  );
}
export function isAiExplainResult(v: unknown): v is AiExplainResult {
  return (
    isObject(v) &&
    exactKeys(v, ['text', 'remaining']) &&
    aiText(v.text, 600, 1) &&
    remaining(v.remaining)
  );
}

/** 断られたときの理由（409 の本文）。 */
export type AiAssistRefusal = 'ai_limit' | 'ai_busy';
