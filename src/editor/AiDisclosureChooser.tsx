import { useEffect, useMemo, useState } from 'react';
import { createAiDisclosureClient } from './ai-disclosure-client';
import Icon from '../shared/Icon';
import {
  AI_DISCLOSURE_HINTS,
  AI_DISCLOSURE_LABELS,
  AI_DISCLOSURE_LEVELS,
  type AiDisclosureLevel,
} from '../shared/ai-disclosure';
import '../shared/ai-disclosure.css';

/**
 * #362: the owner picks how much AI took part, in a field of its own beside the tags. A draft an
 * AI agent made over MCP starts at 「AI が生成」. Each change is saved at once and a published
 * article or project shows it right away, so it can be changed while it stays public.
 */
export default function AiDisclosureChooser({
  kind,
  draftId,
  csrfToken,
  fetcher,
}: {
  kind: 'articles' | 'projects';
  draftId: string;
  csrfToken: string;
  fetcher: typeof fetch;
}) {
  const client = useMemo(() => createAiDisclosureClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const [level, setLevel] = useState<AiDisclosureLevel | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLevel(undefined);
    setFailed(false);
    client.read(kind, draftId, controller.signal).then(
      (value) => setLevel(value.level),
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [client, kind, draftId, attempt]);
  const pick = async (next: AiDisclosureLevel) => {
    if (busy || next === level) return;
    setBusy(true);
    setMessage(null);
    try {
      const saved = await client.choose(kind, draftId, next);
      setLevel(saved.level);
      setMessage({ text: 'AI の利用を保存しました。', ok: true });
    } catch {
      setMessage({ text: '保存できませんでした。時間をおいてもう一度選んでください。', ok: false });
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset className="ai-disclosure-chooser" disabled={busy || (level === undefined && !failed)}>
      <legend>
        <Icon name="sparkle" size={16} /> AI の利用
      </legend>
      {failed ? (
        <p role="alert">
          いまの表示を確認できませんでした。
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            もう一度確認
          </button>
        </p>
      ) : (
        <div className="ai-disclosure-options">
          {AI_DISCLOSURE_LEVELS.map((value) => (
            <label className="ai-disclosure-option" key={value}>
              <input
                type="radio"
                name={`ai-disclosure-${draftId}`}
                value={value}
                checked={level === value}
                onChange={() => void pick(value)}
              />
              <span>{AI_DISCLOSURE_LABELS[value]}</span>
              {AI_DISCLOSURE_HINTS[value] && <small>{AI_DISCLOSURE_HINTS[value]}</small>}
            </label>
          ))}
        </div>
      )}
      <p
        className={
          'ai-disclosure-status' + (message && !message.ok ? ' ai-disclosure-status--error' : '')
        }
        // aria-live without role="status": the project screen already has one status region.
        aria-live="polite"
      >
        {message?.ok && <Icon name="check" size={18} />}
        <span className={message?.ok ? 'sr-only' : undefined}>{message?.text}</span>
      </p>
    </fieldset>
  );
}
