import { useLook } from './Appearance';
import { Fragment, useEffect, useMemo, useRef, type RefObject } from 'react';
import { Search, X, type LucideIcon } from 'lucide-react';
import { parseSearchWords, splitHighlightSegments } from '../engine/goalSearch';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog } from './dialogLifecycle';
import '../styles/finder.css';

export type PaletteGroupId = 'pages' | 'actions' | 'goals' | 'demos' | 'records' | 'requests' | 'assistants';

export interface PaletteItem {
  id: string;
  group: PaletteGroupId;
  name: string;
  detail?: string;
  badge?: string;
  icon: LucideIcon;
  shortcut?: string;
  aliases?: string;
  switchesView?: boolean;
  run: () => void;
}

const GROUP_LABELS: Record<PaletteGroupId, string> = {
  pages: '页面',
  actions: '快捷操作',
  goals: '目标',
  demos: '功能演示',
  records: '审批记录',
  requests: '申请时间',
  assistants: '助手',
};

const GROUP_ORDER: PaletteGroupId[] = ['pages', 'actions', 'goals', 'demos', 'records', 'requests', 'assistants'];

function renderHighlighted(text: string, words: string[]) {
  if (!words.length) return text;
  const segments = splitHighlightSegments(text, words);
  return segments.map((seg, i) =>
    seg.hit ? <mark key={i} className="finder-mark">{seg.text}</mark> : <Fragment key={i}>{seg.text}</Fragment>,
  );
}

interface CommandPaletteProps {
  dialogRef: RefObject<HTMLDialogElement | null>;
  openerRef: RefObject<HTMLElement | null>;
  query: string;
  onQueryChange: (next: string) => void;
  index: number;
  onIndexChange: (next: number) => void;
  items: PaletteItem[];
  local: boolean;
  onCloseState: () => void;
}

export function CommandPalette({
  dialogRef,
  openerRef,
  query,
  onQueryChange,
  index,
  onIndexChange,
  items,
  local,
  onCloseState,
}: CommandPaletteProps) {
  const regionLook = useLook('search');
  const inputRef = useRef<HTMLInputElement>(null);
  const skipRestoreFocusRef = useRef(false);
  const finderBackdrop = useDialogBackdrop(() => {
    closeDialog(dialogRef.current);
  });

  const words = useMemo(() => parseSearchWords(query), [query]);

  const flatGrouped = useMemo(() => {
    const groups: Array<{ group: PaletteGroupId; label: string; entries: Array<{ item: PaletteItem; flatIndex: number }> }> = [];
    const ordered: PaletteItem[] = [];
    for (const group of GROUP_ORDER) {
      const bucket = items.filter((item) => item.group === group);
      if (!bucket.length) continue;
      const entries = bucket.map((item) => {
        const flatIndex = ordered.length;
        ordered.push(item);
        return { item, flatIndex };
      });
      groups.push({ group, label: GROUP_LABELS[group], entries });
    }
    return { groups, ordered };
  }, [items]);

  const total = flatGrouped.ordered.length;
  const current = Math.min(index, Math.max(0, total - 1));

  useEffect(() => {
    dialogRef.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [current, query, dialogRef]);

  function runItem(i: number) {
    const chosen = flatGrouped.ordered[i];
    if (!chosen) return;
    skipRestoreFocusRef.current = Boolean(chosen.switchesView);
    closeDialog(dialogRef.current);
    chosen.run();
  }

  return (
    <dialog
      {...regionLook}
      className="finder"
      data-tour="command-palette"
      ref={dialogRef}
      onClose={(event) => {
        // A queued close can arrive after Ctrl+K has reopened the same dialog.
        if (event.currentTarget.open) return;
        onCloseState();
        const shouldRestore = !skipRestoreFocusRef.current;
        skipRestoreFocusRef.current = false;
        if (shouldRestore) {
          const opener = openerRef.current;
          if (opener && opener.isConnected) {
            window.requestAnimationFrame(() => {
              if (dialogRef.current && !dialogRef.current.open && opener.isConnected) {
                opener.focus({ preventScroll: true });
              }
            });
          }
        }
      }}
      aria-label="快速查找"
      {...finderBackdrop}
    >
      <div className="finder-head">
        <Search size={16} className="finder-search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          aria-label="快速查找"
          role="combobox"
          aria-expanded="true"
          aria-controls="finder-results"
          aria-activedescendant={total ? `result-${current}` : undefined}
          placeholder={local ? '搜索页面、目标、应用、网站、助手或操作…' : '搜索页面、目标或操作…'}
          value={query}
          onChange={(e) => {
            onQueryChange(e.target.value);
            onIndexChange(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              runItem(current);
              return;
            }
            if (!total) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              onIndexChange((current + 1) % total);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              onIndexChange((current - 1 + total) % total);
            } else if (e.key === 'Home' && !e.currentTarget.value) {
              e.preventDefault();
              onIndexChange(0);
            } else if (e.key === 'End' && !e.currentTarget.value) {
              e.preventDefault();
              onIndexChange(total - 1);
            } else if (e.key === 'PageDown') {
              e.preventDefault();
              onIndexChange(Math.min(total - 1, current + 5));
            } else if (e.key === 'PageUp') {
              e.preventDefault();
              onIndexChange(Math.max(0, current - 5));
            }
          }} data-tool="search"
        />
        {query && (
          <button
            type="button"
            className="finder-clear-btn"
            aria-label="清空搜索"
            onClick={() => {
              onQueryChange('');
              onIndexChange(0);
              inputRef.current?.focus();
            }} data-tool="command"
          >
            <X size={14} />
          </button>
        )}
      </div>

      <div id="finder-results" className="finder-results" role="listbox" aria-label="匹配结果">
        {flatGrouped.groups.map(({ group, label, entries }) => (
          <Fragment key={group}>
            <div className="finder-group-label" role="presentation">
              {label}
            </div>
            {entries.map(({ item, flatIndex }) => {
              const Icon = item.icon;
              const active = flatIndex === current;
              return (
                <button
                  key={item.id}
                  id={`result-${flatIndex}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  className="finder-item"
                  aria-selected={active}
                  aria-current={active}
                  onPointerMove={() => {
                    if (current !== flatIndex) onIndexChange(flatIndex);
                  }}
                  onClick={() => runItem(flatIndex)} data-tool="command"
                >
                  <Icon size={16} />
                  <span className="finder-item-body">
                    <span className="finder-item-label">{renderHighlighted(item.name, words)}</span>
                    {item.detail && (
                      <span className="finder-item-detail">{renderHighlighted(item.detail, words)}</span>
                    )}
                  </span>
                  {item.badge && <span className="finder-badge">{item.badge}</span>}
                  {item.shortcut && <kbd className="finder-kbd">{item.shortcut}</kbd>}
                </button>
              );
            })}
          </Fragment>
        ))}
        {!total && <p className="finder-empty">没有匹配的目标、操作或记录</p>}
      </div>

      <footer className="finder-footer">
        <span>↑ ↓ 选择</span>
        {!query && <span>Home / End 首尾</span>}
        <span>Enter 打开</span>
        <span>Esc 关闭</span>
      </footer>
    </dialog>
  );
}
