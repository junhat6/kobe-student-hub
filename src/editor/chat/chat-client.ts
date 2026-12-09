import { BoundedReadError, readBoundedJsonResponse } from '../../shared/http-client';
import { AI_ASSIST_DAILY_CALLS } from '../../shared/ai-assist';
import {
  WRITING_CHAT_PATH,
  isChatId,
  isChatSendResult,
  isChatThread,
  type ChatSendInput,
  type ChatSendResult,
  type ChatTurn,
} from '../../shared/writing-chat';
import { AiAssistError } from '../ai-assist-client';

/**
 * The browser path to 「AI と話して書く」 (DECISIONS 2026-12-09). Messages go only when the author
 * sends one; nothing is sent on page load except reading the author's own conversation.
 */
export function createChatClient(csrfToken: string, fetcher: typeof fetch = fetch) {
  const url = (draftId: string) => {
    if (!isChatId(draftId)) throw new AiAssistError('unavailable');
    return `${WRITING_CHAT_PATH}/${draftId}`;
  };
  return {
    async read(draftId: string, signal?: AbortSignal): Promise<ChatTurn[]> {
      const answer = await readBoundedJsonResponse(url(draftId), {
        statuses: [200],
        fetcher,
        credentials: 'same-origin',
        maxBytes: 2 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      }).catch((error) => {
        throw new AiAssistError(
          error instanceof BoundedReadError && error.kind === 'signed-out'
            ? 'signed-out'
            : 'unavailable',
        );
      });
      if (!isChatThread(answer.value)) throw new AiAssistError('unavailable');
      return answer.value.turns;
    },
    async send(
      draftId: string,
      input: ChatSendInput,
      signal?: AbortSignal,
    ): Promise<ChatSendResult> {
      let answer: { status: number; value: unknown };
      try {
        answer = await readBoundedJsonResponse(url(draftId), {
          statuses: [200, 403, 409],
          fetcher,
          credentials: 'same-origin',
          method: 'POST',
          body: input,
          csrf: csrfToken,
          maxBytes: 128 * 1024,
          timeoutMs: 55000,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        const kind = error instanceof BoundedReadError ? error.kind : 'unavailable';
        throw new AiAssistError(kind === 'signed-out' ? 'signed-out' : 'unavailable');
      }
      const value = answer.value as { error?: unknown } | null;
      if (answer.status === 403) throw new AiAssistError('not-enrolled');
      if (answer.status === 409)
        throw new AiAssistError(
          value?.error === 'ai_busy'
            ? 'busy'
            : value?.error === 'chat_full'
              ? 'unavailable'
              : 'limit',
        );
      if (!isChatSendResult(answer.value, AI_ASSIST_DAILY_CALLS))
        throw new AiAssistError('unavailable');
      return answer.value;
    },
  };
}
export type ChatClient = ReturnType<typeof createChatClient>;
