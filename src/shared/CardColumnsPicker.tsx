import { useCallback, useState } from 'react';
import {
  type CardColumns,
  type CardScreen,
  narrowColumns,
  readCardColumns,
  wideColumns,
  writeCardColumns,
} from './card-columns';
import './card-columns.css';

/**
 * The viewer's column choice for one screen. Read synchronously on the first render (no server
 * render here), so the list never paints with the default and then jumps.
 */
export function useCardColumns(screen: CardScreen) {
  const [columns, setColumns] = useState<CardColumns>(() => readCardColumns(screen));
  const choose = useCallback(
    (next: Partial<CardColumns>) =>
      setColumns((current) => {
        const value = { ...current, ...next };
        writeCardColumns(screen, value);
        return value;
      }),
    [screen],
  );
  /** Spread on the list element: CSS picks the wide or narrow count by the list's width. */
  const gridProps = {
    'data-cols': columns.wide,
    'data-cols-narrow': columns.narrow,
  } as const;
  return { columns, choose, gridProps };
}

/** An n×n grid of squares, as the owner asked: 2×2 for two columns, 1×1 for one. */
function GridIcon({ n }: { n: number }) {
  const gap = n > 2 ? 1.5 : 2;
  const cell = (18 - gap * (n - 1)) / n;
  return (
    <svg className="card-cols-icon" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
      {Array.from({ length: n * n }, (_, i) => (
        <rect
          key={i}
          x={(i % n) * (cell + gap)}
          y={Math.floor(i / n) * (cell + gap)}
          width={cell}
          height={cell}
          rx={n > 3 ? 0.6 : 1}
        />
      ))}
    </svg>
  );
}

/**
 * Toggle buttons (aria-pressed), like the 新着/人気 switch beside them: Tab reaches each one and
 * Enter/Space picks it. Only the set that fits the list's width is shown (CSS); the hidden set is
 * display:none, so it is out of the tab order and the accessibility tree too.
 */
export function CardColumnsPicker({
  columns,
  choose,
}: Pick<ReturnType<typeof useCardColumns>, 'columns' | 'choose'>) {
  return (
    <div className="card-cols-picker" role="group" aria-label="一覧の列数">
      {wideColumns.map((n) => (
        <button
          key={`w${n}`}
          type="button"
          className="card-cols-btn card-cols-wide"
          aria-pressed={columns.wide === n}
          aria-label={`${n}列`}
          title={`${n}列`}
          onClick={() => choose({ wide: n })}
        >
          <GridIcon n={n} />
        </button>
      ))}
      {narrowColumns.map((n) => (
        <button
          key={`n${n}`}
          type="button"
          className="card-cols-btn card-cols-narrow"
          aria-pressed={columns.narrow === n}
          aria-label={`${n}列`}
          title={`${n}列`}
          onClick={() => choose({ narrow: n })}
        >
          <GridIcon n={n} />
        </button>
      ))}
    </div>
  );
}
