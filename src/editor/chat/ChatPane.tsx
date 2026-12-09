import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { Link } from 'react-router-dom';
import Icon from '../../shared/Icon';
import { AiAssistError } from '../ai-assist-client';
import {
  WRITING_CHAT_LIMITS,
  pathTo,
  type ChatArticle,
  type ChatTurn,
} from '../../shared/writing-chat';
import type { ChatClient } from './chat-client';
import './chat.css';

/**
 * 「AI と話して書く」の会話の欄（DECISIONS 2026-12-09）。型：ChatGPT・Claude のチャット欄と、
 * Notion AI の「書きながら頼む」。AI は 1 回に 1 つだけ聞き、答えから右の記事を育てる。
 *
 * - 会話は節（1 つの指示と 1 つの回答）の木。表示するのは、選んだ葉から根までの道。
 * - 「別の答え」は同じ親・同じ指示で兄弟の節を足す。前の答えは消さず、‹ › で行き来できる。
 * - 上限に達しても、右の記事は手で書き続けられる。
 */
const GREETING =
  'こんにちは。一緒に記事を書きましょう。最近、何を作りましたか？授業の課題でも、個人で作ったものでも大丈夫です。';
const STARTERS = ['ゲームを作った', 'Web サイトを作った', 'エラーで詰まって直した'];
const LIMIT_NOTE =
  '今日の AI はここまでです。続きは右の記事に自分で書くか、自分の AI エージェント（MCP）で続けられます。';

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
  draftId,
  ensureDraft,
  article,
  disabled,
  onAnswer,
  onTurns,
  expanded,
  onToggleExpand,
  request = null,
}: {
  client: ChatClient;
  draftId: string | null;
  /** Creates the draft on the first message, so opening the screen alone leaves nothing behind. */
  ensureDraft: () => Promise<string | null>;
  /** The article sent with a message; for 別の答え, as it was before the answer being replaced. */
  article: (again: boolean) => ChatArticle;
  disabled: boolean;
  /** An answer arrived; `again` when it replaces the answer just shown (別の答え). */
  onAnswer: (turn: ChatTurn, again: boolean) => void;
  onTurns?: (turns: ChatTurn[]) => void;
  expanded: boolean;
  onToggleExpand: () => void;
  /** 本文の「/AI に…」からの頼み。手が空いたら、今の道の続きとして 1 回だけ送る。 */
  request?: { id: number; prompt: string } | null;
}) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [leaf, setLeaf] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState<string | null>(null);
  const [problem, setProblem] = useState<AiAssistError | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const log = useRef<HTMLOListElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const abort = useRef<AbortController | null>(null);
  const loadedFor = useRef<string | null>(null);
  // The message of a pending 別の答え: it is already on screen, so the wait row shows no copy of it.
  const pendingAgain = useRef<string | null>(null);
  // The answer arrives after the draft was made, so it must reach the editor's current handlers.
  const latest = useRef({ onAnswer, article });
  latest.current = { onAnswer, article };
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
        setTurns((now) => (now.length ? now : value));
        setLeaf((now) => now ?? latestLeaf(value, value.find((t) => t.parentId === null) ?? null));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [client, draftId]);
  useEffect(() => onTurns?.(turns), [turns, onTurns]);

  const path = useMemo(() => pathTo(turns, leaf), [turns, leaf]);
  useEffect(() => {
    const list = log.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [path.length, sending, problem]);

  const limited = problem?.reason === 'limit' || problem?.reason === 'busy';
  const busy = sending !== null || disabled;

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
      setTurns((now) => [...now, result.turn]);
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
  const last = path[path.length - 1] ?? null;
  const handled = useRef(0);
  useEffect(() => {
    if (!request || request.id <= handled.current || busy || loading) return;
    handled.current = request.id;
    void send(request.prompt, last?.id ?? null, false);
    // send は描画ごとに作り直すので、頼み・手の空き・道の先だけで決める。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, busy, loading, last?.id]);
  const siblingsOf = (turn: ChatTurn) => turns.filter((t) => t.parentId === turn.parentId);

  return (
    <section className="chat-pane" aria-label="AI との会話">
      <header className="chat-head">
        <h2>
          <Icon name="sparkle" size={18} />
          AI と話して書く
        </h2>
        <Button
          className="chat-icon-button"
          aria-label={expanded ? '会話を元の幅に戻す' : '会話を全画面にする'}
          aria-pressed={expanded}
          onClick={onToggleExpand}
        >
          <Icon name={expanded ? 'shrink' : 'expand'} size={18} />
        </Button>
      </header>
      <ol className="chat-log" ref={log} aria-busy={loading || sending !== null}>
        <li className="chat-msg chat-msg--ai">
          <p>{GREETING}</p>
        </li>
        {path.map((turn) => {
          const siblings = siblingsOf(turn);
          const at = siblings.findIndex((t) => t.id === turn.id);
          return (
            <li key={turn.id} className="chat-turn">
              {/* 別の答え keeps the same message; show it once, above the chosen answer. */}
              <div className="chat-msg chat-msg--me">
                <p>{turn.prompt}</p>
              </div>
              <div className="chat-msg chat-msg--ai">
                <p>{turn.reply}</p>
                {edited(turn) && (
                  <small className="chat-edited">
                    <Icon name="pencil" size={14} />
                    記事に反映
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
      </ol>
      {path.length === 0 && sending === null && !loading && (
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
          {limited ? LIMIT_NOTE : problem.message}
          {limited && (
            <>
              {' '}
              <Link to="/agents">AI エージェントでつなぐ</Link>
            </>
          )}
        </p>
      )}
      <form
        className="chat-input"
        onSubmit={(event) => {
          event.preventDefault();
          pendingAgain.current = null;
          void send(text, last?.id ?? null, false);
        }}
      >
        {last && sending === null && !limited && (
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
            disabled={disabled || limited}
            placeholder={
              limited ? '今日はここまで。右の記事に自分で書けます' : '答えを書く（Enter で送る）'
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
            disabled={busy || limited || !text.trim()}
          >
            <Icon name="send" size={18} />
          </Button>
        </div>
        <p className="chat-note">
          <Icon name="lock" size={12} />
          送った文は Cloudflare Workers AI に届き、会話はこの下書きと一緒に本人だけに保存されます。
          {remaining !== null && remaining <= 5 && ` 今日はあと ${remaining} 回。`}
        </p>
      </form>
    </section>
  );
}
const edited = (turn: ChatTurn) =>
  Boolean(turn.edits.title || turn.edits.sections.length || turn.edits.tags.length);
