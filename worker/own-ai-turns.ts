import {
  WRITING_CHAT_FIRST_CHARS,
  WRITING_CHAT_LISTENING,
  WRITING_CHAT_LIMITS as L,
  WRITING_CHAT_SESSIONS,
  WRITING_CHAT_TAKE_MS,
  WRITING_CHAT_WAIT_MS,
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
    /** 本人が Hub の画面から送った頼み（wait_for_writing_request で受け取ったもの）への答えなら、その id。 */
    requestId?: string | null;
  }): Promise<
    | { ok: true; turn: ChatTurn }
    | {
        ok: false;
        reason:
          | 'unauthorized'
          | 'not_found'
          | 'parent_not_found'
          | 'chat_full'
          | 'daily_limit'
          | 'request_closed';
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
    const requestId = o.requestId ?? null;
    const insert = this.db
      .prepare(
        `INSERT INTO writing_chat_turns(id,draft_id,owner_account_id,parent_id,prompt,article,reply,edits,model,created_at_ms,speaker,agent_name,grant_id) SELECT ?,?,?,?,?,?,?,?,'own-ai',?,'own',?,? WHERE ${o.guardSql} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM writing_chat_turns x WHERE x.id=? AND x.draft_id=? AND x.owner_account_id=?)) AND (SELECT COUNT(*) FROM writing_chat_turns c WHERE c.draft_id=?)<? AND (SELECT count(*) FROM writing_chat_turns w WHERE w.owner_account_id=? AND w.speaker='own' AND w.created_at_ms>?)<? AND (? IS NULL OR EXISTS(SELECT 1 FROM writing_chat_requests r WHERE r.id=? AND r.draft_id=? AND r.owner_account_id=? AND r.turn_id IS NULL AND r.withdrawn_at_ms IS NULL)) RETURNING created_at_ms`,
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
        requestId,
        requestId,
        o.draftId,
        o.accountId,
      );
    // 頼みへの答えは、節を足すのと同じ取引で頼みに答えの節を結ぶ（取り下げ・二重の答えを断る）。
    const inserted = requestId
      ? ((
          await this.db.batch<{ created_at_ms: number }>([
            insert,
            this.db
              .prepare(
                `UPDATE writing_chat_requests SET turn_id=? WHERE id=? AND draft_id=? AND owner_account_id=? AND turn_id IS NULL AND withdrawn_at_ms IS NULL AND EXISTS(SELECT 1 FROM writing_chat_turns t WHERE t.id=? AND t.draft_id=? AND t.owner_account_id=?) AND ${o.guardSql}`,
              )
              .bind(
                id,
                requestId,
                o.draftId,
                o.accountId,
                id,
                o.draftId,
                o.accountId,
                ...o.guardBinds,
              ),
          ])
        )[0].results?.[0] ?? null)
      : await insert.first<{ created_at_ms: number }>();
    if (!inserted) return { ok: false, reason: requestId ? 'request_closed' : 'unauthorized' };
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

  /**
   * 本人が Hub の画面から送った頼み 1 つ（add_writing_turn の request_id）。答えの前に文と親を読む。
   * 本人の下書きの頼みでなければ not_found、guard が通らなければ null。
   */
  async request(o: {
    accountId: string;
    draftId: string;
    requestId: string;
    guardSql: string;
    guardBinds: unknown[];
  }): Promise<{ prompt: string; parentId: string | null; open: boolean } | 'not_found' | null> {
    const result = await this.db
      .prepare(
        `SELECT r.prompt,r.parent_id,r.turn_id,r.withdrawn_at_ms,r.id FROM (SELECT 1 WHERE ${o.guardSql}) authorized LEFT JOIN writing_chat_requests r ON r.id=? AND r.draft_id=? AND r.owner_account_id=?`,
      )
      .bind(...o.guardBinds, o.requestId, o.draftId, o.accountId)
      .all<{
        id: string | null;
        prompt: string | null;
        parent_id: string | null;
        turn_id: string | null;
        withdrawn_at_ms: number | null;
      }>();
    const row = result.results?.[0];
    if (!row) return null;
    if (row.id === null || row.prompt === null) return 'not_found';
    return {
      prompt: row.prompt,
      parentId: row.parent_id,
      open: row.turn_id === null && row.withdrawn_at_ms === null,
    };
  }

  /**
   * 待ち受けを始める。まずこの呼び出しの lease（writing_chat_waits、waitId ごとに 1 行）を取り、取れたときだけ下書きの
   * 待ち受けの行（下書きごとに 1 行）を書く。until は今の呼び出しが待つ終わり、waitId はその呼び出しの印（後から来た
   * 呼び出しが書き換えると、前の呼び出しは終わる）。1 人が同時に開いておける呼び出しは、下書きをまたいで（同じ下書きへの
   * 呼び直しも含めて）WRITING_CHAT_LISTENING 個まで（busy）。数えるのも書くのも 1 つの batch（トランザクション）の中なので、
   * 同時に来ても超えない。本人の下書きでない・guard が通らなければ refused。
   */
  async listen(o: {
    accountId: string;
    draftId: string;
    guardSql: string;
    guardBinds: unknown[];
    grantId: string | null;
    agentName: string;
    now: number;
    until: number;
    waitId: string;
  }): Promise<'ok' | 'busy' | 'refused'> {
    const agentName = Array.from(o.agentName.trim()).slice(0, 100).join('') || '自分の AI';
    const [, leased, , others] = await this.db.batch<{ wait_id?: string; n?: number }>([
      // 終わった・落ちた呼び出しの lease を片付ける（本人の分だけ）。
      this.db
        .prepare(`DELETE FROM writing_chat_waits WHERE owner_account_id=? AND until_ms<=?`)
        .bind(o.accountId, o.now),
      this.db
        .prepare(
          `INSERT INTO writing_chat_waits(wait_id,owner_account_id,draft_id,until_ms) SELECT ?,?,?,? WHERE ${o.guardSql} AND EXISTS(SELECT 1 FROM private_article_drafts d WHERE d.id=? AND d.owner_account_id=?) AND (SELECT COUNT(*) FROM writing_chat_waits w WHERE w.owner_account_id=? AND w.until_ms>?)<${WRITING_CHAT_LISTENING} RETURNING wait_id`,
        )
        .bind(
          o.waitId,
          o.accountId,
          o.draftId,
          Math.max(o.until, o.now + 1),
          ...o.guardBinds,
          o.draftId,
          o.accountId,
          o.accountId,
          o.now,
        ),
      this.db
        .prepare(
          `INSERT INTO writing_chat_listeners(draft_id,owner_account_id,grant_id,agent_name,seen_at_ms,until_ms,wait_id) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM writing_chat_waits w WHERE w.wait_id=? AND w.owner_account_id=? AND w.draft_id=?) ON CONFLICT(draft_id) DO UPDATE SET grant_id=excluded.grant_id,agent_name=excluded.agent_name,seen_at_ms=excluded.seen_at_ms,until_ms=excluded.until_ms,wait_id=excluded.wait_id WHERE writing_chat_listeners.owner_account_id=excluded.owner_account_id`,
        )
        .bind(
          o.draftId,
          o.accountId,
          o.grantId,
          agentName,
          o.now,
          o.until,
          o.waitId,
          o.waitId,
          o.accountId,
          o.draftId,
        ),
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM writing_chat_waits w WHERE w.owner_account_id=? AND w.until_ms>? AND w.wait_id<>?`,
        )
        .bind(o.accountId, o.now, o.waitId),
    ]);
    if (leased.results?.[0]?.wait_id) return 'ok';
    return (others.results?.[0]?.n ?? 0) >= WRITING_CHAT_LISTENING ? 'busy' : 'refused';
  }

  /**
   * 答えを待っている頼みのうち、いちばん古いものを受け取る（受け取った時刻を入れる）。この呼び出しが今も待ち受けている
   * （waitId が下書きの行のもの）ときだけ。受け取ったまま staleBefore より前に答えが来なかった頼みは、もう一度渡す
   * （待ち受けが切れた後の再開）。live は guard が今も通るか（接続の取り消し・在籍の終わりで待ち受けを止める）、
   * mine は後から来た呼び出しに替わっていないか。
   */
  async claim(o: {
    accountId: string;
    draftId: string;
    guardSql: string;
    guardBinds: unknown[];
    now: number;
    staleBefore: number;
    waitId: string;
  }): Promise<{
    request: { id: string; prompt: string; parentId: string | null } | null;
    live: boolean;
    mine: boolean;
  }> {
    const [claimed, state] = await this.db.batch<Record<string, unknown>>([
      this.db
        .prepare(
          `UPDATE writing_chat_requests SET taken_at_ms=? WHERE id=(SELECT q.id FROM writing_chat_requests q WHERE q.draft_id=? AND q.owner_account_id=? AND q.turn_id IS NULL AND q.withdrawn_at_ms IS NULL AND (q.taken_at_ms IS NULL OR q.taken_at_ms<?) ORDER BY q.created_at_ms ASC,q.rowid ASC LIMIT 1) AND EXISTS(SELECT 1 FROM writing_chat_listeners l WHERE l.draft_id=? AND l.owner_account_id=? AND l.wait_id=?) AND ${o.guardSql} RETURNING id,prompt,parent_id`,
        )
        .bind(
          o.now,
          o.draftId,
          o.accountId,
          o.staleBefore,
          o.draftId,
          o.accountId,
          o.waitId,
          ...o.guardBinds,
        ),
      this.db
        .prepare(
          `SELECT (SELECT 1 WHERE ${o.guardSql}) AS live,(SELECT 1 FROM writing_chat_listeners l WHERE l.draft_id=? AND l.owner_account_id=? AND l.wait_id=?) AS mine`,
        )
        .bind(...o.guardBinds, o.draftId, o.accountId, o.waitId),
    ]);
    const row = claimed.results?.[0] as
      { id: string; prompt: string; parent_id: string | null } | undefined;
    const now = state.results?.[0] as { live: number | null; mine: number | null } | undefined;
    return {
      request: row ? { id: row.id, prompt: row.prompt, parentId: row.parent_id } : null,
      live: Boolean(now?.live) || Boolean(row),
      mine: Boolean(now?.mine) || Boolean(row),
    };
  }

  /**
   * この呼び出しを終える：lease を返す。close なら下書きの待ち受けの行も今で閉じる（切断・受け取り）。後から来た呼び出しに
   * 替わっていれば、行には触らない。
   */
  async release(o: {
    accountId: string;
    draftId: string;
    waitId: string;
    now: number;
    close: boolean;
  }) {
    await this.db.batch([
      this.db
        .prepare(`DELETE FROM writing_chat_waits WHERE wait_id=? AND owner_account_id=?`)
        .bind(o.waitId, o.accountId),
      ...(o.close
        ? [
            this.db
              .prepare(
                `UPDATE writing_chat_listeners SET until_ms=MIN(until_ms,?) WHERE draft_id=? AND owner_account_id=? AND wait_id=?`,
              )
              .bind(o.now, o.draftId, o.accountId, o.waitId),
          ]
        : []),
    ]);
  }

  /** 本人の書くセッション（会話のある下書き）を、最後に触った順に。画面の一覧（WritingChatStore.sessions）と同じ並び。 */
  async sessions(o: { accountId: string; guardSql: string; guardBinds: unknown[] }): Promise<
    | {
        draftId: string;
        title: string;
        first: string;
        lastAt: number;
        published: string | null;
      }[]
    | null
  > {
    const result = await this.db
      .prepare(
        `SELECT s.* FROM (SELECT 1 WHERE ${o.guardSql}) authorized LEFT JOIN (SELECT d.id,d.title,d.updated_at_ms,(SELECT t.prompt FROM writing_chat_turns t WHERE t.draft_id=d.id AND t.owner_account_id=d.owner_account_id ORDER BY t.created_at_ms ASC,t.rowid ASC LIMIT 1) AS first_prompt,(SELECT MAX(t.created_at_ms) FROM writing_chat_turns t WHERE t.draft_id=d.id AND t.owner_account_id=d.owner_account_id) AS last_turn,(SELECT r.content_id FROM article_publications r JOIN content c ON c.id=r.content_id WHERE r.draft_id=d.id AND r.owner_account_id=d.owner_account_id AND c.kind='article' AND c.status='published') AS published FROM private_article_drafts d WHERE d.owner_account_id=?) s ON s.first_prompt IS NOT NULL ORDER BY MAX(s.updated_at_ms,s.last_turn) DESC,s.id ASC LIMIT ${WRITING_CHAT_SESSIONS}`,
      )
      .bind(...o.guardBinds, o.accountId)
      .all<{
        id: string | null;
        title: string | null;
        updated_at_ms: number | null;
        first_prompt: string | null;
        last_turn: number | null;
        published: string | null;
      }>();
    const rows = result.results ?? [];
    if (!rows.length) return null;
    return rows
      .filter((r) => r.id !== null && r.first_prompt !== null)
      .map((r) => ({
        draftId: r.id!,
        title: r.title ?? '',
        first:
          Array.from(r.first_prompt!).length > WRITING_CHAT_FIRST_CHARS
            ? Array.from(r.first_prompt!).slice(0, WRITING_CHAT_FIRST_CHARS).join('') + '…'
            : r.first_prompt!,
        lastAt: Math.max(r.updated_at_ms ?? 0, r.last_turn ?? 0),
        published: r.published,
      }));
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

/**
 * 自分の AI の待ち受け（MCP の wait_for_writing_request と、AI 記者の鍵の口）。待ち受けを書いてから、
 * 本人の頼みが来るまで interval ごとに見に行き、waitMs で空のまま返す（呼ぶ側はすぐに次を呼ぶ）。
 * リクエスト間で共有する状態は持たない（どの端末・どの接続から呼んでも、D1 の行だけで続きになる）。
 * 止まるとき：頼みを受け取った・時間になった・呼んだ側が切れた（signal）・同じ下書きを後から別の呼び出しが待ち受けた・
 * 接続の取り消しや在籍の終わりで guard が通らなくなった（refused）。1 人が同時に待ち受けられる下書きの数を超えたら busy。
 */
export async function waitForRequest(
  store: OwnTurnStore,
  o: {
    accountId: string;
    draftId: string;
    guardSql: string;
    guardBinds: () => unknown[];
    grantId: string | null;
    agentName: string;
  },
  clock: () => number,
  options: { waitMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<
  | { ok: true; request: { id: string; prompt: string; parentId: string | null } | null }
  | { ok: false; reason: 'busy' | 'refused' }
> {
  const waitMs = options.waitMs ?? WRITING_CHAT_WAIT_MS;
  const intervalMs = options.intervalMs ?? 2500;
  const waitId = crypto.randomUUID();
  const started = clock();
  const listen = (now: number, until: number) =>
    store.listen({
      accountId: o.accountId,
      draftId: o.draftId,
      guardSql: o.guardSql,
      guardBinds: o.guardBinds(),
      grantId: o.grantId,
      agentName: o.agentName,
      now,
      until,
      waitId,
    });
  const listening = await listen(started, started + waitMs);
  if (listening !== 'ok') return { ok: false, reason: listening };
  // どの道で終わっても lease は返す。close は下書きの待ち受けの行も今で閉じる（切断・受け取り）。
  const finish = (close: boolean) =>
    store
      .release({ accountId: o.accountId, draftId: o.draftId, waitId, now: clock(), close })
      .catch(() => undefined);
  // 時計ではなく回数で区切る（呼び出しの長さが時計の進みに左右されない）。
  const ticks = Math.max(0, Math.floor(waitMs / intervalMs));
  try {
    for (let tick = 0; ; tick += 1) {
      const now = clock();
      const state = await store.claim({
        accountId: o.accountId,
        draftId: o.draftId,
        guardSql: o.guardSql,
        guardBinds: o.guardBinds(),
        now,
        staleBefore: now - WRITING_CHAT_TAKE_MS,
        waitId,
      });
      if (state.request) {
        // 受け取ったら、この呼び出しの待ち受けはここで終わり（答えを書いている間は「受け取った頼み」で待ち受け中と見なす）。
        await finish(true);
        return { ok: true, request: state.request };
      }
      if (!state.live) {
        await finish(true);
        return { ok: false, reason: 'refused' };
      }
      if (!state.mine) {
        await finish(false);
        return { ok: true, request: null };
      }
      if (options.signal?.aborted) {
        await finish(true);
        return { ok: true, request: null };
      }
      if (tick >= ticks) {
        await finish(false);
        return { ok: true, request: null };
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, intervalMs);
        function done() {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', done);
          resolve();
        }
        options.signal?.addEventListener('abort', done, { once: true });
      });
    }
  } catch (error) {
    // D1 の失敗などで抜けても lease は返す（返せなくても until_ms を過ぎれば数えない）。
    await finish(false);
    throw error;
  }
}
