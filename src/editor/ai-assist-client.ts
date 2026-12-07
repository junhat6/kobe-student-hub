import { BoundedReadError, readBoundedJsonResponse } from '../shared/http-client';
import {
  AI_ASSIST_PATH,
  isAiDraftResult,
  isAiExplainResult,
  isAiInterviewResult,
  isAiSuggestResult,
  type AiAssistInput,
  type AiDraftResult,
  type AiExplainResult,
  type AiInterviewResult,
  type AiSuggestResult,
} from '../shared/ai-assist';

/** Why an AI request failed, in words the screen shows as they are. */
export class AiAssistError extends Error {
  constructor(readonly reason: 'limit' | 'busy' | 'signed-out' | 'not-enrolled' | 'unavailable') {
    super(
      reason === 'limit'
        ? '今日の AI の利用上限に達しました。午前 9 時以降にまた使えます。'
        : reason === 'busy'
          ? 'サイト全体の今日の AI 利用が上限に達しました。午前 9 時以降にまた使えます。'
          : reason === 'signed-out'
            ? 'ログインの有効期限が切れました。もう一度ログインしてからお試しください。'
            : reason === 'not-enrolled'
              ? 'AI の機能は、在学中の学生だけが使えます。'
              : 'AI が応答できませんでした。少し時間をおいて、もう一度お試しください。',
    );
    this.name = 'AiAssistError';
  }
}

type Result<F extends AiAssistInput['feature']> = F extends 'draft' | 'interview-draft'
  ? AiDraftResult
  : F extends 'suggest'
    ? AiSuggestResult
    : F extends 'interview'
      ? AiInterviewResult
      : AiExplainResult;
const CHECK = {
  draft: isAiDraftResult,
  'interview-draft': isAiDraftResult,
  suggest: isAiSuggestResult,
  interview: isAiInterviewResult,
  explain: isAiExplainResult,
} as const;

/**
 * The one browser path to the AI writing help (DECISIONS 2026-12-07). It is called only from a
 * button the author or reader pressed; nothing here runs on page load.
 */
export function createAiAssistClient(csrfToken: string, fetcher: typeof fetch = fetch) {
  return async function ask<I extends AiAssistInput>(
    input: I,
    signal?: AbortSignal,
  ): Promise<Result<I['feature']>> {
    const { feature, ...body } = input;
    let answer: { status: number; value: unknown };
    try {
      answer = await readBoundedJsonResponse(`${AI_ASSIST_PATH}/${feature}`, {
        statuses: [200, 403, 409],
        fetcher,
        credentials: 'same-origin',
        method: 'POST',
        body,
        csrf: csrfToken,
        maxBytes: 64 * 1024,
        timeoutMs: 55000,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      const kind = error instanceof BoundedReadError ? error.kind : 'unavailable';
      throw new AiAssistError(kind === 'signed-out' ? 'signed-out' : 'unavailable');
    }
    const value = answer.value;
    if (answer.status === 403) throw new AiAssistError('not-enrolled');
    if (answer.status === 409)
      throw new AiAssistError(
        (value as { error?: unknown } | null)?.error === 'ai_busy' ? 'busy' : 'limit',
      );
    if (!(CHECK[feature] as (v: unknown) => boolean)(value)) throw new AiAssistError('unavailable');
    return value as Result<I['feature']>;
  };
}
export type AiAssistAsk = ReturnType<typeof createAiAssistClient>;
