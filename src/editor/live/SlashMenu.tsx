import { useEffect, useRef, type CSSProperties } from 'react';
import type { SlashGroup, SlashItem, SlashItemId } from './markdown-lines';

const GROUPS: { key: SlashGroup; label: string }[] = [
  { key: 'format', label: '書式' },
  { key: 'insert', label: '入れる' },
  { key: 'ai', label: 'AI・表示' },
];

export const slashOptionId = (menuId: string, item: SlashItemId) => `${menuId}-${item}`;

/**
 * 本文で「/」を打つと出る一覧（型：Notion・note の「+」）。フォーカスは本文に残したまま、
 * 上下キー・Enter・Tab・Esc は本文が受けて、ここは選ばれている項目を見せる。
 */
export default function SlashMenu({
  id,
  items,
  active,
  onPick,
  onHover,
  style,
}: {
  id: string;
  items: SlashItem[];
  active: number;
  onPick(item: SlashItem): void;
  onHover(index: number): void;
  style: CSSProperties;
}) {
  const list = useRef<HTMLDivElement>(null);
  const activeId = items[active]?.id;
  useEffect(() => {
    if (!activeId) return;
    const option = list.current?.querySelector(`#${CSS.escape(slashOptionId(id, activeId))}`);
    if (option && 'scrollIntoView' in option) option.scrollIntoView({ block: 'nearest' });
  }, [id, activeId]);
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label="入れるもの"
      className="slash-menu"
      style={style}
    >
      {GROUPS.map((group) => {
        const entries = items
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => item.group === group.key);
        if (!entries.length) return null;
        return (
          // 見出しは見た目の区切り。読み上げは項目の名前で足りる。
          <div key={group.key} role="presentation">
            <p aria-hidden="true" className="slash-menu-group">
              {group.label}
            </p>
            {entries.map(({ item, index }) => {
              const selected = index === active;
              return (
                <div
                  key={item.id}
                  id={slashOptionId(id, item.id)}
                  role="option"
                  tabIndex={-1}
                  aria-selected={selected}
                  aria-label={item.label}
                  className="slash-menu-item"
                  onMouseDown={(event) => {
                    // 押してもフォーカスを本文に残す。
                    event.preventDefault();
                    onPick(item);
                  }}
                  onMouseMove={() => {
                    if (!selected) onHover(index);
                  }}
                >
                  <span className="slash-menu-label">{item.label}</span>
                  <span className="slash-menu-hint" aria-hidden="true">
                    {item.hint}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
