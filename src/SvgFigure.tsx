import React, { useId, useMemo } from 'react';
import {
  parseSvgFigure,
  SVG_FIGURE_MAX_BYTES,
  SVG_FIGURES_PER_ARTICLE,
  type SvgChild,
} from './shared/svg-figure';
import './svg-figure.css';

const kb = (bytes: number) => Math.ceil(bytes / 1024);

/** 確かめ済みの木を React の要素に組み直す。要素名・prop 名は許可リストのものだけ。 */
function build(children: SvgChild[]): React.ReactNode[] {
  return children.map((child, i) =>
    typeof child === 'string'
      ? child
      : React.createElement(child.tag, { key: i, ...child.props }, ...build(child.children)),
  );
}

/**
 * 本文に貼った SVG を、明るい地の枠に載せて出す。枠の地と文字色を固定するので、
 * 色が直書きの図も、背景を持たない図（文字が黒・currentColor）も、周りの色に関係なく読める。
 * 幅は記事の幅に合わせて縮み（直書きの width より広げない）、縦横比は viewBox で保つ。
 */
export default function SvgFigure({ source, index }: { source: string; index: number }) {
  const prefix = 'svg' + useId().replace(/[^\w-]/g, '');
  const figure = useMemo(() => parseSvgFigure(source, prefix), [source, prefix]);
  if (index >= SVG_FIGURES_PER_ARTICLE)
    return (
      <p className="svg-figure-note" role="note">
        図を表示できません：図は 1 つの記事に {SVG_FIGURES_PER_ARTICLE} 個までです
      </p>
    );
  if (!figure.ok)
    return (
      <p className="svg-figure-note" role="note">
        {figure.reason === 'too_large'
          ? `図を表示できません：1 つの図は ${kb(SVG_FIGURE_MAX_BYTES)}KB までです（この図は ${kb(figure.bytes)}KB）`
          : figure.reason === 'too_complex'
            ? '図を表示できません：use などの参照で、描く要素が多くなりすぎます'
            : '図を表示できません：SVG として読めませんでした'}
      </p>
    );
  return (
    <figure className="svg-figure">
      <svg
        {...figure.props}
        xmlns="http://www.w3.org/2000/svg"
        viewBox={figure.viewBox ?? undefined}
        preserveAspectRatio={figure.preserveAspectRatio ?? undefined}
        role="img"
        aria-label={figure.label ?? '図'}
        style={figure.width ? { maxWidth: figure.width + 'px' } : undefined}
      >
        {build(figure.children)}
      </svg>
    </figure>
  );
}
