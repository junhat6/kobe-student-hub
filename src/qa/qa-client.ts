import { BoundedReadError, readBoundedJson } from '../shared/http-client';
import { isAiDisclosureLevel, type AiDisclosureLevel } from '../shared/ai-disclosure';
import {
  QA_BODY_MAX,
  QUESTION_TITLE_MAX,
  qaTags,
  type OwnAnswerDraft,
  type OwnQa,
  type OwnQuestionDraft,
  type PublicAnswer,
  type PublicQuestion,
  type PublicQuestionCard,
  type QaModerationCase,
  type QaNotice,
  type QaReportReason,
  type ViewerQuestion,
} from '../qa-types';

// Q&A の API を読む・書く（DECISIONS 2026-11-30）。返ってきた形を確かめてから画面に渡す。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CSRF = /^[A-Za-z0-9_-]{43}$/;
const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, n: number): v is string =>
  typeof v === 'string' && Array.from(v).length <= n;
const ms = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 253402300799999;
const id = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const ai = (v: unknown) => v === undefined || v === 'assisted' || v === 'generated';
const tags = (v: unknown): v is string[] => {
  const t = qaTags(v);
  return !!t && Array.isArray(v) && t.length === v.length && t.every((x, i) => x === v[i]);
};
function author(a: unknown) {
  return (
    obj(a) &&
    typeof a.id === 'string' &&
    SLUG.test(a.id) &&
    str(a.name, 80) &&
    str(a.department, 80) &&
    str(a.year, 32) &&
    str(a.initials, 8)
  );
}
export function validQuestionCard(v: unknown): v is PublicQuestionCard {
  return (
    obj(v) &&
    id(v.id) &&
    str(v.title, QUESTION_TITLE_MAX) &&
    !!v.title.trim() &&
    tags(v.tags) &&
    int(v.answerCount) &&
    v.answerCount >= 0 &&
    typeof v.solved === 'boolean' &&
    ms(v.publishedAt) &&
    author(v.author) &&
    ai(v.ai)
  );
}
function validAnswer(v: unknown): v is PublicAnswer {
  return (
    obj(v) &&
    id(v.id) &&
    str(v.body, QA_BODY_MAX) &&
    int(v.score) &&
    typeof v.accepted === 'boolean' &&
    ms(v.publishedAt) &&
    ms(v.updatedAt) &&
    author(v.author) &&
    ai(v.ai)
  );
}
function validQuestion(v: unknown): v is PublicQuestion {
  return (
    obj(v) &&
    id(v.id) &&
    str(v.title, QUESTION_TITLE_MAX) &&
    str(v.body, QA_BODY_MAX) &&
    tags(v.tags) &&
    ms(v.publishedAt) &&
    ms(v.updatedAt) &&
    author(v.author) &&
    ai(v.ai) &&
    (v.acceptedAnswerId === null || id(v.acceptedAnswerId)) &&
    Array.isArray(v.answers) &&
    v.answers.length <= 100 &&
    v.answers.every(validAnswer)
  );
}
function validOwnQuestion(v: unknown): v is OwnQuestionDraft {
  return (
    obj(v) &&
    id(v.id) &&
    str(v.title, QUESTION_TITLE_MAX) &&
    str(v.body, QA_BODY_MAX) &&
    tags(v.tags) &&
    isAiDisclosureLevel(v.aiLevel) &&
    typeof v.byAgent === 'boolean' &&
    (v.status === 'draft' || v.status === 'published') &&
    int(v.version) &&
    ms(v.updatedAt)
  );
}
function validOwnAnswer(v: unknown): v is OwnAnswerDraft {
  return (
    obj(v) &&
    id(v.id) &&
    id(v.questionId) &&
    str(v.questionTitle, QUESTION_TITLE_MAX) &&
    str(v.body, QA_BODY_MAX) &&
    isAiDisclosureLevel(v.aiLevel) &&
    typeof v.byAgent === 'boolean' &&
    (v.status === 'draft' || v.status === 'published') &&
    int(v.version) &&
    ms(v.updatedAt)
  );
}
function validViewer(v: unknown): v is ViewerQuestion {
  return (
    obj(v) &&
    typeof v.owner === 'boolean' &&
    (v.myAnswerId === null || id(v.myAnswerId)) &&
    (v.myDraft === null || validOwnAnswer(v.myDraft)) &&
    obj(v.votes) &&
    Object.entries(v.votes).every(([k, n]) => id(k) && (n === 1 || n === -1)) &&
    obj(v.reported) &&
    typeof v.reported.question === 'boolean' &&
    Array.isArray(v.reported.answers) &&
    v.reported.answers.every(id)
  );
}

export type QaWriteFailure =
  | 'limited'
  | 'version_conflict'
  | 'draft_limit'
  | 'profile_required'
  | 'already_answered'
  | 'empty_body'
  | 'signed-out'
  | 'missing'
  | 'unavailable';
export class QaWriteError extends Error {
  constructor(readonly reason: QaWriteFailure) {
    super('保存できませんでした。');
    this.name = 'QaWriteError';
  }
}
const CONFLICTS: Record<string, QaWriteFailure> = {
  qa_rate_limited: 'limited',
  version_conflict: 'version_conflict',
  qa_draft_limit: 'draft_limit',
  public_profile_required: 'profile_required',
  already_answered: 'already_answered',
  qa_body_required: 'empty_body',
};

export interface QuestionInput {
  title: string;
  body: string;
  tags: string[];
  aiLevel: AiDisclosureLevel;
}

export function createQaClient(fetcher: typeof fetch = fetch) {
  const csrfOf = (csrf: string) => {
    if (!CSRF.test(csrf)) throw new QaWriteError('signed-out');
    return csrf;
  };
  /** 書く操作。409 は本文の error で理由を分ける（それ以外は種類だけ）。 */
  async function write(
    csrf: string,
    path: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body: unknown,
    status = 200,
  ): Promise<Record<string, unknown>> {
    const token = csrfOf(csrf);
    let response: Response;
    try {
      response = await fetcher(path, {
        method,
        credentials: 'same-origin',
        headers: {
          Authorization: 'Bearer csrf.' + token,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new QaWriteError('unavailable');
    }
    const value = (await response
      .clone()
      .json()
      .catch(() => null)) as unknown;
    if (response.status === status && obj(value)) return value;
    if (response.status === 401) throw new QaWriteError('signed-out');
    if (response.status === 404) throw new QaWriteError('missing');
    if (response.status === 409 && obj(value) && typeof value.error === 'string')
      throw new QaWriteError(CONFLICTS[value.error] ?? 'unavailable');
    throw new QaWriteError('unavailable');
  }
  return {
    /** 誰でも読める一覧（cookie を送らない）。 */
    async list(
      filter: 'new' | 'unanswered' | 'solved',
      tag: string,
      signal?: AbortSignal,
    ): Promise<PublicQuestionCard[]> {
      const q = new URLSearchParams();
      if (filter !== 'new') q.set('filter', filter);
      if (tag) q.set('tag', tag);
      const v = await readBoundedJson('/api/questions' + (q.size ? '?' + q : ''), {
        fetcher,
        credentials: 'omit',
        maxBytes: 256 * 1024,
        signal,
      });
      if (!obj(v) || !Array.isArray(v.questions) || v.questions.length > 50)
        throw new BoundedReadError();
      if (!v.questions.every(validQuestionCard)) throw new BoundedReadError();
      return v.questions;
    },
    async read(questionId: string, signal?: AbortSignal): Promise<PublicQuestion> {
      if (!id(questionId)) throw new BoundedReadError('missing');
      const v = await readBoundedJson('/api/questions/' + questionId, {
        fetcher,
        credentials: 'omit',
        maxBytes: 2 * 1024 * 1024,
        signal,
      });
      if (!validQuestion(v)) throw new BoundedReadError();
      return v;
    },
    async viewer(questionId: string, signal?: AbortSignal): Promise<ViewerQuestion> {
      if (!id(questionId)) throw new BoundedReadError('missing');
      const v = await readBoundedJson(`/api/private/questions/${questionId}/viewer`, {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 128 * 1024,
        signal,
      });
      if (!validViewer(v)) throw new BoundedReadError();
      return v;
    },
    async own(signal?: AbortSignal): Promise<OwnQa> {
      const v = await readBoundedJson('/api/private/qa', {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 2 * 1024 * 1024,
        signal,
      });
      if (
        !obj(v) ||
        !Array.isArray(v.questions) ||
        !Array.isArray(v.answers) ||
        !v.questions.every(validOwnQuestion) ||
        !v.answers.every(validOwnAnswer)
      )
        throw new BoundedReadError();
      return { questions: v.questions, answers: v.answers };
    },
    async ownQuestion(questionId: string, signal?: AbortSignal): Promise<OwnQuestionDraft> {
      if (!id(questionId)) throw new BoundedReadError('missing');
      const v = await readBoundedJson('/api/private/questions/' + questionId, {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 128 * 1024,
        signal,
      });
      if (!validOwnQuestion(v)) throw new BoundedReadError();
      return v;
    },
    async createQuestion(csrf: string, input: QuestionInput): Promise<OwnQuestionDraft> {
      const v = await write(csrf, '/api/private/questions', 'POST', input, 201);
      if (!validOwnQuestion(v.question)) throw new QaWriteError('unavailable');
      return v.question;
    },
    async updateQuestion(
      csrf: string,
      questionId: string,
      input: QuestionInput,
      expectedVersion: number,
    ): Promise<OwnQuestionDraft> {
      if (!id(questionId)) throw new QaWriteError('missing');
      const v = await write(csrf, '/api/private/questions/' + questionId, 'PUT', {
        ...input,
        expectedVersion,
      });
      if (!validOwnQuestion(v.question)) throw new QaWriteError('unavailable');
      return v.question;
    },
    async publishQuestion(csrf: string, questionId: string, expectedVersion: number) {
      if (!id(questionId)) throw new QaWriteError('missing');
      const v = await write(csrf, `/api/private/questions/${questionId}/publish`, 'POST', {
        expectedVersion,
        confirmPublic: true,
      });
      if (!id(v.id)) throw new QaWriteError('unavailable');
      return v.id;
    },
    async removeQuestion(csrf: string, questionId: string) {
      if (!id(questionId)) throw new QaWriteError('missing');
      await write(csrf, '/api/private/questions/' + questionId, 'DELETE', undefined);
    },
    async createAnswer(
      csrf: string,
      questionId: string,
      body: string,
      aiLevel: AiDisclosureLevel,
    ): Promise<OwnAnswerDraft> {
      if (!id(questionId)) throw new QaWriteError('missing');
      const v = await write(
        csrf,
        `/api/private/questions/${questionId}/answers`,
        'POST',
        { body, aiLevel },
        201,
      );
      if (!validOwnAnswer(v.answer)) throw new QaWriteError('unavailable');
      return v.answer;
    },
    async updateAnswer(
      csrf: string,
      answerId: string,
      body: string,
      aiLevel: AiDisclosureLevel,
      expectedVersion: number,
    ): Promise<OwnAnswerDraft> {
      if (!id(answerId)) throw new QaWriteError('missing');
      const v = await write(csrf, '/api/private/answers/' + answerId, 'PUT', {
        body,
        aiLevel,
        expectedVersion,
      });
      if (!validOwnAnswer(v.answer)) throw new QaWriteError('unavailable');
      return v.answer;
    },
    async publishAnswer(csrf: string, answerId: string, expectedVersion: number) {
      if (!id(answerId)) throw new QaWriteError('missing');
      const v = await write(csrf, `/api/private/answers/${answerId}/publish`, 'POST', {
        expectedVersion,
        confirmPublic: true,
      });
      if (!id(v.id)) throw new QaWriteError('unavailable');
    },
    async removeAnswer(csrf: string, answerId: string) {
      if (!id(answerId)) throw new QaWriteError('missing');
      await write(csrf, '/api/private/answers/' + answerId, 'DELETE', undefined);
    },
    async vote(csrf: string, answerId: string, value: 1 | -1 | 0) {
      if (!id(answerId)) throw new QaWriteError('missing');
      const v = await write(csrf, `/api/private/answers/${answerId}/vote`, 'PUT', { value });
      if (!int(v.score) || (v.mine !== 1 && v.mine !== -1 && v.mine !== 0))
        throw new QaWriteError('unavailable');
      return { score: v.score, mine: v.mine as 1 | -1 | 0 };
    },
    async accept(csrf: string, questionId: string, answerId: string | null) {
      if (!id(questionId) || (answerId !== null && !id(answerId)))
        throw new QaWriteError('missing');
      const v = await write(csrf, `/api/private/questions/${questionId}/accepted`, 'PUT', {
        answerId,
      });
      if (v.acceptedAnswerId !== null && !id(v.acceptedAnswerId))
        throw new QaWriteError('unavailable');
      return v.acceptedAnswerId as string | null;
    },
    async report(
      csrf: string,
      kind: 'question' | 'answer',
      targetId: string,
      reason: QaReportReason,
    ) {
      if (!id(targetId)) throw new QaWriteError('missing');
      const v = await write(csrf, `/api/private/qa-reports/${kind}/${targetId}`, 'POST', {
        reason,
      });
      if (v.received !== true) throw new QaWriteError('unavailable');
    },
    async notices(signal?: AbortSignal): Promise<QaNotice[]> {
      const v = await readBoundedJson('/api/private/qa-notices', {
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
          typeof n.id !== 'string' ||
          (n.kind !== 'answer' && n.kind !== 'accepted') ||
          !id(n.questionId) ||
          !id(n.answerId) ||
          n.id !== n.kind + ':' + n.answerId ||
          !str(n.title, 200) ||
          !str(n.authorName, 80) ||
          !ms(n.createdAt)
        )
          throw new BoundedReadError();
      return v.notices as QaNotice[];
    },
    async moderationQueue(): Promise<QaModerationCase[]> {
      const v = await readBoundedJson('/api/private/qa-moderation', {
        fetcher,
        credentials: 'same-origin',
        maxBytes: 1024 * 1024,
      });
      if (!obj(v) || !Array.isArray(v.cases) || v.cases.length > 30) throw new BoundedReadError();
      for (const c of v.cases)
        if (
          !obj(c) ||
          (c.kind !== 'question' && c.kind !== 'answer') ||
          !id(c.id) ||
          !id(c.questionId) ||
          !str(c.title, 200) ||
          !str(c.body, QA_BODY_MAX + 200) ||
          typeof c.status !== 'string' ||
          !int(c.reportCount) ||
          !ms(c.latestReportAt) ||
          !obj(c.reasons)
        )
          throw new BoundedReadError();
      return v.cases as QaModerationCase[];
    },
    async decide(
      csrf: string,
      kind: 'question' | 'answer',
      targetId: string,
      action: 'hide' | 'restore',
    ) {
      if (!id(targetId)) throw new QaWriteError('missing');
      const v = await write(csrf, `/api/private/qa-moderation/${kind}/${targetId}`, 'POST', {
        action,
      });
      if (v.status !== 'published' && v.status !== 'hidden_by_operator')
        throw new QaWriteError('unavailable');
      return v.status;
    },
  };
}
