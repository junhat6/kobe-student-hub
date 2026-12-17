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
  sectionBody: 6000,
  /** 1 つの下書きに置ける節の数。会話全体の応答が 2 MiB に収まる数（1 節は最大でおよそ 17 KB）。 */
  turnsPerDraft: 100,
  /** 1 つの回答の記事への変更（JSON）の UTF-8 バイト数。自分の AI は 1 回で数節を書くことがあるので 12 KB。 */
  editsBytes: 12000,
  /** 自分の AI の名前（接続のときにアプリが名乗ったもの）を画面に出す長さ。 */
  agentName: 40,
  /** 自分の AI が 1 アカウントで 24 時間に足せる節の数（MCP の add_writing_turn）。 */
  ownTurnsPerDay: 300,
} as const;
/** 会話の応答の上限（バイト）。画面が読む上限と同じ。 */
export const WRITING_CHAT_THREAD_BYTES = 2 * 1024 * 1024;
/** 自分の AI と話している間、開いている画面が新しい節を見に行く間隔（再読み込みなしで反映する）。 */
export const WRITING_CHAT_POLL_MS = 2500;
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
/** 誰の AI の答えか。hub＝Hub の AI（Workers AI、つないでいない人の代わり）、own＝本人がつないだ自分の AI。 */
export type ChatSpeaker = 'hub' | 'own';
export interface ChatTurn {
  id: string;
  parentId: string | null;
  prompt: string;
  reply: string;
  edits: ChatEdits;
  createdAt: number;
  speaker: ChatSpeaker;
  /** 自分の AI の名前（own のときだけ。アプリが名乗ったもので、Hub は確かめていない）。 */
  agent: string | null;
}
/**
 * 書くセッション（DECISIONS 2026-12-17）：会話のある本人の下書き 1 つ。一覧は GET /api/private/writing-chat。
 * 題が無ければ最初の一言を出す。lastAt は下書きの保存と会話の新しい方。published は公開中の記事の id。
 */
export interface ChatSession {
  draftId: string;
  title: string;
  first: string;
  lastAt: number;
  published: string | null;
}
/** 一覧に出すセッションの数と、最初の一言の長さ。 */
export const WRITING_CHAT_SESSIONS = 30;
export const WRITING_CHAT_FIRST_CHARS = 60;
export function isChatSessionList(v: unknown): v is { sessions: ChatSession[] } {
  return (
    isObject(v) &&
    exactKeys(v, ['sessions']) &&
    Array.isArray(v.sessions) &&
    v.sessions.length <= WRITING_CHAT_SESSIONS &&
    v.sessions.every(
      (s) =>
        isObject(s) &&
        exactKeys(s, ['draftId', 'title', 'first', 'lastAt', 'published']) &&
        isChatId(s.draftId) &&
        typeof s.title === 'string' &&
        Array.from(s.title).length <= L.title &&
        typeof s.first === 'string' &&
        Array.from(s.first).length <= WRITING_CHAT_FIRST_CHARS + 1 &&
        typeof s.lastAt === 'number' &&
        Number.isSafeInteger(s.lastAt) &&
        s.lastAt >= 0 &&
        (s.published === null || isChatId(s.published)),
    )
  );
}

/**
 * 自分の AI が書くセッションを待ち受ける（DECISIONS 2026-12-17「自分の AI でも書くセッションを続ける」）。
 * 自分の AI は MCP の wait_for_writing_request を呼び続けて、本人が Hub の画面から送った頼みを受け取る。
 * 1 回の呼び出しは WRITING_CHAT_WAIT_MS 待って返り、すぐに次を呼ぶ。画面は最後の呼び出しの終わり＋猶予までを「待ち受け中」とする。
 */
export const WRITING_CHAT_OWN_PATH = 'own';
/** 1 回の待ち受けの長さ（Codex の既定の道具の時間切れ 60 秒より短く）。 */
export const WRITING_CHAT_WAIT_MS = 40_000;
/** 呼び出しの間も待ち受け中と見なす長さ（頼みを受け取って答えを書いている間は WRITING_CHAT_TAKE_MS まで）。 */
export const WRITING_CHAT_WAIT_GRACE_MS = 30_000;
/** 受け取ったのに答えが来ない頼みを、もう一度渡せるようにするまでの長さ。 */
export const WRITING_CHAT_TAKE_MS = 5 * 60_000;
/** 1 つの下書きで答えを待てる頼みの数（Hub の AI と同じく、1 つずつ）。 */
export const WRITING_CHAT_PENDING = 1;
/** 1 人が同時に開いておける待ち受けの呼び出しの数（下書きをまたいで数える。長い呼び出しを増やして負荷を上げられないように）。 */
export const WRITING_CHAT_LISTENING = 3;
/** 1 つの下書きに置ける頼みの数（取り下げを含む）。 */
export const WRITING_CHAT_REQUESTS = 200;
export interface OwnRequest {
  id: string;
  parentId: string | null;
  prompt: string;
  createdAt: number;
  /** 自分の AI が受け取って、答えを書いている。 */
  taken: boolean;
}
export interface OwnState {
  /** 最後に待ち受けた自分の AI。waiting は今も待ち受けているか。まだ一度も待ち受けていなければ null。 */
  agent: { name: string; waiting: boolean } | null;
  /** 答えを待っている頼み（古い順）。 */
  requests: OwnRequest[];
}
export function isOwnRequest(v: unknown): v is OwnRequest {
  return (
    isObject(v) &&
    exactKeys(v, ['id', 'parentId', 'prompt', 'createdAt', 'taken']) &&
    isChatId(v.id) &&
    (v.parentId === null || isChatId(v.parentId)) &&
    aiText(v.prompt, L.prompt, 1) &&
    typeof v.createdAt === 'number' &&
    Number.isSafeInteger(v.createdAt) &&
    v.createdAt >= 0 &&
    typeof v.taken === 'boolean'
  );
}
export function isOwnState(v: unknown): v is OwnState {
  return (
    isObject(v) &&
    exactKeys(v, ['agent', 'requests']) &&
    (v.agent === null ||
      (isObject(v.agent) &&
        exactKeys(v.agent, ['name', 'waiting']) &&
        aiText(v.agent.name, L.agentName, 1) &&
        typeof v.agent.waiting === 'boolean')) &&
    Array.isArray(v.requests) &&
    v.requests.length <= WRITING_CHAT_PENDING &&
    v.requests.every(isOwnRequest)
  );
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

/** 画面から自分の AI への頼み（POST /{draftId}/own）。 */
export function parseOwnRequestInput(
  value: unknown,
): { parentId: string | null; prompt: string } | null {
  if (!isObject(value) || !exactKeys(value, ['parentId', 'prompt'])) return null;
  const { parentId, prompt } = value;
  if (parentId !== null && !isChatId(parentId)) return null;
  if (!aiText(prompt, L.prompt, 1)) return null;
  return { parentId, prompt };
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
    exactKeys(v, ['id', 'parentId', 'prompt', 'reply', 'edits', 'createdAt', 'speaker', 'agent']) &&
    (v.speaker === 'hub'
      ? v.agent === null
      : v.speaker === 'own' && aiText(v.agent, L.agentName, 1)) &&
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

/**
 * キャンバス（DECISIONS 2026-12-10）で本人が動かしたカードの位置。キーは節の id か、記事のカード（article）。
 * 自動で並べた位置から動かしたものだけを、下書きごとに覚える。中身は入れない。
 */
export const WRITING_CANVAS_ARTICLE = 'article';
export const WRITING_CANVAS_LAYOUT_PATH = 'layout';
export type CanvasPositions = Record<string, [number, number]>;
/** 位置の座標の上限（キャンバスの端）。 */
const CANVAS_EXTENT = 100_000;
/** 要求の JSON の上限（バイト）。表の CHECK（16 KiB）より小さい。 */
export const WRITING_CANVAS_BODY_BYTES = 12 * 1024;
export function parseCanvasPositions(value: unknown): CanvasPositions | null {
  if (!isObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > L.turnsPerDraft + 1) return null;
  const out: CanvasPositions = {};
  for (const [key, at] of entries) {
    if (key !== WRITING_CANVAS_ARTICLE && !isChatId(key)) return null;
    if (
      !Array.isArray(at) ||
      at.length !== 2 ||
      !at.every((n) => Number.isInteger(n) && Math.abs(n as number) <= CANVAS_EXTENT)
    )
      return null;
    out[key] = [at[0] as number, at[1] as number];
  }
  return out;
}
export function isCanvasLayout(v: unknown): v is { positions: CanvasPositions } {
  return isObject(v) && exactKeys(v, ['positions']) && parseCanvasPositions(v.positions) !== null;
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

/**
 * 自分の AI が足す 1 往復（MCP の add_writing_turn と、AI 記者の口）。本人の発言・AI の返事と、記事を直す提案。
 * 形が違えば理由の文（AI に返す）を、合えば節の中身を返す。提案は Hub の AI の答えと同じ形（題・足すタグ・「## 見出し」の節）。
 */
export function ownTurnFields(
  value: Record<string, unknown>,
): { prompt: string; reply: string; edits: ChatEdits } | string {
  const { prompt, reply } = value;
  if (!aiText(prompt, L.prompt, 1))
    return `prompt は本人の発言（1〜${L.prompt}文字。制御文字なし）にしてください。`;
  if (!aiText(reply, L.reply, 1))
    return `reply は本人への返事（1〜${L.reply}文字）にしてください。長い説明は会話の中で伝え、ここには要点だけを書きます。`;
  const title = value.title ?? '';
  if (typeof title !== 'string' || /[\r\n]/.test(title) || !aiText(title.trim(), L.title))
    return `title は${L.title}文字までの 1 行にしてください（変えないときは省く）。`;
  const tags = value.tags ?? [];
  const cleanTags = Array.isArray(tags)
    ? [...new Set(tags.map((t) => (typeof t === 'string' ? t.trim().replace(/^#/, '') : '')))]
    : null;
  if (!cleanTags || !tagList(cleanTags) || cleanTags.some((t) => /[\r\n]/.test(t)))
    return `tags は${L.tags}個まで、1 個${L.tag}文字までの短い名詞の配列にしてください。`;
  const sections = value.sections ?? [];
  if (!Array.isArray(sections) || sections.length > L.sections)
    return `sections は${L.sections}個までの配列にしてください。`;
  const cleanSections: ChatSection[] = [];
  for (const s of sections) {
    if (!isObject(s) || !exactKeys(s, ['heading', 'body']))
      return 'sections の各要素は heading と body だけを持つオブジェクトにしてください。';
    const heading = typeof s.heading === 'string' ? plainHeading(s.heading) : '';
    const body = typeof s.body === 'string' ? s.body.replace(/\r\n?/g, '\n').trim() : '';
    if (!aiText(heading, L.heading, 1) || /\n/.test(heading))
      return `heading は「## 」を付けない 1〜${L.heading}文字の 1 行にしてください。`;
    if (!aiText(body, L.sectionBody, 1))
      return `body は 1〜${L.sectionBody}文字の Markdown にしてください。長いときは節を分けるか、回を分けてください。`;
    cleanSections.push({ heading, body });
  }
  const edits: ChatEdits = { title: title.trim(), tags: cleanTags, sections: cleanSections };
  if (!isChatEdits(edits))
    return `提案（題・タグ・節）は合わせて ${L.editsBytes} バイトまでにしてください。長いときは回を分けてください。`;
  return { prompt: prompt.trim(), reply: reply.trim(), edits };
}
