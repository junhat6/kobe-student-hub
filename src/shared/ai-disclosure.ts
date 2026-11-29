/**
 * 「AI による生成」の表示（#362、G17）。タグとは別の枠で、書き手が 3 段階から選ぶ。
 * none＝なし、assisted＝AI で手伝った（構成・推敲など）、generated＝AI が生成（本文の大半）。
 * MCP で作った下書きは、書き手が選ぶまで generated（サーバーが既定を決める）。
 */
export type AiDisclosureLevel = 'none' | 'assisted' | 'generated';
/** 公開ページに出す段階。none は出さない（DTO に `ai` が無い）。 */
export type PublicAiDisclosure = Exclude<AiDisclosureLevel, 'none'>;
export const AI_DISCLOSURE_LEVELS: readonly AiDisclosureLevel[] = ['none', 'assisted', 'generated'];
export const isAiDisclosureLevel = (v: unknown): v is AiDisclosureLevel =>
  v === 'none' || v === 'assisted' || v === 'generated';
export const isPublicAiDisclosure = (v: unknown): v is PublicAiDisclosure =>
  v === 'assisted' || v === 'generated';
/** 画面に出す短いラベル。書き方ガイドと /agents も同じ言葉を使う。 */
export const AI_DISCLOSURE_LABELS: Record<AiDisclosureLevel, string> = {
  none: 'なし',
  assisted: 'AI で手伝った',
  generated: 'AI が生成',
};
/** 下書き画面の選択肢に添える一言（構成・推敲／本文の大半）。 */
export const AI_DISCLOSURE_HINTS: Record<AiDisclosureLevel, string> = {
  none: '',
  assisted: '構成・推敲など',
  generated: '本文の大半',
};
/** 本人用の API の形：いまの段階（行が無ければサーバーが決めた既定）。 */
export type AiDisclosureChoice = { level: AiDisclosureLevel };
export const validAiDisclosureChoice = (value: unknown): value is AiDisclosureChoice =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  Object.hasOwn(value, 'level') &&
  isAiDisclosureLevel((value as AiDisclosureChoice).level);
/**
 * 公開 DTO の `ai` を取り外して残りを返す。`ai` が無ければそのまま、正しい段階ならそれを返し、
 * それ以外の値なら null（DTO 全体を断る）。
 */
export function splitAiDisclosure(
  value: unknown,
): { rest: unknown; ai: PublicAiDisclosure | undefined } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return { rest: value, ai: undefined };
  if (!Object.hasOwn(value, 'ai')) return { rest: value, ai: undefined };
  const { ai, ...rest } = value as Record<string, unknown>;
  return isPublicAiDisclosure(ai) ? { rest, ai } : null;
}
