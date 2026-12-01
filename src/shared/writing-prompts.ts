/**
 * 「お題」と「書き出しのテンプレート」(DECISIONS 2026-12-01). Starting from a blank page is the hardest
 * part of writing, so the writing screen offers a few headings to fill in (型: Qiita のテンプレート、
 * Zenn・はてなブログの「今週のお題」、note のお題). The weekly topic changes by the calendar alone —
 * no cron, no table — and carries one tag so the pieces written for it gather on one search page.
 * Nothing here is required: a template only fills an empty draft, and the student edits it freely.
 */
export interface WritingTemplate {
  key: string;
  label: string;
  body: string;
}
export interface WeeklyTopic {
  title: string;
  /** A tag the tag field accepts (24 characters or fewer, no duplicates). */
  tag: string;
  /** One line under the topic on the top page. */
  hint: string;
  headings: string[];
}

// Each heading is followed by an empty line to write on, then a blank line before the next one.
const body = (headings: string[]) => headings.map((h) => `## ${h}\n\n`).join('\n');

export const TEMPLATES: WritingTemplate[] = [
  {
    key: 'tried',
    label: 'やってみた',
    body: body(['やったこと', 'つまずいたところ', '次にやってみたいこと']),
  },
  {
    key: 'project',
    label: '作品の振り返り',
    body: body(['つくったもの', '工夫したところ', '大変だったこと', '次はこうしたい']),
  },
  {
    key: 'event',
    label: '参加レポート',
    body: body(['参加したイベント', 'やったこと', '学んだこと', '感想']),
  },
  {
    key: 'memo',
    label: '学習メモ',
    body: body(['学んだこと', '具体例', '参考資料']),
  },
];

export const WEEKLY_TOPICS: WeeklyTopic[] = [
  {
    title: '最近つまずいたこと',
    tag: 'つまずき',
    hint: 'エラー、環境構築、制作の進め方など。解決していなくても大丈夫です。',
    headings: ['やろうとしていたこと', 'つまずいたところ', '試したこと・これからのこと'],
  },
  {
    title: 'つくったものの裏話',
    tag: '制作の裏話',
    hint: '完成品からは見えない、試行錯誤のあれこれを。',
    headings: ['つくったもの', '実は苦労したところ', 'ボツにしたアイデア'],
  },
  {
    title: '愛用しているツール',
    tag: '愛用ツール',
    hint: 'エディタ、拡張機能、ガジェット、ノートの取り方まで。',
    headings: ['使っているもの', '気に入っているところ', 'おすすめの使い方'],
  },
  {
    title: '授業で「なるほど」と思ったこと',
    tag: '授業メモ',
    hint: 'ちょっとした気づきや、あとで見返したいメモだけでも。',
    headings: ['授業の内容', 'なるほどと思ったこと', '試してみたこと'],
  },
  {
    title: 'はじめてやってみた',
    tag: 'はじめてやってみた',
    hint: 'はじめての言語、はじめてのイベント、はじめての発表。',
    headings: ['やってみたこと', 'やってみてわかったこと', '次にやりたいこと'],
  },
  {
    title: 'チーム制作で学んだこと',
    tag: 'チーム制作',
    hint: '役割分担、Git の運用、話し合いのコツなど。',
    headings: ['チームと制作の概要', 'うまくいったこと', '次はこうしたい'],
  },
  {
    title: '後輩に伝えたいこと',
    tag: '後輩へ',
    hint: '1年前の自分に教えたいことを、ひとつだけでも。',
    headings: ['伝えたいこと', 'そう思ったきっかけ', 'やってみてほしいこと'],
  },
  {
    title: '今いちばん気になっている技術',
    tag: '気になる技術',
    hint: '触ってみた感想でも、まだ調べている途中でも。',
    headings: ['気になっているもの', '気になっているポイント', '試したこと・試したいこと'],
  },
];

const DAY = 86400000;
/** Days since 1970-01-01 in Japan time. That day was a Thursday, so +3 starts weeks on Monday. */
const japanDay = (nowMs: number) => Math.floor((nowMs + 9 * 3600000) / DAY);
const weekIndex = (nowMs: number) => Math.floor((japanDay(nowMs) + 3) / 7);

/** This week's topic (Monday to Sunday, Japan time) and the date it changes. */
export function weeklyTopic(nowMs: number): WeeklyTopic & { until: string } {
  const week = weekIndex(nowMs);
  const topic =
    WEEKLY_TOPICS[((week % WEEKLY_TOPICS.length) + WEEKLY_TOPICS.length) % WEEKLY_TOPICS.length];
  // The Sunday that ends this week, as M/D.
  const sunday = new Date((week * 7 - 3 + 6) * DAY);
  return { ...topic, until: `${sunday.getUTCMonth() + 1}/${sunday.getUTCDate()}` };
}

export function topicTemplate(topic: WeeklyTopic): WritingTemplate {
  return { key: 'topic', label: topic.title, body: body(topic.headings) };
}

// The topic tag is remembered per draft on this device only, so 「公開する」 can offer it. It is a
// convenience: a private window or cleared storage just leaves the tag field empty.
const topicKey = (draftId: string) => `ksh.draftTopic.${draftId}`;
export function rememberTopic(draftId: string, tag: string | null) {
  try {
    if (tag) localStorage.setItem(topicKey(draftId), tag);
    else localStorage.removeItem(topicKey(draftId));
  } catch {
    /* storage unavailable: nothing to offer later */
  }
}
export function rememberedTopic(draftId: string): string | null {
  try {
    const tag = localStorage.getItem(topicKey(draftId));
    return tag && WEEKLY_TOPICS.some((t) => t.tag === tag) ? tag : null;
  } catch {
    return null;
  }
}
