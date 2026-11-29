import { readBoundedJson } from '../shared/http-client';
import { mediaId } from '../shared/media';
import {
  isAiDisclosureLevel,
  validAiDisclosureChoice,
  type AiDisclosureChoice,
  type AiDisclosureLevel,
} from '../shared/ai-disclosure';

export class AiDisclosureClientError extends Error {
  constructor() {
    super('AI の利用の表示を確認できませんでした。');
  }
}
const common = { credentials: 'same-origin', maxBytes: 256, exactLength: true } as const;
/** The owner's 「AI による生成」 level for one draft (#362). Every failure is the one opaque error. */
export function createAiDisclosureClient(csrfToken: string, fetcher: typeof fetch = fetch) {
  const path = (kind: 'articles' | 'projects', draftId: string) =>
    `/api/private/ai-disclosures/${kind}/${draftId}`;
  async function guarded(run: () => Promise<unknown>): Promise<AiDisclosureChoice> {
    let value: unknown;
    try {
      value = await run();
    } catch {
      throw new AiDisclosureClientError();
    }
    if (!validAiDisclosureChoice(value)) throw new AiDisclosureClientError();
    return value;
  }
  return {
    read(kind: 'articles' | 'projects', draftId: string, signal?: AbortSignal) {
      if (!mediaId(draftId)) return Promise.reject(new AiDisclosureClientError());
      return guarded(() =>
        readBoundedJson(path(kind, draftId), { ...common, fetcher, ...(signal ? { signal } : {}) }),
      );
    },
    choose(kind: 'articles' | 'projects', draftId: string, level: AiDisclosureLevel) {
      if (!mediaId(draftId) || !isAiDisclosureLevel(level))
        return Promise.reject(new AiDisclosureClientError());
      return guarded(() =>
        readBoundedJson(path(kind, draftId), {
          ...common,
          fetcher,
          method: 'PUT',
          csrf: csrfToken,
          body: { level },
        }),
      );
    },
  };
}
