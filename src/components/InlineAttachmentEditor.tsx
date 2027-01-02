import { clipboardHtmlImageContent, clipboardImageNotReady, imagesToAttachBesidePastedText, shouldHandleComposerAttachmentPaste } from './composer/composerAttachmentFiles';
import { ComposerChipSelectionExtension, installSteadyIdleCaret } from './composer/composerSelection';
import { copyContext, pasteContext } from './composer/composerClipboard';
import { restoreComposerDraftEditorState, saveComposerDraftEditorState } from './composer/draftHistory';
import { draftHistoryByKey, markComposerDraftMounted, deleteEntry } from './composer/draftHistoryCache';
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Editor, Extension, Node } from '@tiptap/core';
import { EditorContent, ReactNodeViewRenderer } from '@tiptap/react';
import { ComposerContextActions, ComposerContextReferenceNodeView } from './composer/contextChipParts';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { EditorState, Plugin, TextSelection } from '@tiptap/pm/state';
import { history, undo, redo } from '@tiptap/pm/history';
import { keymap } from '@tiptap/pm/keymap';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Paperclip } from 'lucide-react';
import { caretLineDirection, ComposerTextDirectionExtension, moveToComposerBoundary } from './composer/composerTextDirection';
import { captureComposerAttachmentInsertion, leadingBoundary, type ComposerAttachmentInsertion } from './composer/attachmentInsertion';
import { groupUndoByChangeKind, COMPOSER_UNDO_GROUP_DELAY, type ComposerChangeKind } from './composer/undoGrouping';
import { AttachmentFilePreview } from './AttachmentFilePreview';
import type { Attachment } from '../goalAttachments';
import {
  ATTACHMENT_MAX_BYTES,
  extractTransferFiles,
  isImageFile,
} from './GoalAttachments';
import './inlineAttachmentEditor.css';

export interface ExistingAttachmentItem {
  offsets?: number[];
  id: string;
  name: string;
  kind: Attachment['kind'];
}

export interface StagedAttachmentItem {
  id: string;
  name: string;
  file?: File;
  nativeClipboard?: boolean;
  source: 'paste' | 'drop' | 'pick';
  isImage: boolean;

}

export interface InlineAttachmentEditorHandle {
  positions: () => Map<string, number[]>;
  focus: () => void;
  clear: () => void;
  addFiles: (files: File[], source?: 'paste' | 'drop' | 'pick') => void;
}

export interface InlineAttachmentEditorProps {
  value: string;
  onChange: (cleanText: string) => void;
  stagedAttachments: StagedAttachmentItem[];
  onStagedAttachmentsChange: (next: StagedAttachmentItem[]) => void;
  existingAttachments?: ExistingAttachmentItem[];
  goalId?: string;
  nodeId?: string;
  progressId?: string;
  draftKey?: string;
  scope?: object;
  onExistingAttachmentsChange?: (items: ExistingAttachmentItem[]) => void;
  onSubmit?: () => void;
  onError?: (message: string) => void;
  submitMode: 'enter' | 'mod-enter';
  maxLength?: number;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  variant?: 'composer' | 'note';
  dataTool?: string;
  autoFocus?: boolean;
}

/**
 * Normalize whitespace after stripping inline attachment chips:
 * preserves intentional newlines and leading list indentation (for GoalLines),
 * collapses duplicate interior spaces left behind by removed chips, and trims blank edges.
 */
export function normalizeExtractedPlainText(raw: string): string {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => {
      const match = /^([ \t]*)(.*)$/.exec(line);
      if (!match) return '';
      const [, indent, rest] = match;
      const cleanedRest = rest.replace(/[ \t]{2,}/g, ' ').trimEnd();
      return cleanedRest ? indent + cleanedRest : '';
    });
  while (normalized.length > 0 && normalized[0] === '') normalized.shift();
  while (normalized.length > 0 && normalized[normalized.length - 1] === '') normalized.pop();
  return normalized.join('\n');
}

/**
 * Resolve a fallback goal title when the editor text is empty but attachments exist.
 */
export function resolveGoalTitleFromDraft(
  cleanText: string,
  staged: ReadonlyArray<{ name: string }>,
): string {
  const normalized = normalizeExtractedPlainText(cleanText);
  if (normalized.trim()) return normalized;
  return staged[0]?.name?.trim() ?? '';
}

/**
 * Determine whether a keydown event should trigger editor submission,
 * strictly blocking IME composition and repeated key presses.
 */
export function shouldSubmitOnKeyDown(
  event: {
    key: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    repeat?: boolean;
  },
  mode: 'enter' | 'mod-enter',
  composing: boolean,
): boolean {
  if (event.key !== 'Enter') return false;
  if (composing || event.isComposing || event.keyCode === 229) return false;
  if (event.repeat) return false;
  if (mode === 'enter') {
    return !event.shiftKey && !event.altKey;
  }
  return Boolean((event.ctrlKey || event.metaKey) && !event.altKey);
}


export type InlineItem = ExistingAttachmentItem | StagedAttachmentItem;
const reference = 'composer-context-reference';

export function readDraft(doc: PMNode, positions?: Map<string, number[]>) {
  let base = 0;
  const items: InlineItem[] = [];
  const lines: string[] = [];
  doc.forEach(block => {
    let line = '';
    let afterReference = false;
    block.forEach(node => {
      if (node.type.name === reference) {
        const item = node.attrs.item;
        items.push(item);
        if (positions) {
          const offsets = positions.get(item.id) ?? [];
          offsets.push(base + line.length);
          positions.set(item.id, offsets);
        }
        afterReference = true;
      } else {
        // Omit the chip's separator from the goal, keeping it in the editable document.
        const text = node.textContent;
        const rest = afterReference && text.startsWith(' ') ? text.slice(1) : text;
        line += rest;
        if (rest) afterReference = false;
      }
    });
    lines.push(afterReference ? line.trimEnd() : line);
    base += lines[lines.length - 1].length + 1;
  });
  return { text: lines.join('\n'), items: Array.from(new Map(items.map(item => [item.id, item])).values()) };
}

const scopes = new WeakMap<object, string>();
export function composerKey(scope: object, name: string) {
  let prefix = scopes.get(scope);
  if (!prefix) {
    prefix = crypto.randomUUID();
    scopes.set(scope, prefix);
  }
  return prefix + '/' + name;
}

export function cachedFiles(key: string, text: string) {
  const state = draftHistoryByKey.get(key)?.editorState;
  if (!state) return [];
  const draft = readDraft(state.doc);
  return draft.text === text ? draft.items.filter((i): i is StagedAttachmentItem => 'source' in i) : [];
}

export function inlineParts<T extends { id: string; offsets?: number[] }>(text: string, items: T[]) {
  const refs = items.flatMap(item => (item.offsets?.length ? item.offsets : [text.length])
    .map(offset => ({ item, offset: Math.min(text.length, Math.max(0, offset)) })))
    .sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  const parts: (string | T)[] = [];
  for (const { item, offset } of refs) {
    parts.push(text.slice(cursor, offset), item);
    cursor = offset;
  }
  parts.push(text.slice(cursor));
  return parts;
}

export function content(text: string, items: InlineItem[]) {
  const blocks: { type: string; content: object[] }[] = [{ type: 'paragraph', content: [] }];
  for (const part of inlineParts(text.replace(/\r\n?/g, '\n'), items)) {
    if (typeof part === 'string') {
      part.split('\n').forEach((line, i) => {
        if (i) blocks.push({ type: 'paragraph', content: [] });
        if (line) blocks[blocks.length - 1].content.push({ type: 'text', text: line });
      });
    } else {
      const nodes = blocks[blocks.length - 1].content;
      if (!('offsets' in part) && leadingBoundary(text)) nodes.push({ type: 'text', text: ' ' });
      nodes.push({ type: reference, attrs: { item: part } }, { type: 'text', text: ' ' });
    }
  }
  return { type: 'doc', content: blocks };
}

export const AttachmentReference = Node.create({
  name: reference,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addNodeView() {
    return ReactNodeViewRenderer(ComposerContextReferenceNodeView);
  },
  addAttributes: () => ({ item: { rendered: false } }),
  // Never transfer local handles or reconstruct attachments from clipboard HTML.
  renderHTML: ({ node }) => ['span', {}, node.attrs.item.name],
});

const ids = (items: InlineItem[]) => items.map(i => i.id).join('|');

export const InlineAttachmentEditor = forwardRef<InlineAttachmentEditorHandle, InlineAttachmentEditorProps>(
  function InlineAttachmentEditor(props, ref) {
    const { value, disabled = false, variant = 'composer', stagedAttachments, existingAttachments = [] } = props;
    const latest = useRef(props);
    latest.current = props;
    const [mountedEditor, setMountedEditor] = useState<Editor | null>(null);
    const picker = useRef<HTMLInputElement>(null);
    const editor = useRef<Editor | null>(null);
    const focusAfterSave = useRef(false);
    const epoch = useRef(0);
    const pending = useRef<ComposerAttachmentInsertion | null>(null);
    const [preview, setPreview] = useState<InlineItem>();
    const [dragging, setDragging] = useState(false);

    const pasteAsText = useRef(false);

    function capture() {
      return captureComposerAttachmentInsertion(editor.current!, () => String(epoch.current));
    }

    function addFiles(files: File[], source: StagedAttachmentItem['source'] = 'pick', at = capture()) {
      const items: StagedAttachmentItem[] = [];
      for (const file of files) {
        if (file.size > ATTACHMENT_MAX_BYTES) {
          latest.current.onError?.('单个文件不能超过 16 MiB：' + file.name);
          continue;
        }
        items.push({ id: crypto.randomUUID(), name: file.name || '未命名文件', isImage: isImageFile(file), file, source });
      }
      if (!latest.current.disabled && items.length) {
        if (!at.insert(items) && editor.current && !editor.current.isDestroyed) {
          latest.current.onError?.('插入位置已改变，请重新添加附件。');
        }
      }
      else at.dispose();
    }

    async function pasteClipboard() {
      const at = capture();
      const current = epoch.current;
      try {
        const files: File[] = [];
        for (const entry of await navigator.clipboard.read()) {
          const type = entry.types.find(t => t.startsWith('image/'));
          if (!type) continue;
          const blob = await entry.getType(type);
          files.push(new File([blob], '剪贴板截图.' + type.slice(6).replace(/[^a-z0-9]/gi, ''), { type }));
        }
        if (current !== epoch.current || latest.current.disabled) return;
        if (files.length) return addFiles(files, 'paste', at);
      } catch { /* Report unavailable clipboard data below. */ }
      finally { at.dispose(); }
      if (current !== epoch.current || latest.current.disabled) return;
      latest.current.onError?.('没有读到图片，请重新粘贴或选择文件。');
    }

    function reset(text: string, items: InlineItem[]) {
      const e = editor.current!;
      epoch.current++;
      pending.current?.dispose();
      pending.current = null;
      if (latest.current.draftKey) deleteEntry(latest.current.draftKey);
      setPreview(undefined);
      e.view.updateState(EditorState.create({
        doc: e.schema.nodeFromJSON(content(text, items)), plugins: e.state.plugins,
      }));
    }

    useImperativeHandle(ref, () => ({
      positions: () => {
        const result = new Map<string, number[]>();
        const { text } = readDraft(editor.current!.state.doc, result);
        // Goal notes collapse runs of spaces and trim each line on save.
        // Map every boundary once so later chips stay beside the same words.
        const saved = normalizeExtractedPlainText(text).trim();
        const boundaries = new Uint32Array(text.length + 1);
        let cursor = 0;
        for (let i = 0; i < text.length; i++) {
          if (text[i] === saved[cursor] || (text[i] === '\t' && saved[cursor] === ' ')) cursor++;
          boundaries[i + 1] = cursor;
        }
        for (const offsets of result.values()) {
          offsets.forEach((offset, i) => { offsets[i] = boundaries[offset]; });
        }
        return result;
      },
      focus: () => {
        if (editor.current?.isEditable) editor.current.view.focus();
        else focusAfterSave.current = true;
      },
      clear: () => {
        reset('', []);
        props.onChange('');
        props.onStagedAttachmentsChange([]);
      },
      addFiles,
    }));

    useLayoutEffect(() => {
      const { draftKey, scope } = latest.current;
      const unmark = draftKey ? markComposerDraftMounted(draftKey) : undefined;
      let previous: ComposerChangeKind | null = null;
      const e = new Editor({
        element: document.createElement('div'),
        injectCSS: false,
        editable: !latest.current.disabled,
        content: content(latest.current.value, [...(latest.current.existingAttachments ?? []), ...latest.current.stagedAttachments]),
        extensions: [
          Document, Paragraph, Text, ComposerTextDirectionExtension,
          AttachmentReference, ComposerChipSelectionExtension,
          Extension.create({
            name: 'composerHistory',
            addProseMirrorPlugins: () => [
              new Plugin({
                filterTransaction(tr) {
                  const { maxLength, onError } = latest.current;
                  if (tr.docChanged && maxLength !== undefined && readDraft(tr.doc).text.length > maxLength) {
                    onError?.('内容超过 ' + maxLength + ' 字，请分批输入。');
                    return false;
                  }
                  previous = groupUndoByChangeKind(tr, previous);
                  return true;
                },
              }),
              history({ depth: 50, newGroupDelay: COMPOSER_UNDO_GROUP_DELAY }),
              keymap({ 'Mod-z': undo, 'Mod-y': redo, 'Shift-Mod-z': redo }),
            ],
          }),
        ],
        editorProps: {
          attributes: {
            class: 'iae-content', role: 'textbox', 'aria-multiline': 'true',
            'aria-label': latest.current.ariaLabel ?? '', 'data-tool': latest.current.dataTool ?? 'draft',
          },
          handleDOMEvents: {
            keydown: (_, event) => {
              pasteAsText.current = event.shiftKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v';
              return false;
            },
            keyup: () => { pasteAsText.current = false; return false; },
            copy: (view, event) => !!scope && copyContext(view, event, scope, latest.current.nodeId ?? latest.current.goalId),
            cut: (view, event) => !!scope && copyContext(view, event, scope, latest.current.nodeId ?? latest.current.goalId),
            // Chromium shares the native undo stack across editable controls.
            beforeinput(view, event) {
              if ((event.inputType === 'historyUndo' || event.inputType === 'historyRedo') && !view.hasFocus()) {
                event.preventDefault();
                return true;
              }
              return false;
            },
          },
          handleKeyDown(view, event) {
            if (view.composing || event.isComposing || event.keyCode === 229) return false;
            if (moveToComposerBoundary(view, event)) return true;
            const { selection } = view.state;
            // ComposerPromptEditorTiptap: step across an atomic reference without
            // selecting it. Leave range extension and word navigation to the browser.
            if (selection.empty && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
              (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
              const { $from } = selection;
              const backArrow = caretLineDirection(view.state) === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
              const direction = event.key === backArrow ? -1 : 1;
              const adjacent = direction === -1 ? $from.nodeBefore : $from.nodeAfter;
              if (adjacent?.type.name === reference) {
                event.preventDefault();
                event.stopPropagation();
                view.dispatch(view.state.tr.setSelection(
                  TextSelection.create(view.state.doc, $from.pos + direction * adjacent.nodeSize),
                ).scrollIntoView());
                return true;
              }
            }
            if (event.key !== 'Enter') return false;
            const p = latest.current;
            if (shouldSubmitOnKeyDown(event, p.submitMode, false)) p.onSubmit?.();
            else if (!event.repeat) {
              const tr = view.state.tr.deleteSelection();
              view.dispatch(tr.split(tr.selection.from).scrollIntoView());
            }
            return true;
          },
          handlePaste(view, event) {
            const data = event.clipboardData;
            if (!data) return false;
            const bypassAutoAttachment = pasteAsText.current;
            pasteAsText.current = false;
            if (!bypassAutoAttachment && scope && pasteContext(view, data, scope, latest.current.onExistingAttachmentsChange ? (latest.current.nodeId ?? latest.current.goalId) : undefined)) return true;
            const files = extractTransferFiles(data);
            const plainText = data.getData('text/plain');
            const html = data.getData('text/html');
            if (!files.length) {
              if (plainText || html) return false;
              void pasteClipboard();
              return true;
            }
            if (clipboardImageNotReady({ types: data.types, files, folders: [], unreadyImages: 0 })) {
              latest.current.onError?.('剪贴板图片尚未就绪，请稍后重新粘贴。');
              return true;
            }
            const kind = clipboardHtmlImageContent(html);
            const input = { files, plainText, bypassAutoAttachment };
            if (shouldHandleComposerAttachmentPaste({ ...input, htmlIsOnlyImage: kind === 'only-image' })) {
              addFiles(files, 'paste');
              return true;
            }
            const images = imagesToAttachBesidePastedText({ ...input, htmlHasImageAndText: kind === 'image-and-text' });
            if (images.length) addFiles(images, 'paste');
            return false;
          },
          handleDrop(view, event) {
            const files = extractTransferFiles(event.dataTransfer);
            if (!files.length) return false;
            setDragging(false);
            const point = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (point) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(point.pos))));
            addFiles(files, 'drop');
            view.focus();
            return true;
          },
        },
        onUpdate({ editor: instance }) {
          const p = latest.current;
          const { text, items } = readDraft(instance.state.doc);
          const staged = items.filter((i): i is StagedAttachmentItem => 'source' in i);
          const saved = items.filter((i): i is ExistingAttachmentItem => 'kind' in i);
          if (ids(staged) !== ids(p.stagedAttachments)) p.onStagedAttachmentsChange(staged);
          if (ids(saved) !== ids(p.existingAttachments ?? [])) p.onExistingAttachmentsChange?.(saved);
          if (text !== p.value) p.onChange(text);
        },
      });
      if (draftKey) {
        const restored = restoreComposerDraftEditorState({
          draftKey, mode: 'plain', expectedValue: latest.current.value,
          serialize: state => readDraft(state.doc).text,
          targetSchema: e.schema, targetPlugins: e.state.plugins,
        });
        if (restored) e.view.updateState(restored);
      }
      const stopIdleCaret = installSteadyIdleCaret(e);
      editor.current = e;
      setMountedEditor(e);
      const setDraft = (event: Event) => {
        const text = (event as CustomEvent).detail;
        if (typeof text === 'string') e.commands.setContent(content(text, readDraft(e.state.doc).items));
      };
      if (import.meta.env.DEV) e.view.dom.addEventListener('vigil-set-draft', setDraft);

      return () => {
        epoch.current++;
        pending.current?.dispose();
        e.view.dom.removeEventListener('vigil-set-draft', setDraft);
        stopIdleCaret?.();
        unmark?.();
        if (draftKey) {
          // Retain ProseMirror history, not closures from the unmounted React view.
          const clean = e.state.reconfigure({ plugins: e.state.plugins.filter(plugin => plugin.spec.config?.newGroupDelay) });
          saveComposerDraftEditorState(draftKey, clean, 'plain');
        }
        e.destroy();
        editor.current = null;
      };
    }, []);

    useLayoutEffect(() => {
      if (!mountedEditor || !latest.current.autoFocus) return;
      // EditorContent reparents the ProseMirror DOM while the parent popover is opening.
      const frame = requestAnimationFrame(() => {
        if (!mountedEditor.isDestroyed && mountedEditor.isEditable && mountedEditor.view.dom.isConnected) {
          mountedEditor.view.focus();
        }
      });
      return () => cancelAnimationFrame(frame);
    }, [mountedEditor]);

    useLayoutEffect(() => {
      const e = editor.current!;
      if (disabled === e.isEditable) {
        epoch.current++;
        e.setEditable(!disabled, false);
      }
      const draft = readDraft(e.state.doc);
      const items = [...existingAttachments, ...stagedAttachments];
      if (draft.text !== value || ids(draft.items.filter(i => 'source' in i)) !== ids(stagedAttachments) ||
        ids(draft.items.filter(i => 'kind' in i)) !== ids(existingAttachments)) reset(value, items);
      if (!disabled && focusAfterSave.current) {
        focusAfterSave.current = false;
        e.view.focus();
      }
    }, [disabled, value, stagedAttachments, existingAttachments]);

    return (
      <div className={['iae-shell', variant === 'note' && 'is-note', disabled && 'is-disabled',
        dragging && 'is-dragging', props.className].filter(Boolean).join(' ')}
        onDragOver={event => {
          if (!disabled && event.dataTransfer.types.includes('Files')) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as HTMLElement)) setDragging(false); }}
        onDrop={event => {
          setDragging(false);
          if (event.defaultPrevented || disabled) return;
          const files = extractTransferFiles(event.dataTransfer);
          if (files.length) {
            event.preventDefault();
            addFiles(files, 'drop');
          }
        }}
      >
        {dragging && <div className="iae-drop-mask" role="status">松开添加附件</div>}
        <div className="iae-body">
          <div className="iae-input-wrap">
            <ComposerContextActions.Provider value={{ preview: setPreview, disabled }}>
              <EditorContent editor={mountedEditor} />
            </ComposerContextActions.Provider>
            {!value && !stagedAttachments.length && !existingAttachments.length && props.placeholder &&
              <div className="iae-placeholder" aria-hidden="true">{props.placeholder}</div>}
          </div>
          <button type="button" className="iae-attach-btn" disabled={disabled} aria-label="添加附件"
            title="添加附件，也可拖入或粘贴" data-tool="command"
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              pending.current?.dispose();
              pending.current = capture();
              picker.current?.click();
            }}>
            <Paperclip size={15} />
          </button>
          <input ref={picker} type="file" multiple tabIndex={-1} aria-hidden="true" className="iae-file-input"
            data-tool="protected"
            onChange={event => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              addFiles(files, 'pick', pending.current ?? capture());
              pending.current = null;
              editor.current?.view.focus();
            }} />
        </div>
        {preview && <AttachmentFilePreview key={preview.id} item={preview} goalId={props.goalId} nodeId={props.nodeId} progressId={props.progressId}
          siblings={mountedEditor ? readDraft(mountedEditor.state.doc).items : []}
          select={setPreview} close={() => setPreview(undefined)} />}
      </div>
    );
  },
);
