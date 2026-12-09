import { BoundedReadError, readBoundedJsonResponse } from '../../shared/http-client';
import {
  WRITING_CHAT_PATH,
  WRITING_CHAT_THREAD_BYTES,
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
    /** since があれば、その時刻以降に足された節だけ（自分の AI と話している間、新しい節を見に行く）。 */
    async read(draftId: string, signal?: AbortSignal, since?: number): Promise<ChatTurn[]> {
      const path =
        since === undefined
          ? url(draftId)
          : `${url(draftId)}?since=${Math.max(0, Math.floor(since))}`;
      const answer = await readBoundedJsonResponse(path, {
        statuses: [200],
        fetcher,
        credentials: 'same-origin',
        maxBytes: WRITING_CHAT_THREAD_BYTES,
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
      if (!isChatSendResult(answer.value)) throw new AiAssistError('unavailable');
      return answer.value;
    },
  };
}
export type ChatClient = ReturnType<typeof createChatClient>;
