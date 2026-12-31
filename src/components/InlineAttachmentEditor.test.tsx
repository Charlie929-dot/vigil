import { clipboardImageNotReady, imagesToAttachBesidePastedText, shouldHandleComposerAttachmentPaste } from './composer/composerAttachmentFiles';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { inlineContextReferenceReplacement } from './composer/attachmentInsertion';
import { caretLineDirection } from './composer/composerTextDirection';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { filePreviewKind, readSavedFile } from './AttachmentFilePreview';
import type { Attachment, AttachmentAPI } from '../goalAttachments';
import {
  ATTACHMENT_MAX_BYTES,
  extractTransferFiles,
  isImageFile,
  uploadGoalAttachmentFiles,
} from './GoalAttachments';
import {
  AttachmentReference,
  readDraft, content, inlineParts,
  InlineAttachmentEditor,
  normalizeExtractedPlainText,
  resolveGoalTitleFromDraft,
  shouldSubmitOnKeyDown,
  type ExistingAttachmentItem,
  type StagedAttachmentItem,
} from './InlineAttachmentEditor';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

function makePngFile(name = 'shot.png'): File {
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  return new File([pngHeader], name, { type: 'image/png' });
}

describe('Tiptap 内联引用', () => {
  it('原子引用和文件一起保留，纯文本只含正文和缩进', () => {
    const schema = getSchema([Document, Paragraph, Text, AttachmentReference]);
    const item = { id: 'one', name: '报告.png', file: makePngFile(), source: 'paste', isImage: true };
    const chip = schema.node('composer-context-reference', { item });
    expect(chip.isAtom && chip.isInline).toBe(true);
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('评审'), chip, schema.text('细节')]),
      schema.node('paragraph', null, [schema.text('  - 检查按钮间距')]),
    ]);
    expect(readDraft(doc)).toEqual({ text: '评审细节\n  - 检查按钮间距', items: [item] });
    expect(doc.toJSON().content[0].content[1].attrs.item.file).toBe(item.file);
  });

  it.each([
    ['', 0, 0, '■ ', ''],
    ['前', 1, 1, '前 ■ ', '前'],
    ['前 后', 1, 1, '前 ■ 后', '前 后'],
    ['前 后', 2, 2, '前 ■ 后', '前 后'],
    ['前选中 后', 1, 3, '前 ■ 后', '前 后'],
    ['后', 0, 0, '■ 后', '后'],
    ['前\t后', 2, 2, '前\t■ 后', '前\t后'],
  ] as const)('插入附件时保留可点击空格并复用右侧空格：%s [%i,%i]', (raw, start, end, visible, plain) => {
    const schema = getSchema([Document, Paragraph, Text, AttachmentReference]);
    const doc = schema.node('doc', null, [schema.node('paragraph', null, raw ? schema.text(raw) : [])]);
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, start + 1, end + 1) });
    const item = { id: 'file', name: 'test.txt', kind: 'file' } as const;
    const { tr } = inlineContextReferenceReplacement(state, start + 1, end + 1, [item]);
    expect(tr.doc.textBetween(0, tr.doc.content.size, '\n', '■')).toBe(visible);
    expect(tr.selection.from).toBe(visible.indexOf('■') + 3);
    expect(tr.selection.empty).toBe(true);
    expect(readDraft(tr.doc)).toEqual({ text: plain, items: [item] });
  });

  it('多附件以单空格分隔，异步返回不抢走已移开的光标，行方向忽略文件名', () => {
    const schema = getSchema([Document, Paragraph, Text, AttachmentReference]);
    const doc = schema.node('doc', null, [schema.node('paragraph', null, schema.text('مرحبا'))]);
    const state = EditorState.create({ doc, selection: TextSelection.atStart(doc) });
    const items = ['a', 'b'].map(id => ({ id, name: id + '.txt', kind: 'file' as const }));
    const { tr } = inlineContextReferenceReplacement(state, 6, 6, items);
    expect(tr.doc.textBetween(0, tr.doc.content.size, '\n', '■')).toBe('مرحبا ■ ■ ');
    expect(tr.selection.from).toBe(1);
    expect(caretLineDirection(state.apply(tr))).toBe('rtl');
    expect(readDraft(tr.doc)).toEqual({ text: 'مرحبا', items });
  });

  it('按 MIME 与后缀识别，拒绝跨版本拼接', async () => {
    expect(filePreviewKind(new File([], 'a.PDF'))).toBe('pdf');
    expect(filePreviewKind(new File([], 'a.mp3'))).toBe('audio');
    expect(filePreviewKind(new File([], 'a.html'))).toBe('text');
    const read: AttachmentAPI['goalAttachments'] = async req => req.action === 'list'
      ? { items: [{ id: 'i', name: 'a.txt', revision: 'v1', kind: 'file' }] }
      : { data: 'YQ==', revision: 'v2', offset: 1, eof: true };
    await expect(readSavedFile(read, 'g', 'i', new AbortController().signal)).rejects.toThrow('已更新');
  });
});

describe('纯文本规范化、兜底标题与 IME / 提交快捷键', () => {
  it('normalizeExtractedPlainText 保留换行与子项缩进，合并内联胶囊移除后的多余空格', () => {
    expect(normalizeExtractedPlainText('  \n修复   登录问题  \n  - 检查 token  \n\n')).toBe(
      '修复 登录问题\n  - 检查 token',
    );
    expect(normalizeExtractedPlainText('\r\n第一行\r\n第二行\r\n')).toBe('第一行\n第二行');
  });

  it('resolveGoalTitleFromDraft 在正文为空时自动取首个附件文件名', () => {
    expect(resolveGoalTitleFromDraft('完成接口联调', [{ name: 'spec.pdf' }])).toBe('完成接口联调');
    expect(resolveGoalTitleFromDraft('   \n  ', [{ name: '周报截图.png' }, { name: 'a.txt' }])).toBe(
      '周报截图.png',
    );
    expect(resolveGoalTitleFromDraft('', [])).toBe('');
  });

  it('shouldSubmitOnKeyDown 严格拦截 IME 组合态与长按重复，区分 enter 与 mod-enter 模式', () => {
    // IME composition must never submit
    expect(shouldSubmitOnKeyDown({ key: 'Enter', isComposing: true }, 'enter', false)).toBe(false);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', keyCode: 229 }, 'enter', false)).toBe(false);
    expect(shouldSubmitOnKeyDown({ key: 'Enter' }, 'enter', true)).toBe(false);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', ctrlKey: true, isComposing: true }, 'mod-enter', false)).toBe(false);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', repeat: true }, 'enter', false)).toBe(false);

    // GoalComposer mode: Enter or Ctrl/Cmd+Enter submits, Shift+Enter inserts newline
    expect(shouldSubmitOnKeyDown({ key: 'Enter' }, 'enter', false)).toBe(true);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', ctrlKey: true }, 'enter', false)).toBe(true);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', metaKey: true }, 'enter', false)).toBe(true);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', shiftKey: true }, 'enter', false)).toBe(false);

    // Note editor mode: Enter inserts newline, Ctrl/Cmd+Enter submits
    expect(shouldSubmitOnKeyDown({ key: 'Enter' }, 'mod-enter', false)).toBe(false);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', ctrlKey: true }, 'mod-enter', false)).toBe(true);
    expect(shouldSubmitOnKeyDown({ key: 'Enter', metaKey: true }, 'mod-enter', false)).toBe(true);
  });
});

describe('GoalAttachments 共享上传工具函数', () => {
  it('isImageFile 与 extractTransferFiles 正确识别图片和拖拽/剪贴板文件', () => {
    expect(isImageFile(new File(['x'], 'a.png', { type: 'image/png' }))).toBe(true);
    expect(isImageFile(new File(['x'], 'photo.WEBP', { type: '' }))).toBe(true);
    expect(isImageFile(new File(['x'], 'doc.pdf', { type: 'application/pdf' }))).toBe(false);

    const f1 = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const fakeDataTransfer = {
      files: [f1],
      items: [],
    } as unknown as DataTransfer;
    expect(extractTransferFiles(fakeDataTransfer)).toEqual([f1]);
    expect(extractTransferFiles(null)).toEqual([]);
  });

  it('uploadGoalAttachmentFiles 强制 16 MiB 上限，支持粘贴 PNG、普通文件与部分失败回报', async () => {
    const calls: string[] = [];
    const api: AttachmentAPI = {
      goalAttachments: vi.fn(async req => {
        calls.push(`${req.action}:${req.name ?? ''}`);
        const item: Attachment = {
          id: `id-${calls.length}`,
          name: req.name ?? '截图.png',
          kind: req.action === 'screenshot' ? 'screenshot' : 'file',
          revision: 'r1',
        };
        return { item };
      }),
      dropGoalAttachment: vi.fn(async (_goalId, file) => {
        calls.push(`drop:${file.name}`);
        if (file.name === 'fail.txt') throw new Error('磁盘已满');
        return {
          item: { id: `drop-${file.name}`, name: file.name, kind: 'file' as const, revision: 'r1' },
        };
      }),
    };

    const bigFile = new File([new Uint8Array(10)], 'huge.bin');
    Object.defineProperty(bigFile, 'size', { value: ATTACHMENT_MAX_BYTES + 1 });

    const png = makePngFile('clip.png');
    const okDoc = new File(['ok'], 'plan.md', { type: 'text/markdown' });
    const failDoc = new File(['bad'], 'fail.txt', { type: 'text/plain' });

    const res = await uploadGoalAttachmentFiles({
      api,
      goalId: 'g-1',
      files: [
        { file: png, source: 'paste' },
        { file: okDoc, source: 'drop' },
        { file: bigFile, source: 'pick' },
        { file: failDoc, source: 'drop' },
      ],
      notify: false,
    });

    expect(res.uploaded.map(a => a.name)).toEqual(['clip.png', 'plan.md']);
    expect(res.failed).toHaveLength(2);
    expect(res.failed[0].name).toBe('huge.bin');
    expect(res.failed[0].error).toContain('16 MiB');
    expect(res.failed[1].name).toBe('fail.txt');
    expect(res.failed[1].error).toContain('磁盘已满');
    expect(calls).toEqual(['screenshot:clip.png', 'drop:plan.md', 'drop:fail.txt']);
  });

  it('uploadGoalAttachmentFiles 在桌面和预览均拒绝延迟读取剪贴板', async () => {
    const api: AttachmentAPI = {
      goalAttachments: vi.fn(async req => ({
        item: { id: 'native-1', name: req.name ?? '剪贴板截图.png', kind: 'screenshot' as const, revision: 'r1' },
      })),
      dropGoalAttachment: vi.fn(async () => ({})),
    };

    const desktopRes = await uploadGoalAttachmentFiles({
      api,
      goalId: 'g-2',
      files: [{ nativeClipboard: true, name: '剪贴板截图.png', source: 'paste' }],
      simulated: false,
      notify: false,
    });
    expect(desktopRes.uploaded).toHaveLength(0);
    expect(desktopRes.failed).toHaveLength(1);

    const simRes = await uploadGoalAttachmentFiles({
      api,
      goalId: 'g-2',
      files: [{ nativeClipboard: true, name: '剪贴板截图.png', source: 'paste' }],
      simulated: true,
      notify: false,
    });
    expect(simRes.uploaded).toHaveLength(0);
    expect(simRes.failed).toHaveLength(1);
    expect(simRes.failed[0].error).toContain('重新粘贴');
    expect(api.goalAttachments).not.toHaveBeenCalled();
  });
});

describe('InlineAttachmentEditor 渲染与 GoalComposer 集成契约', () => {
  it('所有附件只在编辑器内显示，保留多选按钮', () => {
    const existing: ExistingAttachmentItem[] = [
      { id: 'ex-1', name: '历史方案.pdf', kind: 'file' },
    ];
    const staged: StagedAttachmentItem[] = [
      {
        id: 'st-1',
        name: '报错截图.png',
        source: 'paste',
        isImage: true,
      },
      {
        id: 'st-2',
        name: '日志.txt',
        source: 'pick',
        isImage: false,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(InlineAttachmentEditor, {
        value: '',
        onChange: () => {},
        stagedAttachments: staged,
        onStagedAttachmentsChange: () => {},
        existingAttachments: existing,
        onExistingAttachmentsChange: () => {},
        submitMode: 'mod-enter',
        variant: 'note',
        placeholder: '补充说明…',
        ariaLabel: '目标备注',
      }),
    );

    expect(html).not.toContain('iae-strip');
    expect(html).not.toContain('iae-thumb-card');
    expect(html).toContain('aria-label="添加附件"');
    expect(html).toContain('type="file"');
    expect(html).toContain('multiple=""');
    // 有附件时不显示空态 placeholder，避免视觉重叠
    expect(html).not.toContain('iae-placeholder');
  });

  it('空内容且无附件时展示 placeholder，并验证 URL 释放与 GoalComposer 集成不变量', () => {
    const html = renderToStaticMarkup(
      createElement(InlineAttachmentEditor, {
        value: '',
        onChange: () => {},
        stagedAttachments: [],
        onStagedAttachmentsChange: () => {},
        submitMode: 'enter',
        placeholder: '写下目标',
        ariaLabel: '新增今日小目标',
      }),
    );
    expect(html).toContain('iae-placeholder');
    expect(html).toContain('写下目标');

    const editorSrc = read('./InlineAttachmentEditor.tsx');
    const viewer = read('./AttachmentFilePreview.tsx');
    expect(viewer).toContain('URL.createObjectURL');
    expect(viewer).toContain('URL.revokeObjectURL');
    expect(editorSrc).toContain('captureComposerAttachmentInsertion');
    expect(editorSrc).toContain('groupUndoByChangeKind');

    const composerSrc = read('./GoalComposer.tsx');
    expect(composerSrc).toContain('InlineAttachmentEditor');
    expect(composerSrc).toContain('uploadGoalAttachmentFiles');
    expect(composerSrc).toContain('resolveGoalTitleFromDraft');
    expect(composerSrc).toContain('附件将归入首个目标');
    expect(composerSrc).toContain('goals.state?.captureUndo');
  });
});

it('restores repeated references in the middle of multiline notes', () => {
  const schema = getSchema([Document, Paragraph, Text, AttachmentReference]);
  const item = { id: 'file', kind: 'file' as const, name: 'a.txt', offsets: [1, 4] };
  const text = '左右\n前后';
  const positions = new Map<string, number[]>();
  expect(readDraft(schema.nodeFromJSON(content(text, [item])), positions)).toEqual({ text, items: [item] });
  expect(positions.get(item.id)).toEqual([1, 4]);
  expect(inlineParts(text, [item])).toEqual(['左', item, '右\n前', item, '后']);
});

it('distinguishes image URLs, mixed messages, text snapshots and unavailable clipboard images', () => {
  const files = [new File(['png'], 'image.png', { type: 'image/png' })];
  const mixed = { files, plainText: 'article', htmlHasImageAndText: true };
  expect(shouldHandleComposerAttachmentPaste(mixed)).toBe(false);
  expect(imagesToAttachBesidePastedText(mixed)).toEqual(files);
  expect(imagesToAttachBesidePastedText({ ...mixed, bypassAutoAttachment: true })).toEqual([]);
  expect(shouldHandleComposerAttachmentPaste({ ...mixed, htmlIsOnlyImage: true })).toBe(true);
  expect(shouldHandleComposerAttachmentPaste({ files, plainText: 'image.png' })).toBe(true);
  expect(clipboardImageNotReady({ files: [new File([], 'empty.png', { type: 'image/png' })],
    types: ['Files'], folders: [], unreadyImages: 0 })).toBe(true);
});
