import { useMemo, useState } from 'react';
import { Button } from '@base-ui/react/button';
import Icon from '../../shared/Icon';
import { diffHunks, lineDiff } from './line-diff';

/**
 * What the AI just changed in the article (DECISIONS 2026-12-09). The change is already in the
 * editor, so keeping it is one press (or simply writing on); 戻す puts the article back.
 * Type: Notion AI / Cursor's accept–discard bar over the changed lines.
 */
export default function AiChangeReview({
  by,
  before,
  after,
  onKeep,
  onUndo,
  disabled,
}: {
  /** 自分の AI の名前（自分の AI の提案のとき）。null は Hub の AI。 */
  by: string | null;
  before: { title: string; body: string };
  after: { title: string; body: string };
  onKeep: () => void;
  onUndo: () => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(true);
  const label = by === null ? 'AI が直した所' : `${by} の提案`;
  const hunks = useMemo(
    () => diffHunks(lineDiff(before.body, after.body)),
    [before.body, after.body],
  );
  const added = hunks.filter((l) => l?.kind === 'add').length;
  const removed = hunks.filter((l) => l?.kind === 'remove').length;
  return (
    <section className="ai-change" aria-label={label}>
      <div className="ai-change-bar">
        <Button
          className="ai-change-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name={by === null ? 'sparkle' : 'plug'} size={16} />
          {label}
          <span className="ai-change-count">
            <span className="is-add">+{added}</span>
            <span className="is-remove">−{removed}</span>
          </span>
        </Button>
        <div className="ai-change-actions">
          <Button className="ai-change-undo" disabled={disabled} onClick={onUndo}>
            <Icon name="undo" size={16} />
            戻す
          </Button>
          <Button className="ai-change-keep" disabled={disabled} onClick={onKeep}>
            <Icon name="check" size={16} />
            受け入れる
          </Button>
        </div>
      </div>
      {open && (
        <div className="ai-change-diff">
          {before.title !== after.title && (
            <p className="ai-change-title">
              <del>{before.title || '（タイトルなし）'}</del>
              <span aria-hidden="true">→</span>
              <ins>{after.title}</ins>
            </p>
          )}
          {hunks.length > 0 && (
            <ol aria-label="本文の変更">
              {hunks.map((line, at) =>
                line === null ? (
                  <li key={at} className="is-gap" aria-hidden="true">
                    ⋯
                  </li>
                ) : (
                  <li key={at} className={'is-' + line.kind}>
                    <span className="sr-only">
                      {line.kind === 'add' ? '追加：' : line.kind === 'remove' ? '削除：' : ''}
                    </span>
                    {line.text || ' '}
                  </li>
                ),
              )}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
