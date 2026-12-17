import { BoundedReadError, readBoundedJsonResponse } from '../../shared/http-client';
import {
  WRITING_CHAT_PATH,
  WRITING_CHAT_THREAD_BYTES,
  WRITING_CANVAS_LAYOUT_PATH,
  WRITING_CHAT_OWN_PATH,
  isCanvasLayout,
  isOwnRequest,
  isOwnState,
  type OwnRequest,
  type OwnState,
  isChatId,
  type CanvasPositions,
  isChatSendResult,
  isChatThread,
  isChatSessionList,
  type ChatSession,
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
    /** 本人の書くセッション（会話のある下書き）。最後に触った順（DECISIONS 2026-12-17）。 */
    async sessions(signal?: AbortSignal): Promise<ChatSession[]> {
      const answer = await readBoundedJsonResponse(WRITING_CHAT_PATH, {
        statuses: [200],
        fetcher,
        credentials: 'same-origin',
        maxBytes: 64 * 1024,
        ...(signal ? { signal } : {}),
      }).catch((error) => {
        throw new AiAssistError(
          error instanceof BoundedReadError && error.kind === 'signed-out'
            ? 'signed-out'
            : 'unavailable',
        );
      });
      if (!isChatSessionList(answer.value)) throw new AiAssistError('unavailable');
      return answer.value.sessions;
    },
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
    /** 自分の AI の待ち受けの様子と、答えを待つ頼み（DECISIONS 2026-12-17）。 */
    async own(draftId: string, signal?: AbortSignal): Promise<OwnState> {
      const answer = await readBoundedJsonResponse(`${url(draftId)}/${WRITING_CHAT_OWN_PATH}`, {
        statuses: [200],
        fetcher,
        credentials: 'same-origin',
        maxBytes: 16 * 1024,
        ...(signal ? { signal } : {}),
      }).catch(() => {
        throw new AiAssistError('unavailable');
      });
      if (!isOwnState(answer.value)) throw new AiAssistError('unavailable');
      return answer.value;
    },
    /** 自分の AI に頼む（自分の AI が待ち受けで受け取って答える）。答えを待つ頼みがあれば busy。 */
    async ask(
      draftId: string,
      input: { parentId: string | null; prompt: string },
    ): Promise<OwnRequest> {
      let answer: { status: number; value: unknown };
      try {
        answer = await readBoundedJsonResponse(`${url(draftId)}/${WRITING_CHAT_OWN_PATH}`, {
          statuses: [200, 409],
          fetcher,
          credentials: 'same-origin',
          method: 'POST',
          body: input,
          csrf: csrfToken,
          maxBytes: 16 * 1024,
        });
      } catch (error) {
        const kind = error instanceof BoundedReadError ? error.kind : 'unavailable';
        throw new AiAssistError(kind === 'signed-out' ? 'signed-out' : 'unavailable');
      }
      if (answer.status === 409) throw new AiAssistError('busy');
      const value = answer.value as { request?: unknown } | null;
      if (!value || !isOwnRequest(value.request)) throw new AiAssistError('unavailable');
      return value.request;
    },
    /** 答えを待つ頼みを取り下げる（Hub の AI に頼み直す）。取り下げた頼みの文と親。もう答えがあれば null。 */
    async withdraw(
      draftId: string,
      requestId: string,
    ): Promise<{ prompt: string; parentId: string | null } | null> {
      if (!isChatId(requestId)) return null;
      const answer = await readBoundedJsonResponse(
        `${url(draftId)}/${WRITING_CHAT_OWN_PATH}/${requestId}`,
        {
          statuses: [200, 404],
          fetcher,
          credentials: 'same-origin',
          method: 'DELETE',
          csrf: csrfToken,
          maxBytes: 8 * 1024,
        },
      ).catch(() => {
        throw new AiAssistError('unavailable');
      });
      const value = answer.value as { prompt?: unknown; parentId?: unknown } | null;
      if (answer.status !== 200 || !value || typeof value.prompt !== 'string') return null;
      return {
        prompt: value.prompt,
        parentId:
          typeof value.parentId === 'string' && isChatId(value.parentId) ? value.parentId : null,
      };
    },
    /** キャンバスで動かしたカードの位置（DECISIONS 2026-12-10）。読めなければ自動の位置のまま（空）。 */
    async readLayout(draftId: string, signal?: AbortSignal): Promise<CanvasPositions> {
      const answer = await readBoundedJsonResponse(
        `${url(draftId)}/${WRITING_CANVAS_LAYOUT_PATH}`,
        {
          statuses: [200],
          fetcher,
          credentials: 'same-origin',
          maxBytes: 32 * 1024,
          ...(signal ? { signal } : {}),
        },
      ).catch(() => null);
      return answer && isCanvasLayout(answer.value) ? answer.value.positions : {};
    },
    /** 位置を丸ごと置き換える。失敗しても画面の位置はそのまま（次に開いたときに自動の位置へ戻るだけ）。 */
    async saveLayout(draftId: string, positions: CanvasPositions): Promise<boolean> {
      const answer = await readBoundedJsonResponse(
        `${url(draftId)}/${WRITING_CANVAS_LAYOUT_PATH}`,
        {
          statuses: [200],
          fetcher,
          credentials: 'same-origin',
          method: 'PUT',
          body: { positions },
          csrf: csrfToken,
          maxBytes: 32 * 1024,
        },
      ).catch(() => null);
      return Boolean(answer && isCanvasLayout(answer.value));
    },
  };
}
export type ChatClient = ReturnType<typeof createChatClient>;
