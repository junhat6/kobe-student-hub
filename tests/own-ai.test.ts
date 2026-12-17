import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { LISTENER_RULES } from '../src/shared/interview-rules';
import { serverInstructions, writingGuide } from '../worker/agent/guide';
import { chatMessages } from '../worker/writing-chat';
import { ownTurnFields, WRITING_CHAT_LIMITS } from '../src/shared/writing-chat';
import {
  OWN_AI_TOOL_IDS,
  ownAiStartPrompt,
  ownAiTools,
  toolOfConnection,
} from '../src/editor/chat/own-ai-tools';

// 重い生成は利用者自身の AI、Hub の AI（Workers AI）は代わり（DECISIONS 2026-12-09）。
describe('the listener rules are one set for the Hub AI, the MCP guide and the writing kit', () => {
  const hub = chatMessages([], {
    parentId: null,
    prompt: 'p',
    article: { title: '', tags: [], body: '' },
  })[0].content;
  const guide = writingGuide('https://hub.example');
  const kit = readFileSync('public/agent-kit/ksh-article/SKILL.md', 'utf8');
  for (const rule of LISTENER_RULES)
    it(rule.slice(0, 24), () => {
      expect(hub).toContain('- ' + rule);
      expect(guide).toContain('- ' + rule);
      expect(kit).toContain('- ' + rule);
    });
  it('tells the connected AI to add turns, not to rewrite the draft while the screen is open', () => {
    expect(serverInstructions('https://hub.example')).toContain('add_writing_turn');
    expect(guide).toContain('get_writing_chat');
    expect(guide).toContain('update_draft で本文を書き換えない');
    expect(kit).toContain('add_writing_turn');
  });
});

describe('connect your own AI: the shortest path per tool', () => {
  const url = 'https://hub.example/api/mcp';
  const tools = ownAiTools(url);
  it('has one card per tool, each with the MCP URL in what it copies', () => {
    expect(tools.map((t) => t.id)).toEqual([...OWN_AI_TOOL_IDS]);
    for (const tool of tools) expect(tool.copy.text).toContain(url);
    expect(tools.find((t) => t.id === 'codex')!.copy.text).toBe(`codex mcp add ksh --url ${url}`);
    expect(tools.find((t) => t.id === 'claude-code')!.copy.text).toBe(
      `claude mcp add --transport http ksh ${url}`,
    );
    expect(tools.find((t) => t.id === 'antigravity')!.copy.text).toBe(`agy mcp add ksh ${url}`);
  });
  it('opens Claude with the start prompt filled in; the others copy it', () => {
    const prompt = ownAiStartPrompt('6b1e9c1a-1111-4aaa-8bbb-123456789012');
    expect(prompt).toContain('6b1e9c1a-1111-4aaa-8bbb-123456789012');
    // 自分の AI に貼る 1 行：書くセッションを待ち受ける（DECISIONS 2026-12-17）。
    expect(prompt).toBe(
      'Kobe Student Hub の書くセッション 6b1e9c1a-1111-4aaa-8bbb-123456789012 を待ち受けて',
    );
    const claude = tools.find((t) => t.id === 'claude')!.start(prompt);
    expect(claude).toEqual({
      href: 'https://claude.ai/new?q=' + encodeURIComponent(prompt),
      prefilled: true,
    });
    expect(tools.find((t) => t.id === 'codex')!.start(prompt).prefilled).toBe(false);
  });
  it('guesses the tool from the name the client gave itself', () => {
    expect(toolOfConnection('Claude')).toBe('claude');
    expect(toolOfConnection('Claude Code')).toBe('claude-code');
    expect(toolOfConnection('codex-mcp-client')).toBe('codex');
    expect(toolOfConnection('AIエージェント')).toBeNull();
  });
});

describe('ownTurnFields: what a connected AI may add', () => {
  it('cleans headings and tags, and keeps the proposal in the Hub AI shape', () => {
    expect(
      ownTurnFields({
        prompt: ' 本人の発言 ',
        reply: '返事',
        tags: ['#Unity', 'Unity'],
        sections: [{ heading: '## 見出し', body: '本文\r\n' }],
      }),
    ).toEqual({
      prompt: '本人の発言',
      reply: '返事',
      edits: { title: '', tags: ['Unity'], sections: [{ heading: '見出し', body: '本文' }] },
    });
  });
  it('explains each refusal in words the AI can act on', () => {
    expect(
      ownTurnFields({ prompt: 'p', reply: 'x'.repeat(WRITING_CHAT_LIMITS.reply + 1) }),
    ).toMatch(/reply/);
    expect(
      ownTurnFields({
        prompt: 'p',
        reply: 'r',
        sections: [{ heading: 'x'.repeat(61), body: 'b' }],
      }),
    ).toMatch(/heading/);
    expect(
      ownTurnFields({
        prompt: 'p',
        reply: 'r',
        sections: [1, 2, 3].map((i) => ({ heading: 'h' + i, body: 'あ'.repeat(5000) })),
      }),
    ).toMatch(/バイト/);
  });
});
