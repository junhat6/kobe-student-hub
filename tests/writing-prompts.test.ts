import { describe, expect, it } from 'vitest';
import { canonicalTags } from '../src/editor/publication-client';
import {
  TEMPLATES,
  WEEKLY_TOPICS,
  topicTemplate,
  weeklyTopic,
} from '../src/shared/writing-prompts';

const jst = (iso: string) => Date.parse(iso + '+09:00');

describe('weekly topic (DECISIONS 2026-12-01)', () => {
  it('stays the same from Monday 00:00 to Sunday 23:59 in Japan time', () => {
    const monday = weeklyTopic(jst('2026-11-30T00:00:00'));
    expect(weeklyTopic(jst('2026-12-03T12:00:00')).tag).toBe(monday.tag);
    expect(weeklyTopic(jst('2026-12-06T23:59:59')).tag).toBe(monday.tag);
    expect(monday.until).toBe('12/6');
    expect(weeklyTopic(jst('2026-11-29T23:59:59')).tag).not.toBe(monday.tag);
    expect(weeklyTopic(jst('2026-12-07T00:00:00')).tag).not.toBe(monday.tag);
  });
  it('visits every topic once in as many weeks', () => {
    const start = jst('2026-11-30T09:00:00');
    const seen = new Set(WEEKLY_TOPICS.map((_, i) => weeklyTopic(start + i * 7 * 86400000).tag));
    expect(seen.size).toBe(WEEKLY_TOPICS.length);
  });
  it('uses tags the tag field accepts, and no two topics share one', () => {
    expect(canonicalTags(WEEKLY_TOPICS.map((t) => t.tag).slice(0, 5))).not.toBeNull();
    for (const topic of WEEKLY_TOPICS) expect(canonicalTags([topic.tag])).toEqual([topic.tag]);
    expect(new Set(WEEKLY_TOPICS.map((t) => t.tag)).size).toBe(WEEKLY_TOPICS.length);
  });
  it('builds bodies of headings only, so the student writes every sentence', () => {
    for (const template of [...TEMPLATES, ...WEEKLY_TOPICS.map(topicTemplate)])
      expect(template.body).toMatch(/^## [^\n]+\n\n(\n## [^\n]+\n\n)*$/);
  });
});
