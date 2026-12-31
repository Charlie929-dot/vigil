// Adapted from T3 Code 1c9911bd, apps/web/src/components (MIT, see LICENSE.txt).
import { FilmIcon, ImageIcon, PaperclipIcon } from 'lucide-react';
import { createContext, useContext, type ReactNode } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import type { InlineItem } from '../InlineAttachmentEditor';
import { middleTruncateAttachmentName } from './composerInlineChip';

export const ComposerContextActions = createContext<{
  preview: (item: InlineItem) => void;
  disabled: boolean;
}>({ preview: () => {}, disabled: true });

function AttachmentReferenceLabel(props: { name: string; suffix?: string | null | undefined }) {
  return (
    <span data-slot="context-chip-label">
      {middleTruncateAttachmentName(props.name)}
      {props.suffix ? <span className="iae-suffix">{props.suffix}</span> : null}
    </span>
  );
}

function ContextChip({ item, children }: { item: InlineItem; children: ReactNode }) {
  const actions = useContext(ComposerContextActions);
  const size = 'file' in item && item.file ? ' · ' + new Intl.NumberFormat('zh-CN', {
    maximumFractionDigits: 1,
  }).format(item.file.size / 1024) + ' KB' : '';
  return (
    <button type="button" data-tool="command" data-slot="context-chip" className="iae-zoom"
      aria-label={'预览 ' + item.name} title={item.name + size} disabled={actions.disabled}
      onMouseDown={event => event.preventDefault()} onClick={() => actions.preview(item)}>
      {children}
    </button>
  );
}

function ImageChipButton({ item }: { item: InlineItem }) {
  return (
    <ContextChip item={item}>
      <ImageIcon />
      <AttachmentReferenceLabel name={item.name} />
    </ContextChip>
  );
}

function FileChip({ item }: { item: InlineItem }) {
  const isVideo = ('file' in item && item.file?.type.startsWith('video/')) || /\.(mp4|webm|mov|mkv)$/i.test(item.name);
  return (
    <ContextChip item={item}>
      {isVideo ? <FilmIcon /> : <PaperclipIcon />}
      <AttachmentReferenceLabel name={item.name} />
    </ContextChip>
  );
}

export function ComposerContextReferenceChip({ item }: { item: InlineItem }) {
  const image = 'isImage' in item ? item.isImage :
    item.kind === 'screenshot' || /\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i.test(item.name);
  return image ? <ImageChipButton item={item} /> : <FileChip item={item} />;
}

export function ComposerContextReferenceNodeView({ node, deleteNode, editor }: NodeViewProps) {
  const item: InlineItem = node.attrs.item;
  return (
    <NodeViewWrapper as="span" className="iae-inline-chip" data-attachment-id={item.id}
      onKeyDown={(event: React.KeyboardEvent) => {
        if (editor.isEditable && (event.key === 'Backspace' || event.key === 'Delete')) {
          event.preventDefault();
          deleteNode();
          editor.view.focus();
        }
      }}>
      <ComposerContextReferenceChip item={item} />
    </NodeViewWrapper>
  );
}
