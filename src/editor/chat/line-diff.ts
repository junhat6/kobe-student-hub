/** A line diff for showing what the AI changed in the article (LCS; articles are short). */
export type DiffLine = { kind: 'same' | 'add' | 'remove'; text: string };

const MAX_CELLS = 4_000_000;

export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  // Trim the common head and tail so the table stays small for the usual local change.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const out: DiffLine[] = a.slice(0, head).map((text) => ({ kind: 'same', text }));
  if ((x.length + 1) * (y.length + 1) > MAX_CELLS) {
    out.push(...x.map((text) => ({ kind: 'remove' as const, text })));
    out.push(...y.map((text) => ({ kind: 'add' as const, text })));
  } else {
    const w = y.length + 1;
    const table = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        table[i * w + j] =
          x[i] === y[j]
            ? table[(i + 1) * w + j + 1] + 1
            : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        out.push({ kind: 'same', text: x[i] });
        i++;
        j++;
      } else if (table[(i + 1) * w + j] >= table[i * w + j + 1])
        out.push({ kind: 'remove', text: x[i++] });
      else out.push({ kind: 'add', text: y[j++] });
    }
    while (i < x.length) out.push({ kind: 'remove', text: x[i++] });
    while (j < y.length) out.push({ kind: 'add', text: y[j++] });
  }
  out.push(...a.slice(a.length - tail).map((text) => ({ kind: 'same' as const, text })));
  return out;
}

/** Only the changed lines and one line of context around them; gaps become null. */
export function diffHunks(lines: DiffLine[], context = 1): (DiffLine | null)[] {
  const keep = new Set<number>();
  lines.forEach((line, at) => {
    if (line.kind === 'same') return;
    for (let k = at - context; k <= at + context; k++) if (k >= 0 && k < lines.length) keep.add(k);
  });
  const out: (DiffLine | null)[] = [];
  let last = -1;
  [...keep]
    .sort((p, q) => p - q)
    .forEach((at) => {
      if (last >= 0 && at > last + 1) out.push(null);
      out.push(lines[at]);
      last = at;
    });
  return out;
}

/** How much of the body is lines the AI wrote (by characters, blank lines ignored). */
export function aiShare(body: string, aiLines: ReadonlySet<string>) {
  let all = 0;
  let ai = 0;
  for (const line of body.split('\n')) {
    const text = line.trim();
    if (!text || /^#{1,6}\s/.test(text)) continue;
    all += text.length;
    if (aiLines.has(text)) ai += text.length;
  }
  return all ? ai / all : 0;
}
