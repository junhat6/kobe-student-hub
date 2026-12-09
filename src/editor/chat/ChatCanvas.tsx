import '@xyflow/react/dist/style.css';
import './canvas.css';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { Dialog } from '@base-ui/react/dialog';
import {
  Background,
  Controls,
  Handle,
  Panel,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeChangeset,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react';
import Icon from '../../shared/Icon';
import {
  WRITING_CANVAS_ARTICLE,
  WRITING_CHAT_LIMITS,
  pathTo,
  type CanvasPositions,
  type ChatTurn,
} from '../../shared/writing-chat';
import type { ChatClient } from './chat-client';
import {
  ARTICLE_CARD_WIDTH,
  TURN_CARD_WIDTH,
  headingsOf,
  pathIds,
  placeAll,
  proposals,
  sourceOfHeadings,
} from './canvas-layout';

/**
 * 「AI と話して書く」の 3 つ目の見方：キャンバス（DECISIONS 2026-12-10）。型は graphait（カード＝1 つの指示と
 * 1 つの回答、枝分かれ、根からの道が文脈、生成済みは書き換えない）と Idea Boost の PRD のグラフ。
 *
 * - 会話の節は 1 枚のカード。作り直し・別の切り口は同じ親から分かれた枝。誰の AI の答えかをカードに出す。
 * - 記事（Markdown）も 1 枚のカード。記事に提案した節のカードから記事へ線を引き、見出しから元の節へたどれる。
 * - パン・ズームで見渡し、カードか記事をダブルクリック（キーボードは全画面のボタン）で全画面、Esc で戻る。
 * - 選んだカードから続きを聞くと、そこから枝が伸びる（Hub の AI はここから送る。自分の AI には頼む文を渡す）。
 * - 自動で並べ、本人が動かした位置だけ下書きごとに覚える（サーバー。端末の保存領域には何も残さない）。
 * - キャンバスを開いたときだけ読み込む（React Flow は別 chunk）。PC だけ。スマホは会話と記事の 2 枚のまま。
 */
type TurnData = {
  kind: 'turn';
  turn: ChatTurn;
  selected: boolean;
  onPath: boolean;
  branch: { at: number; of: number } | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
};
type ArticleData = {
  kind: 'article';
  title: string;
  headings: { text: string; from: ChatTurn | null }[];
  excerpt: string;
  selected: boolean;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
};
type CardNode = Node<TurnData, 'turn'> | Node<ArticleData, 'article'>;

const speakerName = (turn: ChatTurn) =>
  turn.speaker === 'own' ? (turn.agent ?? '自分の AI') : 'Hub の AI';
const hidden = { opacity: 0, pointerEvents: 'none' } as const;
const clip = (s: string, n: number) => {
  const chars = Array.from(s.replace(/\s+/g, ' ').trim());
  return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
};

const TurnCard = memo(function TurnCard({ data }: NodeProps<Node<TurnData, 'turn'>>) {
  const { turn } = data;
  const sections = turn.edits.sections.map((s) => s.heading);
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} style={hidden} />
      <article
        className="canvas-card canvas-turn"
        data-speaker={turn.speaker}
        data-selected={data.selected || undefined}
        data-path={data.onPath || undefined}
        style={{ width: TURN_CARD_WIDTH }}
        onDoubleClick={() => data.onOpen(turn.id)}
      >
        <button
          type="button"
          className="canvas-card-hit"
          aria-pressed={data.selected}
          aria-label={`${clip(turn.prompt, 40)}（${speakerName(turn)}の答え）`}
          onClick={() => data.onSelect(turn.id)}
        />
        <p className="canvas-me">{clip(turn.prompt, 120)}</p>
        <p className="canvas-ai">
          <span className="canvas-speaker">
            <Icon name={turn.speaker === 'own' ? 'plug' : 'sparkle'} size={12} />
            {speakerName(turn)}
          </span>
          {clip(turn.reply, 120)}
        </p>
        {(sections.length > 0 || turn.edits.title) && (
          <small className="canvas-proposal">
            <Icon name="pencil" size={12} />
            {[turn.edits.title && '題', ...sections.map((h) => '## ' + h)]
              .filter(Boolean)
              .join('、')}
          </small>
        )}
        <span className="canvas-card-foot">
          {data.branch && (
            <span
              className="canvas-branch"
              aria-label={`枝 ${data.branch.of} 本のうち ${data.branch.at} 本目`}
            >
              {data.branch.at}/{data.branch.of}
            </span>
          )}
          {data.selected && (
            <button
              type="button"
              className="canvas-open nodrag"
              aria-label="このカードを全画面で見る"
              onClick={() => data.onOpen(turn.id)}
            >
              <Icon name="expand" size={14} />
            </button>
          )}
        </span>
      </article>
      <Handle type="source" position={Position.Right} isConnectable={false} style={hidden} />
    </>
  );
});

const ArticleCard = memo(function ArticleCard({ data }: NodeProps<Node<ArticleData, 'article'>>) {
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} style={hidden} />
      <article
        className="canvas-card canvas-article"
        data-selected={data.selected || undefined}
        style={{ width: ARTICLE_CARD_WIDTH }}
        onDoubleClick={() => data.onOpen(WRITING_CANVAS_ARTICLE)}
      >
        <button
          type="button"
          className="canvas-card-hit"
          aria-pressed={data.selected}
          aria-label="記事"
          onClick={() => data.onSelect(WRITING_CANVAS_ARTICLE)}
        />
        <span className="canvas-article-kind">
          <Icon name="doc" size={14} />
          記事
        </span>
        <h3 className="canvas-article-title">{data.title || '（題はまだありません）'}</h3>
        {data.headings.length > 0 ? (
          <ol className="canvas-headings" aria-label="記事の見出し">
            {data.headings.map((h, i) => (
              <li key={h.text + i}>
                {h.from ? (
                  <button
                    type="button"
                    className="canvas-heading nodrag"
                    aria-label={`「${h.text}」を提案した会話へ`}
                    onClick={() => data.onSelect(h.from!.id)}
                  >
                    ## {h.text}
                    <Icon name={h.from.speaker === 'own' ? 'plug' : 'sparkle'} size={12} />
                  </button>
                ) : (
                  <span className="canvas-heading">## {h.text}</span>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <p className="canvas-excerpt">{data.excerpt || '（本文はまだありません）'}</p>
        )}
        <span className="canvas-card-foot">
          <button
            type="button"
            className="canvas-open nodrag"
            aria-label="記事を全画面で開く"
            onClick={() => data.onOpen(WRITING_CANVAS_ARTICLE)}
          >
            <Icon name="expand" size={14} />
          </button>
        </span>
      </article>
    </>
  );
});
const nodeTypes = { turn: TurnCard, article: ArticleCard };

export default function ChatCanvas({
  client,
  draftId,
  turns,
  article,
  sending,
  busy,
  limited,
  onContinue,
  ownPrompt,
  onOpenArticle,
}: {
  client: ChatClient;
  draftId: string | null;
  turns: ChatTurn[];
  article: { title: string; body: string };
  /** Hub の AI に送っている途中の指示（その間は送れない）。 */
  sending: string | null;
  busy: boolean;
  /** Hub の AI が今日の上限に達した。 */
  limited: boolean;
  /** 選んだカード（null は根）から Hub の AI に続きを聞く。 */
  onContinue: (parentId: string | null, prompt: string) => void;
  /** 選んだカードから自分の AI に続きを頼む文。 */
  ownPrompt: (turnId: string, ask: string) => string;
  /** 記事を全画面（記事の欄）で開く。Esc でキャンバスに戻る。 */
  onOpenArticle: () => void;
}) {
  const [saved, setSaved] = useState<CanvasPositions>({});
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const [selected, setSelected] = useState<string | null>(null);
  const [full, setFull] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [copied, setCopied] = useState<boolean | null>(null);
  const flow = useRef<ReactFlowInstance<CardNode> | null>(null);
  const composing = useRef(false);
  // 開いたときに見せる所：会話が短ければ全体、長ければいちばん新しい節までの最後の 4 枚（全体は「全体を見る」で）。
  const [initialFit] = useState(() => {
    if (turns.length <= 8) return { maxZoom: 0.9, padding: 0.2 };
    const newest = turns.reduce((a, t) => (t.createdAt >= a.createdAt ? t : a));
    const tail = pathTo(turns, newest.id).slice(-4);
    return { maxZoom: 0.9, padding: 0.25, nodes: tail.map((t) => ({ id: t.id })) };
  });

  useEffect(() => {
    if (!draftId) return;
    const controller = new AbortController();
    void client.readLayout(draftId, controller.signal).then((p) => {
      if (!controller.signal.aborted) setSaved(p);
    });
    return () => controller.abort();
  }, [client, draftId]);

  // 動かし終えた位置をまとめて保存する（少し待ってから 1 回。失敗しても画面の位置はそのまま）。
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(saveTimer.current), []);
  const remember = useCallback(
    (id: string, x: number, y: number) => {
      if (!draftId) return;
      const next = {
        ...savedRef.current,
        [id]: [Math.round(x), Math.round(y)] as [number, number],
      };
      setSaved(next);
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => void client.saveLayout(draftId, next), 600);
    },
    [client, draftId],
  );

  const byId = useMemo(() => new Map(turns.map((t) => [t.id, t])), [turns]);
  const pathSet = useMemo(() => pathIds(turns, selected), [turns, selected]);
  const onSelect = useCallback((id: string) => {
    setSelected(id);
    setCopied(null);
  }, []);
  const onOpen = useCallback(
    (id: string) => {
      if (id === WRITING_CANVAS_ARTICLE) onOpenArticle();
      else setFull(id);
    },
    [onOpenArticle],
  );
  const headings = useMemo(() => headingsOf(article.body), [article.body]);
  const sources = useMemo(() => sourceOfHeadings(turns, headings), [turns, headings]);

  const built = useMemo((): CardNode[] => {
    const at = placeAll(turns, saved);
    const siblings = new Map<string | null, ChatTurn[]>();
    for (const t of [...turns].sort((a, b) => a.createdAt - b.createdAt)) {
      const list = siblings.get(t.parentId) ?? [];
      list.push(t);
      siblings.set(t.parentId, list);
    }
    const nodes: CardNode[] = turns.map((turn) => {
      const sibs = siblings.get(turn.parentId) ?? [turn];
      return {
        id: turn.id,
        type: 'turn',
        position: at.get(turn.id)!,
        data: {
          kind: 'turn',
          turn,
          selected: selected === turn.id,
          onPath: pathSet.has(turn.id),
          branch: sibs.length > 1 ? { at: sibs.indexOf(turn) + 1, of: sibs.length } : null,
          onSelect,
          onOpen,
        },
      };
    });
    nodes.push({
      id: WRITING_CANVAS_ARTICLE,
      type: 'article',
      position: at.get(WRITING_CANVAS_ARTICLE)!,
      data: {
        kind: 'article',
        title: article.title,
        headings: headings.map((text) => ({ text, from: sources.get(text) ?? null })),
        excerpt: clip(article.body, 160),
        selected: selected === WRITING_CANVAS_ARTICLE,
        onSelect,
        onOpen,
      },
    });
    return nodes;
  }, [turns, saved, selected, pathSet, onSelect, onOpen, article, headings, sources]);

  // React Flow が測った大きさを残したまま、読み直した節・選択を重ねる。動かしている最中のカードは動かさない。
  const [nodes, setNodes] = useState<CardNode[]>(built);
  useEffect(() => {
    setNodes((current) => {
      const previous = new Map(current.map((n) => [n.id, n]));
      return built.map((node) => {
        const before = previous.get(node.id);
        if (!before) return node;
        return {
          ...before,
          data: node.data,
          position: before.dragging ? before.position : node.position,
        } as CardNode;
      });
    });
  }, [built]);

  const edges = useMemo((): Edge[] => {
    const out: Edge[] = [];
    for (const turn of turns)
      if (turn.parentId && byId.has(turn.parentId)) {
        const onPath = pathSet.has(turn.id) && pathSet.has(turn.parentId);
        out.push({
          id: `${turn.parentId}->${turn.id}`,
          source: turn.parentId,
          target: turn.id,
          className: onPath ? 'canvas-edge canvas-edge--path' : 'canvas-edge',
          zIndex: onPath ? 1 : 0,
          selectable: false,
          focusable: false,
        });
      }
    for (const turn of proposals(turns)) {
      const lit = selected === turn.id || selected === WRITING_CANVAS_ARTICLE;
      out.push({
        id: `${turn.id}->article`,
        source: turn.id,
        target: WRITING_CANVAS_ARTICLE,
        className: 'canvas-edge canvas-edge--article' + (lit ? ' canvas-edge--lit' : ''),
        zIndex: lit ? 2 : 0,
        selectable: false,
        focusable: false,
        ...(lit
          ? {
              label: clip(
                [turn.edits.title && '題', ...turn.edits.sections.map((s) => '## ' + s.heading)]
                  .filter(Boolean)
                  .join(' '),
                40,
              ),
              labelBgPadding: [6, 3] as [number, number],
              labelBgBorderRadius: 6,
            }
          : {}),
      });
    }
    return out;
  }, [turns, byId, pathSet, selected]);

  // 増えたカード（新しい答え）を画面の中へ寄せて選ぶ。
  const count = useRef(turns.length);
  useEffect(() => {
    if (turns.length > count.current) {
      const newest = turns.reduce((a, t) => (t.createdAt >= a.createdAt ? t : a));
      setSelected(newest.id);
      const node = flow.current?.getNode(newest.id);
      if (node)
        void flow.current?.setCenter(node.position.x + TURN_CARD_WIDTH / 2, node.position.y + 80, {
          zoom: flow.current.getZoom(),
          duration: 300,
        });
    }
    count.current = turns.length;
  }, [turns]);

  const chosen = selected && selected !== WRITING_CANVAS_ARTICLE ? byId.get(selected) : null;
  // 何も選んでいないときは、いちばん新しい節の続き（会話がまだ無ければ最初の指示）。
  const newest = turns.length ? turns.reduce((a, t) => (t.createdAt >= a.createdAt ? t : a)) : null;
  const from = chosen ?? newest;
  const fullTurn = full ? byId.get(full) : null;
  const fullPath = useMemo(() => (full ? pathTo(turns, full) : []), [turns, full]);

  function send() {
    const message = text.trim();
    if (!message || busy || limited || Array.from(message).length > WRITING_CHAT_LIMITS.prompt)
      return;
    onContinue(from?.id ?? null, message);
    setText('');
  }
  async function copyOwn() {
    if (!from || !draftId) return;
    try {
      if (!navigator.clipboard?.writeText) throw Error();
      await navigator.clipboard.writeText(ownPrompt(from.id, text));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="chat-canvas" aria-label="会話と記事のキャンバス">
      <ReactFlow<CardNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onInit={(instance) => {
          flow.current = instance;
        }}
        onNodesChange={(changes: NodeChangeset<CardNode>) =>
          setNodes((current) => changes.applyTo(current))
        }
        onNodeDragStop={(_event, node) => remember(node.id, node.position.x, node.position.y)}
        onPaneClick={() => setSelected(null)}
        nodesConnectable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        zoomOnDoubleClick={false}
        onlyRenderVisibleElements
        minZoom={0.2}
        maxZoom={1.5}
        fitView
        fitViewOptions={initialFit}
        forceColorMode="light"
        ariaLabelConfig={{
          'controls.ariaLabel': '表示の操作',
          'controls.zoomIn.ariaLabel': '拡大',
          'controls.zoomOut.ariaLabel': '縮小',
          'controls.fitView.ariaLabel': '全体を見る',
        }}
      >
        <Background gap={22} size={1.4} />
        <Controls showInteractive={false} position="bottom-left" />
        <Panel position="bottom-center" className="canvas-composer-panel">
          <form
            className="canvas-composer"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <p className="canvas-from" aria-live="polite">
              <Icon name="reply" size={14} />
              {from ? (
                <>
                  <span className="sr-only">続ける元：</span>
                  {clip(from.prompt, 36)}
                </>
              ) : (
                '最初の質問'
              )}
            </p>
            <div className="canvas-field">
              <label className="sr-only" htmlFor="canvas-message">
                選んだカードの続きを Hub の AI に聞く
              </label>
              <textarea
                id="canvas-message"
                rows={1}
                value={text}
                maxLength={WRITING_CHAT_LIMITS.prompt * 2}
                disabled={busy || limited}
                placeholder={
                  limited ? '今日の Hub の AI はここまで' : 'このカードの続きを聞く（Enter で送る）'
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
                    send();
                  }
                }}
              />
              <Button
                type="submit"
                className="chat-send"
                aria-label="Hub の AI に送る"
                disabled={busy || limited || !text.trim()}
              >
                <Icon name="send" size={18} />
              </Button>
              {from && draftId && (
                <Button
                  type="button"
                  className="canvas-own"
                  aria-label="自分の AI で続ける（頼む文をコピー）"
                  onClick={() => void copyOwn()}
                >
                  <Icon name={copied ? 'check' : 'plug'} size={18} />
                </Button>
              )}
            </div>
            <span className="sr-only" role="status">
              {sending ? 'AI が考えています' : copied ? '頼む文をコピーしました' : ''}
            </span>
            {copied === false && from && draftId && (
              <code className="chat-own-prompt" role="alert">
                {ownPrompt(from.id, text)}
              </code>
            )}
          </form>
        </Panel>
        {sending && (
          <Panel position="top-center" className="canvas-wait" role="status">
            <span className="chat-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {clip(sending, 30)}
          </Panel>
        )}
      </ReactFlow>
      <Dialog.Root open={Boolean(fullTurn)} onOpenChange={(open) => !open && setFull(null)}>
        <Dialog.Portal>
          <Dialog.Backdrop className="canvas-full-backdrop" />
          <Dialog.Popup className="canvas-full">
            {fullTurn && (
              <>
                <header className="canvas-full-head">
                  <Dialog.Title className="canvas-full-title">
                    <Icon name={fullTurn.speaker === 'own' ? 'plug' : 'sparkle'} size={16} />
                    {speakerName(fullTurn)} との 1 往復
                  </Dialog.Title>
                  <Dialog.Close className="chat-icon-button" aria-label="キャンバスに戻る">
                    <Icon name="shrink" size={18} />
                  </Dialog.Close>
                </header>
                <div className="canvas-full-body">
                  {fullPath.length > 1 && (
                    <details className="canvas-full-path">
                      <summary>ここまでの会話（{fullPath.length - 1} 往復）</summary>
                      <ol>
                        {fullPath.slice(0, -1).map((t) => (
                          <li key={t.id}>
                            <p className="canvas-me">{t.prompt}</p>
                            <p className="canvas-ai">{t.reply}</p>
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                  <div className="chat-msg chat-msg--me">
                    <p>{fullTurn.prompt}</p>
                  </div>
                  <div className={'chat-msg chat-msg--ai chat-msg--' + fullTurn.speaker}>
                    <span className="chat-speaker">
                      <Icon name={fullTurn.speaker === 'own' ? 'plug' : 'sparkle'} size={12} />
                      {speakerName(fullTurn)}
                    </span>
                    <p>{fullTurn.reply}</p>
                  </div>
                  {(fullTurn.edits.title ||
                    fullTurn.edits.sections.length > 0 ||
                    fullTurn.edits.tags.length > 0) && (
                    <section className="canvas-full-proposal" aria-label="記事への提案">
                      <h3>
                        <Icon name="pencil" size={14} />
                        記事への提案
                      </h3>
                      {fullTurn.edits.title && (
                        <p className="canvas-full-ptitle">題：{fullTurn.edits.title}</p>
                      )}
                      {fullTurn.edits.tags.length > 0 && (
                        <p className="canvas-full-tags">タグ：{fullTurn.edits.tags.join('、')}</p>
                      )}
                      {fullTurn.edits.sections.map((s, i) => (
                        <div key={s.heading + i} className="canvas-full-section">
                          <h4>## {s.heading}</h4>
                          <p>{s.body}</p>
                        </div>
                      ))}
                    </section>
                  )}
                </div>
                <footer className="canvas-full-foot">
                  <Button
                    className="chat-own-copy"
                    onClick={() => {
                      setSelected(fullTurn.id);
                      setFull(null);
                      requestAnimationFrame(() =>
                        document.getElementById('canvas-message')?.focus(),
                      );
                    }}
                  >
                    <Icon name="reply" size={14} />
                    ここから続ける
                  </Button>
                </footer>
              </>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
