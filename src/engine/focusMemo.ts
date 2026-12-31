export interface MemoRow { name: string; depth: number }

export function memoRows(text: string): MemoRow[] {
  const rows: MemoRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indent = line.match(/^\t*/)?.[0].length ?? 0;
    rows.push({ name: line.trim(), depth: Math.min(indent, (rows.at(-1)?.depth ?? -1) + 1, 31) });
  }
  return rows;
}

export function memoText(rows: MemoRow[], markdown = false) {
  return rows.map(row => '\t'.repeat(row.depth) + (markdown ? '- [ ] ' : '') + row.name).join('\n');
}

export function branchEnd(rows: MemoRow[], index: number) {
  let end = index + 1;
  while (end < rows.length && rows[end].depth > rows[index].depth) end++;
  return end;
}

export type Placement = 'before' | 'inside' | 'after';
export function moveMemo(rows: MemoRow[], from: number, to: number, place: Placement) {
  const end = branchEnd(rows, from);
  if (to >= from && to < end) return rows;
  const offset = rows[to].depth + Number(place === 'inside') - rows[from].depth;
  const branch = rows.slice(from, end).map(row => ({ ...row, depth: row.depth + offset }));
  if (branch.some(row => row.depth >= 32)) throw Error('最多支持 32 层');
  const rest = rows.filter((_, i) => i < from || i >= end);
  const target = rest.indexOf(rows[to]);
  rest.splice(place === 'before' ? target : branchEnd(rest, target), 0, ...branch);
  return rest;
}
