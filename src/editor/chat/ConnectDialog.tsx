import { useEffect, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { Dialog } from '@base-ui/react/dialog';
import Icon from '../../shared/Icon';
import { listAgentConnections, type AgentConnection } from '../../agent/connections-client';
import { OWN_AI_TOOL_IDS, ownAiTools, toolOfConnection, type OwnAiToolId } from './own-ai-tools';

/**
 * 「自分の AI をつなぐ」のモーダル（DECISIONS 2026-12-09）。手本は FigJam と Idea Boost の同名のダイアログ。
 * 道具のカードは、その道具でいちばん短い道（コピーして追加の画面を開く、またはコピーする 1 行）を 1 つだけ出す。
 * 開いている間は 3 秒ごとに接続を読み、新しくつながったら「この AI で書き始める」を出す（再読み込みなし）。
 */
const POLL_MS = 3000;

async function writeClipboard(text: string) {
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export default function ConnectDialog({
  open,
  onOpenChange,
  fetcher,
  onStart,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fetcher: typeof fetch;
  /** つながった AI で書き始める。name はアプリが名乗った名前。 */
  onStart: (connection: { name: string; tool: OwnAiToolId | null }) => void;
}) {
  const mcpUrl = `${window.location.origin}/api/mcp`;
  const tools = ownAiTools(mcpUrl);
  const [connections, setConnections] = useState<AgentConnection[] | null>(null);
  const [fresh, setFresh] = useState<AgentConnection | null>(null);
  const [picked, setPicked] = useState<OwnAiToolId | null>(null);
  const [copied, setCopied] = useState<{ id: OwnAiToolId; ok: boolean } | null>(null);
  const known = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!open) {
      known.current = null;
      setFresh(null);
      setCopied(null);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const read = async () => {
      const state = await listAgentConnections(fetcher, controller.signal).catch(() => null);
      if (stopped) return;
      if (state) {
        const list = [...state.connections].sort((a, b) => b.createdAt - a.createdAt);
        setConnections(list);
        if (known.current === null) known.current = new Set(list.map((c) => c.id));
        else {
          const added = list.find((c) => !known.current!.has(c.id));
          if (added) {
            known.current.add(added.id);
            setFresh(added);
          }
        }
      }
      timer = setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, fetcher]);

  async function copy(id: OwnAiToolId, text: string) {
    setPicked(id);
    setCopied({ id, ok: await writeClipboard(text) });
  }
  const ready = fresh ?? connections?.[0] ?? null;
  const toolFor = (name: string) => toolOfConnection(name) ?? picked;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="own-ai-backdrop" />
        <Dialog.Popup className="own-ai-dialog" aria-describedby="own-ai-lead">
          <div className="own-ai-head">
            <Dialog.Title className="own-ai-title">
              <Icon name="plug" size={20} />
              自分の AI をつなぐ
            </Dialog.Title>
            <Dialog.Close className="chat-icon-button" aria-label="閉じる">
              <Icon name="close" size={20} />
            </Dialog.Close>
          </div>
          <p id="own-ai-lead" className="own-ai-lead">
            いつも使っている AI（あなたのサブスク）と話すと、Hub の画面で記事が育ちます。
          </p>
          {ready && (
            <div className="own-ai-ready" role="status">
              <p>
                <Icon name="check" size={18} />
                {fresh
                  ? `${fresh.clientName} がつながりました`
                  : `${ready.clientName} とつながっています`}
              </p>
              <Button
                className="own-ai-start"
                onClick={() => onStart({ name: ready.clientName, tool: toolFor(ready.clientName) })}
              >
                この AI で書き始める
              </Button>
            </div>
          )}
          <h3 className="own-ai-pick">{ready ? '別の AI をつなぐ' : '使っている AI を選ぶ'}</h3>
          <ul className="own-ai-tools">
            {OWN_AI_TOOL_IDS.map((id) => {
              const tool = tools.find((t) => t.id === id)!;
              const isPicked = picked === id;
              const result = copied?.id === id ? copied : null;
              return (
                <li key={id} className="own-ai-tool" data-picked={isPicked || undefined}>
                  <p className="own-ai-tool-name">{tool.name}</p>
                  <p className="own-ai-tool-sub">{tool.sub}</p>
                  {tool.open ? (
                    <a
                      className="own-ai-tool-action"
                      href={tool.open}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => void copy(id, tool.copy.text)}
                    >
                      <Icon name="copy" size={16} />
                      URL をコピーして開く
                      <Icon name="external" size={14} />
                    </a>
                  ) : (
                    <Button
                      className="own-ai-tool-action"
                      onClick={() => void copy(id, tool.copy.text)}
                    >
                      <Icon name="copy" size={16} />
                      {tool.copy.kind === 'command' ? 'コマンドをコピー' : 'URL をコピー'}
                    </Button>
                  )}
                  <p className="own-ai-tool-status" aria-live="polite">
                    {result
                      ? result.ok
                        ? 'コピーしました'
                        : 'コピーできませんでした。下を選んでコピーしてください'
                      : ''}
                  </p>
                  {isPicked && (
                    <div className="own-ai-next">
                      {result && !result.ok && <code>{tool.copy.text}</code>}
                      <p>次に：{tool.next}</p>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="own-ai-foot">
            <Icon name="lock" size={12} />
            AI にできることは「接続を許可する」の画面に出ます。解除は
            <a href="/account">マイページ</a>から。
          </p>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
