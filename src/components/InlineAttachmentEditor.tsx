import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $insertNodes,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  DecoratorNode,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  PASTE_COMMAND,
  type EditorConfig,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from 'lexical';
import { LexicalComposer, type InitialConfigType } from '@lexical/react/LexicalComposer';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { FileText, Folder, Image as ImageIcon, Link2, Paperclip, X } from 'lucide-react';
import type { Attachment } from '../goalAttachments';
import {
  ATTACHMENT_MAX_BYTES,
  AttachmentPreviewContext,
  extractTransferFiles,
  isImageFile,
  useLibrary,
} from './GoalAttachments';
import './inlineAttachmentEditor.css';

export interface ExistingAttachmentItem {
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
  previewUrl?: string;
}

export interface InlineAttachmentEditorHandle {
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
  onRemoveExistingAttachment?: (id: string) => void;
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

export type SerializedAttachmentChipNode = Spread<
  {
    attachmentId: string;
    name: string;
    isImage: boolean;
    previewUrl?: string;
  },
  SerializedLexicalNode
>;

function AttachmentChipView({
  editor,
  nodeKey,
  attachmentId,
  name,
  isImage,
  previewUrl,
}: {
  editor: LexicalEditor;
  nodeKey: NodeKey;
  attachmentId: string;
  name: string;
  isImage: boolean;
  previewUrl?: string;
}) {
  return (
    <span
      className="iae-inline-chip"
      data-attachment-id={attachmentId}
      contentEditable={false}
      data-tool="readonly"
      title={name}
    >
      {isImage && previewUrl ? (
        <img className="iae-inline-chip-thumb" src={previewUrl} alt="" />
      ) : (
        <span className="iae-inline-chip-icon" aria-hidden="true">
          {isImage ? <ImageIcon size={11} /> : <FileText size={11} />}
        </span>
      )}
      <span className="iae-inline-chip-name">{name}</span>
      <button
        type="button"
        className="iae-inline-chip-remove"
        aria-label={`移除附件 ${name}`}
        tabIndex={-1}
        data-tool="command"
        onMouseDown={e => e.preventDefault()}
        onClick={e => {
          e.preventDefault();
          e.stopPropagation();
          editor.update(() => {
            const node = $getNodeByKey(nodeKey);
            if (node) node.remove();
          });
        }}
      >
        <X size={10} />
      </button>
    </span>
  );
}

export class AttachmentChipNode extends DecoratorNode<ReactNode> {
  __attachmentId: string;
  __name: string;
  __isImage: boolean;
  __previewUrl?: string;

  static getType(): string {
    return 'attachment-chip';
  }

  static clone(node: AttachmentChipNode): AttachmentChipNode {
    return new AttachmentChipNode(
      node.__attachmentId,
      node.__name,
      node.__isImage,
      node.__previewUrl,
      node.__key,
    );
  }

  static importJSON(serializedNode: SerializedAttachmentChipNode): AttachmentChipNode {
    return $createAttachmentChipNode({
      attachmentId: serializedNode.attachmentId,
      name: serializedNode.name,
      isImage: serializedNode.isImage,
      previewUrl: serializedNode.previewUrl,
    });
  }

  constructor(
    attachmentId: string,
    name: string,
    isImage: boolean,
    previewUrl?: string,
    key?: NodeKey,
  ) {
    super(key);
    this.__attachmentId = attachmentId;
    this.__name = name;
    this.__isImage = isImage;
    this.__previewUrl = previewUrl;
  }

  exportJSON(): SerializedAttachmentChipNode {
    return {
      type: 'attachment-chip',
      version: 1,
      attachmentId: this.__attachmentId,
      name: this.__name,
      isImage: this.__isImage,
      previewUrl: this.__previewUrl,
    };
  }

  getAttachmentId(): string {
    return this.__attachmentId;
  }

  getName(): string {
    return this.__name;
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const span = document.createElement('span');
    span.className = 'iae-chip-host';
    span.contentEditable = 'false';
    span.dataset.attachmentId = this.__attachmentId;
    return span;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): true {
    return true;
  }

  isKeyboardSelectable(): true {
    return true;
  }

  getTextContent(): string {
    return '';
  }

  decorate(editor: LexicalEditor): ReactNode {
    return (
      <AttachmentChipView
        editor={editor}
        nodeKey={this.__key}
        attachmentId={this.__attachmentId}
        name={this.__name}
        isImage={this.__isImage}
        previewUrl={this.__previewUrl}
      />
    );
  }
}

export function $createAttachmentChipNode(params: {
  attachmentId: string;
  name: string;
  isImage: boolean;
  previewUrl?: string;
}): AttachmentChipNode {
  return new AttachmentChipNode(params.attachmentId, params.name, params.isImage, params.previewUrl);
}

export function $isAttachmentChipNode(node: LexicalNode | null | undefined): node is AttachmentChipNode {
  return node instanceof AttachmentChipNode;
}

/**
 * Extract plain text from the active Lexical editor state, stripping all AttachmentChipNodes
 * while preserving line breaks and indentation.
 */
export function $extractEditorPlainText(): string {
  const root = $getRoot();
  const lines: string[] = [];
  for (const block of root.getChildren()) {
    if ($isElementNode(block)) {
      let buf = '';
      for (const child of block.getChildren()) {
        if ($isAttachmentChipNode(child)) continue;
        if ($isLineBreakNode(child)) buf += '\n';
        else buf += child.getTextContent();
      }
      lines.push(buf);
    } else if (!$isAttachmentChipNode(block)) {
      lines.push(block.getTextContent());
    }
  }
  return lines.join('\n');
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
    return !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  }
  return Boolean((event.ctrlKey || event.metaKey) && !event.altKey);
}

function $collectChipIds(): Set<string> {
  const ids = new Set<string>();
  const walk = (node: LexicalNode) => {
    if ($isAttachmentChipNode(node)) {
      ids.add(node.getAttachmentId());
      return;
    }
    if ($isElementNode(node)) {
      for (const child of node.getChildren()) walk(child);
    }
  };
  walk($getRoot());
  return ids;
}

function $removeChipsById(targetIds: Set<string>): boolean {
  let removed = false;
  const walk = (node: LexicalNode) => {
    if ($isAttachmentChipNode(node)) {
      if (targetIds.has(node.getAttachmentId())) {
        node.remove();
        removed = true;
      }
      return;
    }
    if ($isElementNode(node)) {
      for (const child of [...node.getChildren()]) walk(child);
    }
  };
  walk($getRoot());
  return removed;
}

function $setRootPlainText(text: string): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  if (text) {
    const parts = text.replace(/\r\n?/g, '\n').split('\n');
    parts.forEach((part, index) => {
      if (index > 0) paragraph.append($createLineBreakNode());
      if (part) paragraph.append($createTextNode(part));
    });
  }
  root.append(paragraph);
}

function ExistingKindIcon({ kind }: { kind: Attachment['kind'] }) {
  if (kind === 'folder') return <Folder size={12} />;
  if (kind === 'screenshot') return <ImageIcon size={12} />;
  if (kind === 'url') return <Link2 size={12} />;
  return <FileText size={12} />;
}

function EditorControllerPlugin({
  editorRef,
  value,
  stagedAttachments,
  submitMode,
  disabled,
  autoFocus,
  composingRef,
  lastEmittedTextRef,
  insertedChipIdsRef,
  onSubmit,
  onPasteFiles,
  onPasteEmptyClipboard,
  onChipIdsRemoved,
}: {
  editorRef: MutableRefObject<LexicalEditor | null>;
  value: string;
  stagedAttachments: StagedAttachmentItem[];
  submitMode: 'enter' | 'mod-enter';
  disabled: boolean;
  autoFocus?: boolean;
  composingRef: MutableRefObject<boolean>;
  lastEmittedTextRef: MutableRefObject<string>;
  insertedChipIdsRef: MutableRefObject<Set<string>>;
  onSubmit?: () => void;
  onPasteFiles: (files: File[]) => void;
  onPasteEmptyClipboard: () => void;
  onChipIdsRemoved: (removedIds: string[]) => void;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    editorRef.current = editor;
    return () => {
      if (editorRef.current === editor) editorRef.current = null;
    };
  }, [editor, editorRef]);

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [editor, disabled]);

  useEffect(() => {
    if (autoFocus && !disabled) {
      editor.focus();
    }
  }, [editor, autoFocus, disabled]);

  // Sync external value changes (e.g., reset after submit, tour demo fill, or loading saved note)
  useEffect(() => {
    if (value === lastEmittedTextRef.current) return;
    lastEmittedTextRef.current = value;
    editor.update(() => {
      $setRootPlainText(value);
    });
  }, [editor, value, lastEmittedTextRef]);

  // Remove inline chips whose staged attachment was removed via preview strip or reset
  useEffect(() => {
    const validIds = new Set(stagedAttachments.map(item => item.id));
    const toRemove = new Set<string>();
    for (const id of insertedChipIdsRef.current) {
      if (!validIds.has(id)) {
        toRemove.add(id);
        insertedChipIdsRef.current.delete(id);
      }
    }
    if (toRemove.size === 0) return;
    editor.update(() => {
      $removeChipsById(toRemove);
    });
  }, [editor, stagedAttachments, insertedChipIdsRef]);

  // Atomic Backspace / Delete for AttachmentChipNode + Enter submit + Paste interception
  useEffect(() => {
    const unregisterEnter = editor.registerCommand<KeyboardEvent | null>(
      KEY_ENTER_COMMAND,
      event => {
        if (!event) return false;
        if (composingRef.current || event.isComposing || event.keyCode === 229) {
          return false;
        }
        const matchesEnter =
          submitMode === 'enter'
            ? !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
            : Boolean((event.ctrlKey || event.metaKey) && !event.altKey);
        if (!matchesEnter) return false;
        event.preventDefault();
        if (shouldSubmitOnKeyDown(event, submitMode, composingRef.current)) {
          onSubmit?.();
        }
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const removeAdjacentChip = (direction: 'backward' | 'forward', event: KeyboardEvent | null): boolean => {
      const selection = $getSelection();
      if ($isNodeSelection(selection)) {
        const chips = selection.getNodes().filter($isAttachmentChipNode);
        if (chips.length > 0) {
          event?.preventDefault();
          chips.forEach(chip => chip.remove());
          return true;
        }
        return false;
      }
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
      const anchor = selection.anchor;
      const node = anchor.getNode();
      if ($isTextNode(node)) {
        if (direction === 'backward' && anchor.offset === 0) {
          const prev = node.getPreviousSibling();
          if ($isAttachmentChipNode(prev)) {
            event?.preventDefault();
            prev.remove();
            return true;
          }
        }
        if (direction === 'forward' && anchor.offset === node.getTextContentSize()) {
          const next = node.getNextSibling();
          if ($isAttachmentChipNode(next)) {
            event?.preventDefault();
            next.remove();
            return true;
          }
        }
      } else if ($isElementNode(node)) {
        const targetIndex = direction === 'backward' ? anchor.offset - 1 : anchor.offset;
        const target = node.getChildAtIndex(targetIndex);
        if ($isAttachmentChipNode(target)) {
          event?.preventDefault();
          target.remove();
          return true;
        }
      }
      return false;
    };

    const unregisterBackspace = editor.registerCommand<KeyboardEvent>(
      KEY_BACKSPACE_COMMAND,
      event => removeAdjacentChip('backward', event),
      COMMAND_PRIORITY_LOW,
    );

    const unregisterDelete = editor.registerCommand<KeyboardEvent>(
      KEY_DELETE_COMMAND,
      event => removeAdjacentChip('forward', event),
      COMMAND_PRIORITY_LOW,
    );

    const unregisterPaste = editor.registerCommand<ClipboardEvent | InputEvent | KeyboardEvent>(
      PASTE_COMMAND,
      event => {
        if (!('clipboardData' in event) || !event.clipboardData) return false;
        const files = extractTransferFiles(event.clipboardData);
        if (files.length > 0) {
          event.preventDefault();
          onPasteFiles(files);
          return true;
        }
        const plainText = event.clipboardData.getData('text/plain') ?? '';
        const html = event.clipboardData.getData('text/html') ?? '';
        if (!plainText && !html) {
          event.preventDefault();
          onPasteEmptyClipboard();
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterMutation = editor.registerMutationListener(AttachmentChipNode, mutations => {
      let hasDestroyed = false;
      for (const mutation of mutations.values()) {
        if (mutation === 'destroyed') {
          hasDestroyed = true;
          break;
        }
      }
      if (!hasDestroyed) return;
      editor.getEditorState().read(() => {
        const remaining = $collectChipIds();
        const removed: string[] = [];
        for (const id of [...insertedChipIdsRef.current]) {
          if (!remaining.has(id)) {
            insertedChipIdsRef.current.delete(id);
            removed.push(id);
          }
        }
        if (removed.length > 0) onChipIdsRemoved(removed);
      });
    });

    return () => {
      unregisterEnter();
      unregisterBackspace();
      unregisterDelete();
      unregisterPaste();
      unregisterMutation();
    };
  }, [
    editor,
    submitMode,
    composingRef,
    insertedChipIdsRef,
    onSubmit,
    onPasteFiles,
    onPasteEmptyClipboard,
    onChipIdsRemoved,
  ]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const handleDevSetDraft = (event: Event) => {
      const nextText = (event as CustomEvent<string>).detail;
      if (typeof nextText !== 'string') return;
      editor.update(() => {
        $setRootPlainText(nextText);
      });
    };
    return editor.registerRootListener((rootElement, prevRootElement) => {
      prevRootElement?.removeEventListener('vigil-set-draft', handleDevSetDraft);
      rootElement?.addEventListener('vigil-set-draft', handleDevSetDraft);
    });
  }, [editor]);

  return null;
}

export const InlineAttachmentEditor = forwardRef<InlineAttachmentEditorHandle, InlineAttachmentEditorProps>(
  function InlineAttachmentEditor(
    {
      value,
      onChange,
      stagedAttachments,
      onStagedAttachmentsChange,
      existingAttachments,
      onRemoveExistingAttachment,
      onSubmit,
      onError,
      submitMode,
      maxLength,
      placeholder,
      ariaLabel,
      disabled = false,
      className,
      variant = 'composer',
      dataTool = 'draft',
      autoFocus = false,
    },
    ref,
  ) {
    const api = useLibrary();
    const simulated = useContext(AttachmentPreviewContext);
    const editorRef = useRef<LexicalEditor | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const composingRef = useRef(false);
    const lastEmittedTextRef = useRef(value);
    const lastValidStateRef = useRef<EditorState | null>(null);
    const insertedChipIdsRef = useRef<Set<string>>(new Set());
    const ownedUrlsRef = useRef<Map<string, string>>(new Map());
    const stagedRef = useRef(stagedAttachments);
    stagedRef.current = stagedAttachments;

    const dragDepthRef = useRef(0);
    const [dragging, setDragging] = useState(false);

    // Revoke any object URLs whose staged attachment was removed
    useEffect(() => {
      const activeIds = new Set(stagedAttachments.map(item => item.id));
      for (const [id, url] of [...ownedUrlsRef.current.entries()]) {
        if (!activeIds.has(id)) {
          URL.revokeObjectURL(url);
          ownedUrlsRef.current.delete(id);
        }
      }
    }, [stagedAttachments]);

    // Revoke all remaining object URLs on unmount
    useEffect(() => {
      const urls = ownedUrlsRef.current;
      return () => {
        for (const url of urls.values()) {
          URL.revokeObjectURL(url);
        }
        urls.clear();
      };
    }, []);

    const insertChipsIntoEditor = useCallback((items: StagedAttachmentItem[]) => {
      const editor = editorRef.current;
      if (!editor || items.length === 0) return;
      editor.update(() => {
        const nodes = items.map(item => {
          insertedChipIdsRef.current.add(item.id);
          return $createAttachmentChipNode({
            attachmentId: item.id,
            name: item.name,
            isImage: item.isImage,
            previewUrl: item.previewUrl,
          });
        });
        const selection = $getSelection();
        if ($isRangeSelection(selection)) {
          $insertNodes(nodes);
        } else {
          const root = $getRoot();
          const last = root.getLastChild();
          const paragraph = $isParagraphNode(last) ? last : $createParagraphNode();
          if (paragraph !== last) {
            root.append(paragraph);
          }
          for (const node of nodes) {
            paragraph.append(node);
          }
        }
      });
    }, []);

    const addFiles = useCallback(
      (files: File[], source: 'paste' | 'drop' | 'pick' = 'pick') => {
        if (disabled || files.length === 0) return;
        const oversized: string[] = [];
        const accepted: StagedAttachmentItem[] = [];
        for (const file of files) {
          if (file.size > ATTACHMENT_MAX_BYTES) {
            oversized.push(file.name || '未命名文件');
            continue;
          }
          const id = crypto.randomUUID();
          const image = isImageFile(file);
          const previewUrl = image && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : undefined;
          if (previewUrl) ownedUrlsRef.current.set(id, previewUrl);
          accepted.push({
            id,
            name: file.name || (image ? '剪贴板截图.png' : '未命名文件'),
            file,
            source,
            isImage: image,
            previewUrl,
          });
        }
        if (oversized.length > 0) {
          onError?.(`单个文件不能超过 16 MiB：${oversized.join('、')}`);
        }
        if (accepted.length > 0) {
          onStagedAttachmentsChange([...stagedRef.current, ...accepted]);
          insertChipsIntoEditor(accepted);
        }
      },
      [disabled, insertChipsIntoEditor, onError, onStagedAttachmentsChange],
    );

    const handlePasteEmptyClipboard = useCallback(() => {
      if (disabled) return;
      const stageNativeFallback = () => {
        if (simulated || !api?.goalAttachments) return;
        const id = crypto.randomUUID();
        const item: StagedAttachmentItem = {
          id,
          name: '剪贴板截图.png',
          nativeClipboard: true,
          source: 'paste',
          isImage: true,
        };
        onStagedAttachmentsChange([...stagedRef.current, item]);
        insertChipsIntoEditor([item]);
      };

      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.read === 'function') {
        void navigator.clipboard
          .read()
          .then(async clipItems => {
            const found: File[] = [];
            for (const clipItem of clipItems) {
              const imgType = clipItem.types.find(t => t.startsWith('image/'));
              if (imgType) {
                const blob = await clipItem.getType(imgType);
                const ext = imgType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
                found.push(new File([blob], `剪贴板截图.${ext}`, { type: imgType }));
              }
            }
            if (found.length > 0) addFiles(found, 'paste');
            else stageNativeFallback();
          })
          .catch(() => {
            stageNativeFallback();
          });
      } else {
        stageNativeFallback();
      }
    }, [addFiles, api, disabled, insertChipsIntoEditor, onStagedAttachmentsChange, simulated]);

    const handleChipIdsRemoved = useCallback(
      (removedIds: string[]) => {
        const removedSet = new Set(removedIds);
        const next = stagedRef.current.filter(item => !removedSet.has(item.id));
        if (next.length !== stagedRef.current.length) {
          onStagedAttachmentsChange(next);
        }
      },
      [onStagedAttachmentsChange],
    );

    const removeStagedItem = useCallback(
      (id: string) => {
        insertedChipIdsRef.current.delete(id);
        const editor = editorRef.current;
        if (editor) {
          editor.update(() => {
            $removeChipsById(new Set([id]));
          });
        }
        onStagedAttachmentsChange(stagedRef.current.filter(item => item.id !== id));
      },
      [onStagedAttachmentsChange],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          editorRef.current?.focus();
        },
        clear: () => {
          lastEmittedTextRef.current = '';
          insertedChipIdsRef.current.clear();
          editorRef.current?.update(() => {
            $setRootPlainText('');
          });
          onChange('');
          onStagedAttachmentsChange([]);
        },
        addFiles,
      }),
      [addFiles, onChange, onStagedAttachmentsChange],
    );

    const initialConfig = useMemo<InitialConfigType>(
      () => ({
        namespace: `vigil-iae-${variant}`,
        nodes: [AttachmentChipNode],
        editable: !disabled,
        editorState: () => {
          $setRootPlainText(value);
        },
        onError: err => {
          onError?.(err.message || '编辑器发生异常');
        },
      }),
      // LexicalComposer reads initialConfig once on mount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [],
    );

    const handleEditorChange = useCallback(
      (editorState: EditorState, editor: LexicalEditor) => {
        let extracted = '';
        editorState.read(() => {
          extracted = $extractEditorPlainText();
        });
        if (maxLength !== undefined && extracted.length > maxLength) {
          onError?.(`内容超过 ${maxLength} 字，请分批输入。`);
          if (lastValidStateRef.current) {
            editor.setEditorState(lastValidStateRef.current);
          }
          return;
        }
        lastValidStateRef.current = editorState;
        if (extracted !== lastEmittedTextRef.current) {
          lastEmittedTextRef.current = extracted;
          onChange(extracted);
        }
      },
      [maxLength, onChange, onError],
    );

    const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.preventDefault();
      dragDepthRef.current++;
      setDragging(true);
    };

    const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    };

    const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragging(false);
    };

    const handleDrop = (e: DragEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setDragging(false);
      const files = extractTransferFiles(e.dataTransfer);
      if (files.length > 0) addFiles(files, 'drop');
    };

    const hasStrip =
      (existingAttachments && existingAttachments.length > 0) || stagedAttachments.length > 0;
    const showPlaceholder = Boolean(placeholder && !value && stagedAttachments.length === 0);

    return (
      <div
        className={
          'iae-shell' +
          (variant === 'note' ? ' is-note' : '') +
          (dragging ? ' is-dragging' : '') +
          (disabled ? ' is-disabled' : '') +
          (className ? ' ' + className : '')
        }
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
      >
        {dragging && (
          <div className="iae-drop-mask" role="status">
            松开添加附件
          </div>
        )}

        {hasStrip && (
          <div className="iae-strip" aria-label="已添加附件">
            {existingAttachments?.map(item => (
              <span key={`existing-${item.id}`} className="iae-file-pill is-existing" title={item.name}>
                <span className="iae-file-icon" aria-hidden="true">
                  <ExistingKindIcon kind={item.kind} />
                </span>
                <span className="iae-file-name">{item.name}</span>
                {onRemoveExistingAttachment && (
                  <button
                    type="button"
                    className="iae-strip-remove"
                    disabled={disabled}
                    aria-label={`取消关联 ${item.name}`}
                    title="取消关联（不删除目标附件库文件）"
                    data-tool="command"
                    onClick={() => onRemoveExistingAttachment(item.id)}
                  >
                    <X size={11} />
                  </button>
                )}
              </span>
            ))}
            {stagedAttachments.map(item =>
              item.isImage ? (
                <span key={item.id} className="iae-thumb-card" title={item.name}>
                  {item.previewUrl ? (
                    <img className="iae-thumb-img" src={item.previewUrl} alt={item.name} />
                  ) : (
                    <span className="iae-thumb-fallback" aria-hidden="true">
                      <ImageIcon size={16} />
                    </span>
                  )}
                  <button
                    type="button"
                    className="iae-strip-remove"
                    disabled={disabled}
                    aria-label={`移除附件 ${item.name}`}
                    data-tool="command"
                    onClick={() => removeStagedItem(item.id)}
                  >
                    <X size={10} />
                  </button>
                </span>
              ) : (
                <span key={item.id} className="iae-file-pill" title={item.name}>
                  <span className="iae-file-icon" aria-hidden="true">
                    <FileText size={12} />
                  </span>
                  <span className="iae-file-name">{item.name}</span>
                  <button
                    type="button"
                    className="iae-strip-remove"
                    disabled={disabled}
                    aria-label={`移除附件 ${item.name}`}
                    data-tool="command"
                    onClick={() => removeStagedItem(item.id)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ),
            )}
          </div>
        )}

        <div className="iae-body">
          <div className="iae-input-wrap">
            <LexicalComposer initialConfig={initialConfig}>
              <PlainTextPlugin
                contentEditable={
                  <ContentEditable
                    className="iae-content"
                    aria-label={ariaLabel}
                    aria-multiline="true"
                    data-tool={dataTool}
                  />
                }
                placeholder={null}
                ErrorBoundary={LexicalErrorBoundary}
              />
              <HistoryPlugin />
              <OnChangePlugin onChange={handleEditorChange} ignoreSelectionChange />
              <EditorControllerPlugin
                editorRef={editorRef}
                value={value}
                stagedAttachments={stagedAttachments}
                submitMode={submitMode}
                disabled={disabled}
                autoFocus={autoFocus}
                composingRef={composingRef}
                lastEmittedTextRef={lastEmittedTextRef}
                insertedChipIdsRef={insertedChipIdsRef}
                onSubmit={onSubmit}
                onPasteFiles={files => addFiles(files, 'paste')}
                onPasteEmptyClipboard={handlePasteEmptyClipboard}
                onChipIdsRemoved={handleChipIdsRemoved}
              />
            </LexicalComposer>
            {showPlaceholder && (
              <div className="iae-placeholder" aria-hidden="true">
                {placeholder}
              </div>
            )}
          </div>

          <button
            type="button"
            className="iae-attach-btn"
            disabled={disabled}
            aria-label="添加附件"
            title="添加附件（支持图片、文档或拖拽/粘贴）"
            data-tool="command"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={14} />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            className="iae-file-input"
            data-tool="protected"
            onChange={e => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (files.length > 0) addFiles(files, 'pick');
            }}
          />
        </div>
      </div>
    );
  },
);
