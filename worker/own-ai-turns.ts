import {
  WRITING_CHAT_LIMITS as L,
  pathTo,
  type ChatEdits,
  type ChatTurn,
} from '../src/shared/writing-chat';
import { TURN_COLUMNS, articleForAi, speakerOf, turnOf, type Row } from './writing-chat';

/**
 * 自分の AI の節（DECISIONS 2026-12-09「重い生成は利用者自身の AI」）。MCP の add_writing_turn・get_writing_chat と、
 * AI 記者の鍵の口（/api/newsroom/articles/{id}/chat）が使う。ブラウザのセッションの口（writing-chat.ts の
 * WritingChatStore）とは確かめ方が違う（接続の鍵、運営の鍵）ので、文をここに分ける。
 * どの文も、呼ぶ側が渡す guard（接続が生きていて在籍中、など）と、下書きの所有を同じ文で確かめる。
 */
export class OwnTurnStore {
  constructor(private readonly db: D1Database) {}

  /**
   * 自分の AI が足す 1 往復（MCP の add_writing_turn と、AI 記者の口。DECISIONS 2026-12-09「重い生成は利用者自身の AI」）。
   *
   * - 親は parentId（キャンバスで本人が選んだカードから続ける）。省けば、その下書きでいちばん新しい節（無ければ根）。
   *   画面はそこから続く道を見せる。parentId が同じ下書きの節でなければ parent_not_found。
   * - 節に残す記事は、足したときに保存されていた下書き（題・本文の先頭）。自分の AI が何を見たかは Hub には分からないので。
   * - 記事を直す提案（edits）は下書きに書き込まない。開いている画面が受け取って差分を出し、本人が受け入れる／戻すを選ぶ
   *   （画面が閉じていれば、次に開いたときに出る）。下書きの版を AI と画面で取り合わない。
   * - 書いてよいかは guard の文（MCP は接続が生きていて在籍中、AI 記者は運営のアカウント）と、下書きの所有を同じ文で確かめる。
   */
  async append(o: {
    accountId: string;
    draftId: string;
    guardSql: string;
    guardBinds: unknown[];
    agentName: string;
    grantId: string | null;
    now: number;
    fields: { prompt: string; reply: string; edits: ChatEdits };
    parentId?: string | null;
  }): Promise<
    | { ok: true; turn: ChatTurn }
    | {
        ok: false;
        reason: 'unauthorized' | 'not_found' | 'parent_not_found' | 'chat_full' | 'daily_limit';
      }
  > {
    const state = await this.db
      .prepare(
        `SELECT d.title,d.body,(SELECT t.id FROM writing_chat_turns t WHERE t.draft_id=d.id ORDER BY t.created_at_ms DESC,t.rowid DESC LIMIT 1) AS last_id,(SELECT p.id FROM writing_chat_turns p WHERE p.draft_id=d.id AND p.owner_account_id=d.owner_account_id AND p.id=?) AS chosen_id,(SELECT count(*) FROM writing_chat_turns c WHERE c.draft_id=d.id) AS turns,(SELECT count(*) FROM writing_chat_turns o WHERE o.owner_account_id=d.owner_account_id AND o.speaker='own' AND o.created_at_ms>?) AS today FROM (SELECT 1 WHERE ${o.guardSql}) authorized LEFT JOIN private_article_drafts d ON d.id=? AND d.owner_account_id=?`,
      )
      .bind(o.parentId ?? null, o.now - 86_400_000, ...o.guardBinds, o.draftId, o.accountId)
      .all<{
        title: string | null;
        body: string | null;
        last_id: string | null;
        chosen_id: string | null;
        turns: number;
        today: number;
      }>();
    const row = state.results?.[0];
    if (!row) return { ok: false, reason: 'unauthorized' };
    if (row.title === null || row.body === null) return { ok: false, reason: 'not_found' };
    if (o.parentId && row.chosen_id !== o.parentId)
      return { ok: false, reason: 'parent_not_found' };
    const parentId = o.parentId ?? row.last_id;
    if (row.turns >= L.turnsPerDraft) return { ok: false, reason: 'chat_full' };
    if (row.today >= L.ownTurnsPerDay) return { ok: false, reason: 'daily_limit' };
    const id = crypto.randomUUID();
    const article = articleForAi({
      parentId: null,
      prompt: o.fields.prompt,
      article: { title: row.title, tags: [], body: row.body },
    });
    const agentName = Array.from(o.agentName.trim()).slice(0, 100).join('') || '自分の AI';
    const inserted = await this.db
      .prepare(
        `INSERT INTO writing_chat_turns(id,draft_id,owner_account_id,parent_id,prompt,article,reply,edits,model,created_at_ms,speaker,agent_name,grant_id) SELECT ?,?,?,?,?,?,?,?,'own-ai',?,'own',?,? WHERE ${o.guardSql} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM writing_chat_turns x WHERE x.id=? AND x.draft_id=? AND x.owner_account_id=?)) AND (SELECT COUNT(*) FROM writing_chat_turns c WHERE c.draft_id=?)<? AND (SELECT count(*) FROM writing_chat_turns w WHERE w.owner_account_id=? AND w.speaker='own' AND w.created_at_ms>?)<? RETURNING created_at_ms`,
      )
      .bind(
        id,
        o.draftId,
        o.accountId,
        parentId,
        o.fields.prompt,
        article,
        o.fields.reply,
        JSON.stringify(o.fields.edits),
        o.now,
        agentName,
        o.grantId,
        ...o.guardBinds,
        o.draftId,
        o.accountId,
        parentId,
        parentId,
        o.draftId,
        o.accountId,
        o.draftId,
        L.turnsPerDraft,
        o.accountId,
        o.now - 86_400_000,
        L.ownTurnsPerDay,
      )
      .first<{ created_at_ms: number }>();
    if (!inserted) return { ok: false, reason: 'unauthorized' };
    return {
      ok: true,
      turn: {
        id,
        parentId,
        prompt: o.fields.prompt,
        reply: o.fields.reply,
        edits: o.fields.edits,
        createdAt: inserted.created_at_ms,
        ...speakerOf({ speaker: 'own', agent_name: agentName }),
      },
    };
  }

  /** 自分の AI に返す会話（根から turnId の節までの道。省けばいちばん新しい節まで）。turnId が無ければ turn_not_found。 */
  async read(o: {
    accountId: string;
    draftId: string;
    guardSql: string;
    guardBinds: unknown[];
    turnId?: string | null;
  }): Promise<ChatTurn[] | 'not_found' | 'turn_not_found' | null> {
    const result = await this.db
      .prepare(
        `SELECT d.id AS draft,${TURN_COLUMNS} FROM (SELECT 1 WHERE ${o.guardSql}) authorized LEFT JOIN private_article_drafts d ON d.id=? AND d.owner_account_id=? LEFT JOIN writing_chat_turns t ON t.draft_id=d.id AND t.owner_account_id=d.owner_account_id ORDER BY t.created_at_ms ASC,t.rowid ASC LIMIT ${L.turnsPerDraft}`,
      )
      .bind(...o.guardBinds, o.draftId, o.accountId)
      .all<Row & { draft: string | null }>();
    const rows = result.results ?? [];
    if (!rows.length) return null;
    if (rows[0].draft === null) return 'not_found';
    const turns = rows.filter((r) => r.id !== null).map(turnOf);
    if (o.turnId)
      return turns.some((t) => t.id === o.turnId) ? pathTo(turns, o.turnId) : 'turn_not_found';
    const last = turns[turns.length - 1];
    return last ? pathTo(turns, last.id) : [];
  }
}
