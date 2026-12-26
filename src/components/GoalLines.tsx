import { useMemo, useState } from 'react';
import { parseList } from '../engine/goalTree';

export function useGoalLines(text: string) {
  const [choice, choose] = useState<{ text: string; multiple: boolean }>();
  const multiline = text.trim().includes('\n');
  const multiple = multiline && (choice?.text === text ? choice.multiple :
    /(^|\n)(?:[ \t]+|(?:[-*+]|\d+[.)]|\[[ xX]\])\s+)/.test(text) ||
    text.trim().split('\n').every(line => line.trim().length <= 60 && !/[。！？；.!?]$/.test(line.trim())));
  const preview = useMemo(() => {
    if (!multiple) return { error: text.trim().length > 500 ? '单项目标最多 500 字' : '', rows: [] };
    try {
      const depths = new Map<string, number>();
      const rows = parseList(text, 0).flat().map(task => {
        const depth = task.parentId ? (depths.get(task.parentId) ?? 0) + 1 : 0;
        depths.set(task.id, depth);
        return { name: task.name, done: task.done, depth };
      });
      return { rows, error: '' };
    } catch (e) {
      return { error: (e as Error).message, rows: [] };
    }
  }, [multiple, text]);
  return { multiline, multiple, ...preview, toggle: () => choose({ text, multiple: !multiple }) };
}

export function GoalLines({ lines, busy }: { lines: ReturnType<typeof useGoalLines>; busy: boolean }) {
  if (!lines.multiline && !lines.error) return null;
  return <div className="gt-lines">
    {lines.multiline && <div>
      <span>{lines.multiple ? (lines.error ? '按行拆分' : lines.rows.length + ' 项') : '一项目标'}</span>
      <button type="button" disabled={busy} onClick={lines.toggle}>{lines.multiple ? '保留为一条' : '按行拆分'}</button>
    </div>}
    {lines.error && <small role="alert">{lines.error}</small>}
    {lines.rows.length > 0 && <ol>{lines.rows.map((row, i) =>
      <li key={i} style={{ paddingInlineStart: row.depth + 'em' }}>{row.done ? '✓' : '·'} {row.name}</li>)}</ol>}
  </div>;
}
