import { useEffect, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import Icon from '../../shared/Icon';
import { AI_ASSIST_LIMITS } from '../../shared/ai-assist';
import { withoutSvgBlocks } from '../../shared/svg-figure';
import { AiAssistError, type createAiAssistClient } from '../ai-assist-client';

/**
 * 題が空のまま記事が育ったときの「題の案」（DECISIONS 2026-12-10）。AI と話して書くの AI は題を
 * 出さないことがある（本番で確かめた）ので、題の欄の下に、会話で育った記事から題の案を 3 つ出す。
 * 押したときだけ Hub の AI（書く手伝いの「提案」と同じ 1 回）を呼ぶ。案を押すと題に入る（いつもの編集・自動保存）。
 * 型は note・Zenn の「タイトル案」と、Notion AI の候補チップ。
 */
const MIN_BODY = 30;
export default function TitleIdeas({
  ask,
  title,
  body,
  disabled,
  onPick,
}: {
  ask: ReturnType<typeof createAiAssistClient>;
  title: string;
  body: string;
  disabled: boolean;
  onPick: (title: string) => void;
}) {
  const [ideas, setIdeas] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const enough = Array.from(body.trim()).length >= MIN_BODY;
  if (title.trim() || !enough) return null;

  async function suggest() {
    abort.current?.abort();
    abort.current = new AbortController();
    setBusy(true);
    setProblem('');
    try {
      const clipped = Array.from(withoutSvgBlocks(body, '（図）'))
        .slice(0, AI_ASSIST_LIMITS.body)
        .join('');
      const result = await ask(
        { feature: 'suggest', title: '', body: clipped },
        abort.current.signal,
      );
      setIdeas(result.titles);
    } catch (error) {
      if (error instanceof DOMException) return;
      setProblem(
        (error instanceof AiAssistError ? error : new AiAssistError('unavailable')).message,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="title-ideas" role="group" aria-label="題の案">
      <Button
        className="template-chip ai-chip"
        disabled={disabled || busy}
        onClick={() => void suggest()}
      >
        <Icon name="sparkle" size={14} />
        {busy ? '考えています…' : ideas ? '別の題の案' : '題の案を出す'}
      </Button>
      {ideas?.map((idea) => (
        <Button
          key={idea}
          className="template-chip title-idea"
          disabled={disabled}
          onClick={() => onPick(idea)}
        >
          {idea}
        </Button>
      ))}
      {problem && (
        <p className="ai-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
