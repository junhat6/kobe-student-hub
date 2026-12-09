/**
 * AI と話して書く（DECISIONS 2026-12-09）。画面と Worker が同じ形・上限を使う。
 *
 * 会話は「1 つの指示（prompt）と 1 つの回答（reply と記事への変更 edits）」を 1 つの節（turn）にし、
 * 親（parentId）をたどれる木で持つ。再生成は同じ親・同じ指示の兄弟の節を足すだけで、前の回答は消さない。
 * 節は作った後に書き換えない（次の段の無限キャンバスで、節をそのままカードとして並べるため）。
 */
import { aiText } from './ai-assist';

export const WRITING_CHAT_PATH = '/api/private/writing-chat';
export const WRITING_CHAT_LIMITS = {
  /** 1 回の指示の文字数。 */
  prompt: 1000,
  title: 200,
  /** 送る記事の本文の文字数。AI に渡すのは先頭の bodyForAi 文字まで。 */
  body: 20000,
  bodyForAi: 4000,
  tags: 5,
  tag: 24,
  reply: 400,
  sections: 6,
  heading: 60,
  sectionBody: 3000,
  /** 1 つの下書きに置ける節の数。会話全体の応答が 2 MiB に収まる数（1 節は最大でおよそ 13 KB）。 */
  turnsPerDraft: 120,
  /** 1 つの回答の記事への変更（JSON）の UTF-8 バイト数。 */
  editsBytes: 8000,
} as const;
/** 要求の JSON の上限（バイト）。上の上限を満たす入力が UTF-8 と JSON の escape で収まる大きさ。 */
export const WRITING_CHAT_BODY_BYTES = 160 * 1024;

export interface ChatSection {
  heading: string;
  body: string;
}
export interface ChatEdits {
  /** 空なら題を変えない。 */
  title: string;
  /** 足すタグ（空なら変えない）。 */
  tags: string[];
  /** 書き足す・書き直す「## 見出し」の節。同じ見出しがあれば置き換え、無ければ末尾に足す。 */
  sections: ChatSection[];
}
export interface ChatArticle {
  title: string;
  tags: string[];
  body: string;
}
export interface ChatTurn {
  id: string;
  parentId: string | null;
  prompt: string;
  reply: string;
  edits: ChatEdits;
  createdAt: number;
}
export interface ChatSendInput {
  parentId: string | null;
  prompt: string;
  article: ChatArticle;
}
export interface ChatSendResult {
  turn: ChatTurn;
  remaining: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isChatId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const L = WRITING_CHAT_LIMITS;
const tagList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= L.tags && v.every((t) => aiText(t, L.tag, 1));

export function parseChatSendInput(value: unknown): ChatSendInput | null {
  if (!isObject(value) || !exactKeys(value, ['parentId', 'prompt', 'article'])) return null;
  const { parentId, prompt, article } = value;
  if (parentId !== null && !isChatId(parentId)) return null;
  if (!aiText(prompt, L.prompt, 1)) return null;
  if (!isObject(article) || !exactKeys(article, ['title', 'tags', 'body'])) return null;
  if (!aiText(article.title, L.title) || !tagList(article.tags) || !aiText(article.body, L.body))
    return null;
  return {
    parentId,
    prompt,
    article: { title: article.title, tags: [...article.tags], body: article.body },
  };
}

export function isChatEdits(v: unknown): v is ChatEdits {
  return (
    isObject(v) &&
    new TextEncoder().encode(JSON.stringify(v)).length <= L.editsBytes &&
    exactKeys(v, ['title', 'tags', 'sections']) &&
    aiText(v.title, L.title) &&
    tagList(v.tags) &&
    Array.isArray(v.sections) &&
    v.sections.length <= L.sections &&
    v.sections.every(
      (s) =>
        isObject(s) &&
        exactKeys(s, ['heading', 'body']) &&
        aiText(s.heading, L.heading, 1) &&
        aiText(s.body, L.sectionBody, 1),
    )
  );
}
export function isChatTurn(v: unknown): v is ChatTurn {
  return (
    isObject(v) &&
    exactKeys(v, ['id', 'parentId', 'prompt', 'reply', 'edits', 'createdAt']) &&
    isChatId(v.id) &&
    (v.parentId === null || isChatId(v.parentId)) &&
    aiText(v.prompt, L.prompt, 1) &&
    aiText(v.reply, L.reply, 1) &&
    isChatEdits(v.edits) &&
    typeof v.createdAt === 'number' &&
    Number.isSafeInteger(v.createdAt) &&
    v.createdAt >= 0
  );
}
export function isChatThread(v: unknown): v is { turns: ChatTurn[] } {
  return (
    isObject(v) &&
    exactKeys(v, ['turns']) &&
    Array.isArray(v.turns) &&
    v.turns.length <= L.turnsPerDraft &&
    v.turns.every(isChatTurn)
  );
}
export function isChatSendResult(v: unknown, maxRemaining = 1000): v is ChatSendResult {
  return (
    isObject(v) &&
    exactKeys(v, ['turn', 'remaining']) &&
    isChatTurn(v.turn) &&
    typeof v.remaining === 'number' &&
    Number.isInteger(v.remaining) &&
    v.remaining >= 0 &&
    v.remaining <= maxRemaining
  );
}

/** 「## 見出し」の行かどうか。コードブロックの中は見ない。 */
function headingLines(lines: string[]) {
  const found: { at: number; level: number; text: string }[] = [];
  let fence: string | null = null;
  lines.forEach((line, at) => {
    const f = /^\s*(`{3,}|~{3,}|:{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) found.push({ at, level: m[1].length, text: m[2].trim() });
  });
  return found;
}
const plainHeading = (h: string) =>
  h
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * 記事の本文に、AI が返した節を当てる。同じ見出しの「## 」があればその節を置き換え、無ければ末尾に足す。
 * 本人が書いたほかの部分には触れない。
 */
export function applySections(body: string, sections: ChatSection[]) {
  let lines = body.replace(/\r\n?/g, '\n').split('\n');
  for (const section of sections) {
    const heading = plainHeading(section.heading);
    const text = section.body.replace(/\r\n?/g, '\n').trim();
    if (!heading || !text) continue;
    const block = [`## ${heading}`, '', ...text.split('\n')];
    const heads = headingLines(lines);
    const start = heads.find((h) => h.level === 2 && h.text === heading);
    if (start) {
      const next = heads.find((h) => h.at > start.at && h.level <= 2);
      const end = next ? next.at : lines.length;
      const rest = lines.slice(end);
      lines = [...lines.slice(0, start.at), ...block, ...(rest.length ? [''] : []), ...rest];
    } else {
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      lines = lines.length ? [...lines, '', ...block] : block;
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** 記事に AI の変更を当てた結果。題は空でないときだけ、タグは足すだけ（5 つまで）。 */
export function applyEdits(article: ChatArticle, edits: ChatEdits): ChatArticle {
  const seen = new Set(article.tags.map((t) => t.normalize('NFKC').toLowerCase()));
  const tags = [...article.tags];
  for (const tag of edits.tags) {
    const key = tag.normalize('NFKC').toLowerCase();
    if (tags.length >= L.tags || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return {
    title: edits.title.trim() ? edits.title.trim() : article.title,
    tags,
    body: edits.sections.length ? applySections(article.body, edits.sections) : article.body,
  };
}

/** 根から節までの道（その節を作ったときに AI が見た会話）。 */
export function pathTo(turns: ChatTurn[], id: string | null): ChatTurn[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const path: ChatTurn[] = [];
  for (let at = id ? byId.get(id) : undefined; at && path.length <= turns.length;) {
    path.unshift(at);
    at = at.parentId ? byId.get(at.parentId) : undefined;
  }
  return path;
}
