import type { PublicSearchResult } from '../types';
import { readAnonymousJson } from './anonymous-public-read';
import { publicKeys } from './public-author-client';
import { validPublicDiscovery } from './public-discovery-client';
import { validPublicWorks } from './public-works-client';
import { validQuestionCard } from '../qa/qa-client';

export class PublicSearchClientError extends Error {
  constructor() {
    super('検索できませんでした。');
    this.name = 'PublicSearchClientError';
  }
}

function valid(value: unknown): value is PublicSearchResult {
  return (
    publicKeys(value, ['articles', 'projects', 'questions', 'semantic']) &&
    typeof value.semantic === 'boolean' &&
    Array.isArray(value.questions) &&
    value.questions.length <= 20 &&
    value.questions.every(validQuestionCard) &&
    validPublicDiscovery({ cards: value.articles }) &&
    validPublicWorks({ cards: value.projects })
  );
}

/** 匿名の検索（/api/search）。資格情報を送らず、公開 DTO の形だけを受け取る。 */
export function createPublicSearchClient(fetcher: typeof fetch = fetch) {
  return {
    async search(query: string, signal?: AbortSignal): Promise<PublicSearchResult> {
      try {
        const value = await readAnonymousJson(
          '/api/search?q=' + encodeURIComponent(query),
          fetcher,
          signal,
          512 * 1024,
        );
        if (!valid(value)) throw new PublicSearchClientError();
        return value;
      } catch {
        throw new PublicSearchClientError();
      }
    },
  };
}
