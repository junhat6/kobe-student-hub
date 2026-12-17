import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { Link } from 'react-router-dom';
import Icon from '../../shared/Icon';
import { AiAssistError } from '../ai-assist-client';
import {
  WRITING_CHAT_LIMITS,
  WRITING_CHAT_POLL_MS,
  pathTo,
  type ChatArticle,
  type ChatTurn,
  type OwnState,
} from '../../shared/writing-chat';
import type { ChatClient } from './chat-client';
import ConnectDialog from './ConnectDialog';
import ChatSessions from './ChatSessions';
import { ownAiStartPrompt, ownAiTools, type OwnAiToolId } from './own-ai-tools';
import './chat.css';

/**
 * 「AI と話して書く」の会話の欄（DECISIONS 2026-12-09）。型：ChatGPT・Claude のチャット欄と、
 * Notion AI の「書きながら頼む」。AI は 1 回に 1 つだけ聞き、答えから右の記事を育てる。
 *
 * - 話す AI は 2 つ。基本は「Hub の AI」（Workers AI、1 日の上限あり）で、開けばすぐ入力欄から話せる（DECISIONS 2026-12-17）。
 *   「自分の AI」（本人のサブスクの AI。MCP の add_writing_turn で会話と提案が届く）はつなぐボタンから選べる。
 * - 1 つの下書きの会話が 1 つの書くセッション。見出しの「これまでの会話」から前のセッションを開き、「新しく書く」で始め直す。
 * - どの AI の答えも消さない。記事を変えた答えには「この版に戻す」を出し、その答えの節を今の記事に当て直す。
 * - 自分の AI と話している間は、新しい節を数秒ごとに読み、届いた提案を右の記事に差分で出す（再読み込みなし）。
 *   画面が閉じている間に届いた提案は、次に開いたときに出す（下書きの保存より新しい自分の AI の節）。
 * - 会話は節（1 つの指示と 1 つの回答）の木。表示するのは、選んだ葉から根までの道。どの節にも、誰の AI の答えかを出す。
 * - 「別の答え」は同じ親・同じ指示で兄弟の節を足す（Hub の AI だけ）。前の答えは消さず、‹ › で行き来できる。
 * - 上限に達しても、右の記事は手で書き続けられ、自分の AI をつなげば続けられる。
 * - 自分の AI でも入力欄から頼める（DECISIONS 2026-12-17「自分の AI でも書くセッションを続ける」）。頼みはサーバーに置き、
 *   自分の AI が wait_for_writing_request で受け取って答える。見出しの札で「Hub の AI／自分の AI（待ち受け中・切れている）」が分かり、
 *   切れている間は再開の 1 行（コピーして自分の AI に貼る）を出す。答えを待つ頼みは消えず、Hub の AI に頼み直せる。
 */
const GREETING =
  'こんにちは。一緒に記事を書きましょう。最近、何を作りましたか？授業の課題でも、個人で作ったものでも大丈夫です。';
const STARTERS = ['ゲームを作った', 'Web サイトを作った', 'エラーで詰まって直した'];
/** 上限の知らせ。1 日の枠は UTC 0 時（日本の午前 9 時）に戻る。記事は手で書き続けられる。 */
const LIMIT_NOTE = '今日の AI はここまでです。午前 9 時からまた話せます。';
const BUSY_NOTE = '今日はサイト全体の AI がいっぱいです。午前 9 時からまた話せます。';
export type Mode = 'own' | 'hub';
const speakerName = (turn: ChatTurn) =>
  turn.speaker === 'own' ? (turn.agent ?? '自分の AI') : 'Hub の AI';
const edited = (turn: ChatTurn) =>
  Boolean(turn.edits.title || turn.edits.sections.length || turn.edits.tags.length);

const failure = (error: unknown) =>
  error instanceof AiAssistError ? error : new AiAssistError('unavailable');

function latestLeaf(turns: ChatTurn[], from: ChatTurn | null): string | null {
  let at = from;
  for (let guard = 0; at && guard <= turns.length; guard++) {
    const children = turns.filter((t) => t.parentId === at!.id);
    if (!children.length) return at.id;
    at = children[children.length - 1];
  }
  return at?.id ?? null;
}

export default function ChatPane({
  client,
  fetcher,
  draftId,
  savedAt,
  ensureDraft,
  article,
  disabled,
  onAnswer,
  onTurns,
  expanded,
  onToggleExpand,
  request = null,
  onState,
  sessions,
  onRestore,
}: {
  client: ChatClient;
  fetcher: typeof fetch;
  draftId: string | null;
  /** 開いた下書きが最後に保存された時刻。これより新しい自分の AI の提案は、まだ記事に出していない。 */
  savedAt: number | null;
  /** Creates the draft on the first message, so opening the screen alone leaves nothing behind. */
  ensureDraft: () => Promise<string | null>;
  /** The article sent with a message; for 別の答え, as it was before the answer being replaced. */
  article: (again: boolean) => ChatArticle;
  disabled: boolean;
  /** An answer arrived; `again` when it replaces the answer just shown (別の答え). False: not applied yet (typing). */
  onAnswer: (turn: ChatTurn, again: boolean) => boolean;
  onTurns?: (turns: ChatTurn[]) => void;
  expanded: boolean;
  onToggleExpand: () => void;
  /**
   * 本文の「/AI に…」とキャンバスからの頼み。手が空いたら 1 回だけ送る。parentId を渡せばその節の続き
   * （キャンバスで選んだカードから枝を伸ばす。null は最初の指示）、省けば今の道の続き。
   */
  request?: { id: number; prompt: string; parentId?: string | null } | null;
  /** 話している AI・送っている途中の指示・上限（キャンバスが同じ状態で送り口を出す）。 */
  onState?: (state: { mode: Mode; sending: string | null; limited: boolean }) => void;
  /** 書くセッションの一覧と新しく書く（記事の画面だけ。DECISIONS 2026-12-17）。 */
  sessions?: { current: string | null; onOpen: (draftId: string) => void; onNew: () => void };
  /** その答えが記事に書いた節を、今の記事に当て直す（前の版に戻す）。 */
  onRestore?: (turn: ChatTurn) => void;
}) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [leaf, setLeaf] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState<string | null>(null);
  const [problem, setProblem] = useState<AiAssistError | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<Mode>('hub');
  const [listOpen, setListOpen] = useState(false);
  const [own, setOwn] = useState<{ name: string; tool: OwnAiToolId | null } | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  /** 自分の AI の待ち受けの様子と、答えを待つ頼み（サーバーに置いたもの）。 */
  const [ownState, setOwnState] = useState<OwnState | null>(null);
  const wasWaiting = useRef(false);
  const sendingNow = useRef(false);
  /** 自分の AI の提案で、まだ右の記事に出していないもの（1 つずつ出す）。 */
  const [queue, setQueue] = useState<ChatTurn[]>([]);
  const seen = useRef(new Set<string>());
  const log = useRef<HTMLOListElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const abort = useRef<AbortController | null>(null);
  const loadedFor = useRef<string | null>(null);
  // The message of a pending 別の答え: it is already on screen, so the wait row shows no copy of it.
  const pendingAgain = useRef<string | null>(null);
  // The answer arrives after the draft was made, so it must reach the editor's current handlers.
  const latest = useRef({ onAnswer, article, savedAt });
  latest.current = { onAnswer, article, savedAt };
  /** 会話を読み込めた下書き（失敗した間は、届いた過去の提案をもう一度出さない）。 */
  const loadedOk = useRef<string | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  // An existing draft brings back its conversation (the author's own, read without CSRF like drafts).
  useEffect(() => {
    if (!draftId || loadedFor.current === draftId) return;
    loadedFor.current = draftId;
    const controller = new AbortController();
    setLoading(true);
    client
      .read(draftId, controller.signal)
      .then((value) => {
        loadedOk.current = draftId;
        for (const t of value) seen.current.add(t.id);
        setTurns((now) => (now.length ? now : value));
        const newest = value.reduce<ChatTurn | null>(
          (a, t) => (!a || t.createdAt >= a.createdAt ? t : a),
          null,
        );
        setLeaf(
          (now) =>
            now ??
            (newest?.speaker === 'own'
              ? newest.id
              : latestLeaf(value, value.find((t) => t.parentId === null) ?? null)),
        );
        if (newest) {
          setMode((m) => (m === 'hub' && newest.speaker === 'own' ? 'own' : m));
          const lastOwn = [...value].reverse().find((t) => t.speaker === 'own');
          if (lastOwn) setOwn((o) => o ?? { name: speakerName(lastOwn), tool: null });
        }
        // 画面が閉じている間に自分の AI から届いた提案（保存より新しいもの）を、古い順に出す。
        const pending = value.filter(
          (t) => t.speaker === 'own' && edited(t) && (savedAt === null || t.createdAt > savedAt),
        );
        if (pending.length) setQueue((q) => [...q, ...pending]);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [client, draftId]);

  // 待ち受けている自分の AI か、答えを待つ頼みがあれば、自分の AI の欄で開く。
  useEffect(() => {
    if (!draftId) return;
    const controller = new AbortController();
    client
      .own(draftId, controller.signal)
      .then((state) => {
        setOwnState(state);
        wasWaiting.current = Boolean(state.agent?.waiting);
        if (state.agent && (state.agent.waiting || state.requests.length)) {
          setMode('own');
          setOwn((o) => o ?? { name: state.agent!.name, tool: null });
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [client, draftId]);

  // 自分の AI と話している間（と Hub の AI の間もゆっくり）、新しい節だけを読みに行く。
  // 自分の AI の節は会話に足し、提案は右の記事に差分で出す。タブが隠れている間は読まない。
  const newestAt = useRef(0);
  newestAt.current = turns.reduce((n, t) => Math.max(n, t.createdAt), 0);
  // まだどの AI と話すか選んでいない間も、ゆっくり読む（自分の AI が案内した /drafts?chat= を開いたまま、
  // 自分の AI 側で話し始めたとき、選ばなくても会話と提案が出るように）。
  useEffect(() => {
    if (!draftId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const every = mode === 'own' ? WRITING_CHAT_POLL_MS : WRITING_CHAT_POLL_MS * 4;
    const tick = async () => {
      if (!document.hidden && loadedFor.current === draftId) {
        // 節と待ち受けの様子を一緒に読む（答えの節と、答えを待つ頼みが消えるのを同じ描画にする）。
        const [fresh, ownNow] = await Promise.all([
          client.read(draftId, controller.signal, newestAt.current).catch(() => null),
          client.own(draftId, controller.signal).catch(() => null),
        ]);
        if (stopped) return;
        if (ownNow) {
          setOwnState(ownNow);
          const waiting = Boolean(ownNow.agent?.waiting);
          // 自分の AI が待ち受けを始めたら、その欄に切り替える（本人が Hub の AI に戻したら、次に始めるまでそのまま）。
          if (waiting && !wasWaiting.current && !sendingNow.current) {
            setMode('own');
            setOwn((o) => ({ name: ownNow.agent!.name, tool: o?.tool ?? null }));
          }
          wasWaiting.current = waiting;
        }
        // 最初の読み込みが失敗・未完了のまま届いた分は、過去の提案を含むので、保存より新しいものだけを出す。
        const first = loadedOk.current !== draftId;
        if (fresh) loadedOk.current = draftId;
        const added = (fresh ?? []).filter((t) => !seen.current.has(t.id));
        if (added.length) {
          for (const t of added) seen.current.add(t.id);
          setTurns((now) => [...now, ...added.filter((t) => !now.some((x) => x.id === t.id))]);
          const ownAdded = added.filter((t) => t.speaker === 'own');
          if (ownAdded.length) {
            const last = ownAdded[ownAdded.length - 1];
            setLeaf(last.id);
            setMode('own');
            setOwn((o) => ({ name: speakerName(last), tool: o?.tool ?? null }));
            const since = latest.current.savedAt;
            setQueue((q) => [
              ...q,
              ...ownAdded.filter(
                (t) => edited(t) && (!first || since === null || t.createdAt > since),
              ),
            ]);
          }
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), every);
    };
    timer = setTimeout(() => void tick(), every);
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, draftId, mode]);
  // 届いた提案を 1 つずつ右の記事に出す（本人が日本語を入力している間などは、少し待ってから）。
  useEffect(() => {
    if (!queue.length) return;
    if (latest.current.onAnswer(queue[0], false)) {
      setQueue((q) => q.slice(1));
      return;
    }
    const retry = setTimeout(() => setQueue((q) => [...q]), 1000);
    return () => clearTimeout(retry);
  }, [queue]);
  useEffect(() => onTurns?.(turns), [turns, onTurns]);

  const path = useMemo(() => pathTo(turns, leaf), [turns, leaf]);
  useEffect(() => {
    const list = log.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [path.length, sending, problem, ownState?.requests[0]?.id, ownState?.agent?.waiting]);

  const limited = problem?.reason === 'limit' || problem?.reason === 'busy';
  const pending = ownState?.requests[0] ?? null;
  const busy = sending !== null || disabled;
  sendingNow.current = sending !== null;
  useEffect(() => onState?.({ mode, sending, limited }), [onState, mode, sending, limited]);

  async function send(prompt: string, parentId: string | null, again: boolean) {
    const message = prompt.trim();
    if (!message || busy || Array.from(message).length > WRITING_CHAT_LIMITS.prompt) return;
    setSending(message);
    setProblem(null);
    abort.current?.abort();
    abort.current = new AbortController();
    const signal = abort.current.signal;
    try {
      const id = draftId ?? (await ensureDraft());
      if (!id) throw new AiAssistError('unavailable');
      loadedFor.current = id;
      const result = await client.send(
        id,
        { parentId, prompt: message, article: latest.current.article(again) },
        signal,
      );
      if (signal.aborted) return;
      seen.current.add(result.turn.id);
      // 見に行く間隔で、答えより先に同じ節を読んでいることがある。同じ id は重ねない。
      setTurns((now) => (now.some((t) => t.id === result.turn.id) ? now : [...now, result.turn]));
      setLeaf(result.turn.id);
      setRemaining(result.remaining);
      if (!again) setText('');
      latest.current.onAnswer(result.turn, again);
    } catch (error) {
      if (!signal.aborted) setProblem(failure(error));
    } finally {
      if (!signal.aborted) setSending(null);
      requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    }
  }
  /** 自分の AI に頼む（サーバーに置き、自分の AI が待ち受けで受け取る）。 */
  async function askOwn(prompt: string) {
    const message = prompt.trim();
    if (!message || busy || pending || Array.from(message).length > WRITING_CHAT_LIMITS.prompt)
      return;
    setSending(message);
    setProblem(null);
    try {
      const id = draftId ?? (await ensureDraft());
      if (!id) throw new AiAssistError('unavailable');
      const made = await client.ask(id, { parentId: last?.id ?? null, prompt: message });
      setOwnState((s) => ({ agent: s?.agent ?? null, requests: [made] }));
      setText('');
    } catch (error) {
      setProblem(failure(error));
    } finally {
      setSending(null);
      requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    }
  }
  /** 答えを待つ頼みを取り下げて、Hub の AI に頼み直す（失敗したら文は入力欄に残る）。 */
  async function handOver() {
    if (!pending || !draftId || busy) return;
    const back = await client.withdraw(draftId, pending.id).catch(() => null);
    setOwnState((s) => (s ? { ...s, requests: [] } : s));
    if (!back) return;
    setMode('hub');
    setText(back.prompt);
    pendingAgain.current = null;
    await send(back.prompt, back.parentId, false);
  }
  const last = path[path.length - 1] ?? null;
  const handled = useRef(0);
  useEffect(() => {
    if (!request || request.id <= handled.current || busy || loading) return;
    handled.current = request.id;
    // 本文の「/AI に…」とキャンバスの送り口は Hub の AI に頼む（自分の AI へは Hub から送れない）。
    setMode('hub');
    pendingAgain.current = null;
    const parent = request.parentId === undefined ? (last?.id ?? null) : request.parentId;
    void send(request.prompt, parent, false);
    // send は描画ごとに作り直すので、頼み・手の空き・道の先だけで決める。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, busy, loading, last?.id]);
  const siblingsOf = (turn: ChatTurn) => turns.filter((t) => t.parentId === turn.parentId);

  const tools = ownAiTools(`${window.location.origin}/api/mcp`);
  const ownTool = own?.tool ? tools.find((t) => t.id === own.tool) : null;
  const startPrompt = draftId ? ownAiStartPrompt(draftId) : '';
  const ownName = ownState?.agent?.name ?? own?.name ?? '自分の AI';
  const waiting = Boolean(ownState?.agent?.waiting);
  const start = ownTool && startPrompt ? ownTool.start(startPrompt) : null;
  const ownTurns = turns.some((t) => t.speaker === 'own');
  async function startOwn(connection: { name: string; tool: OwnAiToolId | null }) {
    setConnectOpen(false);
    setOwn(connection);
    setMode('own');
    setProblem(null);
    if (!draftId) await ensureDraft();
  }
  const [promptCopied, setPromptCopied] = useState<boolean | null>(null);
  async function copyPrompt() {
    try {
      if (!navigator.clipboard?.writeText) throw Error();
      await navigator.clipboard.writeText(startPrompt);
      setPromptCopied(true);
    } catch {
      setPromptCopied(false);
    }
  }

  return (
    <section
      className="chat-pane"
      aria-label="AI との会話"
      data-mode={mode}
      data-list={sessions && listOpen ? '' : undefined}
    >
      <header className="chat-head">
        {/* 見出しの文字は読み上げだけ。見た目は「誰が受けているか」の札が見出しの代わり（狭い欄で札が切れないように）。 */}
        <h2>
          <Icon name="sparkle" size={18} />
          <span className="sr-only">AI と話して書く</span>
        </h2>
        {/* 誰が受けているか（DECISIONS 2026-12-17）：Hub の AI、自分の AI（点が待ち受け中／切れている）。 */}
        <span
          className={'chat-who chat-who--' + mode}
          role="status"
          data-state={
            mode === 'own' ? (waiting ? 'waiting' : ownState?.agent ? 'away' : 'idle') : undefined
          }
        >
          {mode === 'hub' ? (
            'Hub の AI'
          ) : (
            <>
              <i className="chat-who-dot" aria-hidden="true" />
              {ownName}
              {waiting ? (
                <span className="sr-only">・待ち受け中</span>
              ) : ownState?.agent ? (
                <span className="chat-who-away">・切れています</span>
              ) : null}
            </>
          )}
        </span>
        <span className="chat-head-actions">
          {sessions && (
            <>
              <Button
                className="chat-icon-button"
                aria-label="これまでの会話"
                aria-expanded={listOpen}
                onClick={() => setListOpen((v) => !v)}
              >
                <Icon name="clock" size={18} />
              </Button>
              <Button
                className="chat-icon-button"
                aria-label="新しく書く"
                disabled={busy}
                onClick={() => {
                  setListOpen(false);
                  sessions.onNew();
                }}
              >
                <Icon name="plus" size={18} />
              </Button>
            </>
          )}
          <Button
            className="chat-icon-button"
            aria-label="自分の AI をつなぐ"
            onClick={() => setConnectOpen(true)}
          >
            <Icon name="plug" size={18} />
          </Button>
          <Button
            className="chat-icon-button chat-expand"
            aria-label={expanded ? '会話を元の幅に戻す' : '会話を全画面にする'}
            aria-pressed={expanded}
            onClick={onToggleExpand}
          >
            <Icon name={expanded ? 'shrink' : 'expand'} size={18} />
          </Button>
        </span>
      </header>
      {sessions && listOpen && (
        <ChatSessions
          client={client}
          current={sessions.current}
          busy={busy}
          onClose={() => setListOpen(false)}
          onOpen={(id) => {
            setListOpen(false);
            sessions.onOpen(id);
          }}
        />
      )}
      <ol
        className="chat-log"
        ref={log}
        aria-busy={loading || sending !== null}
        aria-label="会話"
        // 自分の AI の会話にはボタンが無いので、キーボードでも会話を送り読みできるようにする。
        tabIndex={0}
      >
        {mode === 'hub' && path.length === 0 && (
          <li className="chat-msg chat-msg--ai">
            <span className="chat-speaker">
              <Icon name="sparkle" size={12} />
              Hub の AI
            </span>
            <p>{GREETING}</p>
          </li>
        )}
        {path.map((turn) => {
          const siblings = siblingsOf(turn);
          const at = siblings.findIndex((t) => t.id === turn.id);
          return (
            <li key={turn.id} className="chat-turn" data-speaker={turn.speaker}>
              {/* 別の答え keeps the same message; show it once, above the chosen answer. */}
              <div className="chat-msg chat-msg--me">
                <p>{turn.prompt}</p>
              </div>
              <div className={'chat-msg chat-msg--ai chat-msg--' + turn.speaker}>
                <span className="chat-speaker">
                  <Icon name={turn.speaker === 'own' ? 'plug' : 'sparkle'} size={12} />
                  {speakerName(turn)}
                </span>
                <p>{turn.reply}</p>
                {edited(turn) && (
                  <small className="chat-edited">
                    <Icon name="pencil" size={14} />
                    {turn.speaker === 'own' ? '記事に提案' : '記事に反映'}
                    {onRestore && (
                      <Button
                        className="chat-icon-button chat-restore"
                        aria-label="この版に戻す"
                        title="この版に戻す"
                        disabled={busy}
                        onClick={() => onRestore(turn)}
                      >
                        <Icon name="undo" size={14} />
                      </Button>
                    )}
                  </small>
                )}
                {siblings.length > 1 && (
                  <nav className="chat-siblings" aria-label="同じ指示への答え">
                    <Button
                      className="chat-icon-button"
                      aria-label="前の答え"
                      disabled={at <= 0 || busy}
                      onClick={() => setLeaf(latestLeaf(turns, siblings[at - 1]))}
                    >
                      ‹
                    </Button>
                    <span>
                      {at + 1}/{siblings.length}
                    </span>
                    <Button
                      className="chat-icon-button"
                      aria-label="次の答え"
                      disabled={at >= siblings.length - 1 || busy}
                      onClick={() => setLeaf(latestLeaf(turns, siblings[at + 1]))}
                    >
                      ›
                    </Button>
                  </nav>
                )}
              </div>
            </li>
          );
        })}
        {sending !== null && (
          <li className="chat-turn">
            {!(last && last.prompt === sending && sending === pendingAgain.current) && (
              <div className="chat-msg chat-msg--me">
                <p>{sending}</p>
              </div>
            )}
            <div className="chat-msg chat-msg--ai chat-msg--wait" role="status">
              <span className="chat-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="sr-only">AI が考えています</span>
            </div>
          </li>
        )}
        {pending && sending === null && (
          <li className="chat-turn">
            <div className="chat-msg chat-msg--me chat-msg--pending">
              <p>{pending.prompt}</p>
              {!pending.taken && (
                <span className="chat-pending">
                  <Icon name="clock" size={12} />
                  <span className="sr-only">{ownName} を待っています</span>
                </span>
              )}
            </div>
            {pending.taken && (
              <div className="chat-msg chat-msg--ai chat-msg--wait" role="status">
                <span className="chat-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="sr-only">{ownName} が考えています</span>
              </div>
            )}
          </li>
        )}
      </ol>
      {mode === 'own' && (
        <div className="chat-own">
          {!waiting && draftId && (
            <div className="chat-own-resume">
              <p className="chat-own-how">
                {ownName} に貼ると{ownState?.agent ? '再開します' : '待ち受けます'}
              </p>
              <div className="chat-own-line">
                <code>{startPrompt}</code>
                <Button
                  className="chat-icon-button"
                  aria-label="再開の 1 行をコピー"
                  onClick={() => void copyPrompt()}
                >
                  <Icon name={promptCopied ? 'check' : 'copy'} size={16} />
                </Button>
              </div>
              <span className="sr-only" role="status">
                {promptCopied ? 'コピーしました' : ''}
              </span>
              {start?.href && (
                <a
                  className="chat-own-start"
                  href={start.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    if (!start.prefilled) void copyPrompt();
                  }}
                >
                  {ownTool!.name} で開く
                  <Icon name="external" size={14} />
                </a>
              )}
            </div>
          )}
          {pending ? (
            <Button className="chat-choose-hub" disabled={busy} onClick={() => void handOver()}>
              Hub の AI に頼む
            </Button>
          ) : (
            <Button className="chat-choose-hub" onClick={() => setMode('hub')}>
              Hub の AI に切り替える
            </Button>
          )}
        </div>
      )}
      {mode === 'hub' && path.length === 0 && sending === null && !loading && (
        <div className="chat-starters" role="group" aria-label="話し始めの例">
          {STARTERS.map((s) => (
            <Button key={s} className="chat-chip" disabled={busy} onClick={() => setText(s + '。')}>
              {s}
            </Button>
          ))}
        </div>
      )}
      {problem && (
        <p className={'chat-problem' + (limited ? ' chat-problem--limit' : '')} role="alert">
          {problem.reason === 'limit'
            ? LIMIT_NOTE
            : problem.reason === 'busy'
              ? BUSY_NOTE
              : problem.message}
          {limited && (
            <>
              {' '}
              <Button className="chat-link-button" onClick={() => setConnectOpen(true)}>
                自分の AI をつなぐ
              </Button>
            </>
          )}
        </p>
      )}
      <form
        className="chat-input"
        onSubmit={(event) => {
          event.preventDefault();
          pendingAgain.current = null;
          if (mode === 'own') void askOwn(text);
          else void send(text, last?.id ?? null, false);
        }}
      >
        {mode === 'hub' && last && last.speaker === 'hub' && sending === null && !limited && (
          <Button
            type="button"
            className="chat-again"
            disabled={busy}
            onClick={() => {
              pendingAgain.current = last.prompt;
              void send(last.prompt, last.parentId, true);
            }}
          >
            <Icon name="retry" size={14} />
            別の答え
          </Button>
        )}
        <div className="chat-field">
          <label className="sr-only" htmlFor="chat-message">
            AI への返事
          </label>
          <textarea
            id="chat-message"
            ref={field}
            rows={2}
            value={text}
            maxLength={WRITING_CHAT_LIMITS.prompt * 2}
            disabled={disabled || (mode === 'hub' ? limited : pending !== null)}
            placeholder={
              mode === 'hub' && limited
                ? '今日はここまで。記事は自分で書けます'
                : '答える・頼む（Enter で送る）'
            }
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={() => (composing.current = false)}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !composing.current &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <Button
            type="submit"
            className="chat-send"
            aria-label="送る"
            disabled={busy || (mode === 'hub' ? limited : pending !== null) || !text.trim()}
          >
            <Icon name="send" size={18} />
          </Button>
        </div>
        <p className={'chat-note' + (mode === 'own' ? ' chat-note--own' : '')}>
          <Icon name="lock" size={12} />
          送った文は {mode === 'own' ? ownName : 'Cloudflare Workers AI'}
          に届き、会話はこの下書きと一緒に本人だけに保存されます。
          {mode === 'hub' &&
            remaining !== null &&
            remaining <= 5 &&
            ` 今日はあと ${remaining} 回。`}
        </p>
      </form>
      <ConnectDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        fetcher={fetcher}
        onStart={(connection) => void startOwn(connection)}
      />
    </section>
  );
}
