import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from 'lexical';
import type { Attachment, AttachmentAPI } from '../goalAttachments';
import {
  ATTACHMENT_MAX_BYTES,
  extractTransferFiles,
  isImageFile,
  uploadGoalAttachmentFiles,
} from './GoalAttachments';
import {
  $createAttachmentChipNode,
  $extractEditorPlainText,
  $isAttachmentChipNode,
  AttachmentChipNode,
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

describe('AttachmentChipNode 与 Lexical 纯文本提取', () => {
  it('AttachmentChipNode 是原子内联节点，支持序列化且不污染纯文本', () => {
    const editor = createEditor({
      namespace: 'test-chip',
      nodes: [AttachmentChipNode],
      onError: err => { throw err; },
    });

    let extracted = '';
    let serialized: ReturnType<AttachmentChipNode['exportJSON']> | undefined;
    let isInline = false;
    let isKeyboardSelectable = false;

    editor.update(
      () => {
        const root = $getRoot();
        const p = $createParagraphNode();
        const chip = $createAttachmentChipNode({
          attachmentId: 'att-1',
          name: '设计稿.png',
          isImage: true,
          previewUrl: 'blob:test-1',
        });
        isInline = chip.isInline();
        isKeyboardSelectable = chip.isKeyboardSelectable();
        serialized = chip.exportJSON();

        p.append($createTextNode('评审 '));
        p.append(chip);
        p.append($createTextNode(' 细节'));
        p.append($createLineBreakNode());
        p.append($createTextNode('  - 检查按钮间距'));
        root.append(p);

        expect($isAttachmentChipNode(chip)).toBe(true);
        expect(chip.getTextContent()).toBe('');
        extracted = $extractEditorPlainText();
      },
      { discrete: true },
    );

    expect(isInline).toBe(true);
    expect(isKeyboardSelectable).toBe(true);
    expect(serialized).toEqual({
      type: 'attachment-chip',
      version: 1,
      attachmentId: 'att-1',
      name: '设计稿.png',
      isImage: true,
      previewUrl: 'blob:test-1',
    });
    expect(extracted).toBe('评审  细节\n  - 检查按钮间距');
    expect(normalizeExtractedPlainText(extracted)).toBe('评审 细节\n  - 检查按钮间距');

    // 验证 importJSON 还原及整块删除不残留半截文本
    editor.update(
      () => {
        const restored = AttachmentChipNode.importJSON(serialized!);
        expect($isAttachmentChipNode(restored)).toBe(true);
        expect(restored.getAttachmentId()).toBe('att-1');
        expect(restored.getName()).toBe('设计稿.png');

        const p = $getRoot().getFirstChild();
        if (p && 'getChildren' in p && typeof p.getChildren === 'function') {
          for (const child of p.getChildren()) {
            if ($isAttachmentChipNode(child)) child.remove();
          }
        }
        extracted = $extractEditorPlainText();
      },
      { discrete: true },
    );

    expect(normalizeExtractedPlainText(extracted)).toBe('评审 细节\n  - 检查按钮间距');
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

  it('uploadGoalAttachmentFiles 支持桌面端原生剪贴板截图回退，并在预览模式 Fail-Closed', async () => {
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
    expect(desktopRes.uploaded).toHaveLength(1);
    expect(desktopRes.failed).toHaveLength(0);

    const simRes = await uploadGoalAttachmentFiles({
      api,
      goalId: 'g-2',
      files: [{ nativeClipboard: true, name: '剪贴板截图.png', source: 'paste' }],
      simulated: true,
      notify: false,
    });
    expect(simRes.uploaded).toHaveLength(0);
    expect(simRes.failed).toHaveLength(1);
    expect(simRes.failed[0].error).toContain('预览模式');
  });
});

describe('InlineAttachmentEditor 渲染与 GoalComposer 集成契约', () => {
  it('渲染附件预览条（已有附件、图片缩略图、普通文件胶囊）与回形针多选上传按钮', () => {
    const existing: ExistingAttachmentItem[] = [
      { id: 'ex-1', name: '历史方案.pdf', kind: 'file' },
    ];
    const staged: StagedAttachmentItem[] = [
      {
        id: 'st-1',
        name: '报错截图.png',
        source: 'paste',
        isImage: true,
        previewUrl: 'blob:mock-preview',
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
        onRemoveExistingAttachment: () => {},
        submitMode: 'mod-enter',
        variant: 'note',
        placeholder: '补充说明…',
        ariaLabel: '目标备注',
      }),
    );

    expect(html).toContain('iae-strip');
    expect(html).toContain('历史方案.pdf');
    expect(html).toContain('取消关联 历史方案.pdf');
    expect(html).toContain('iae-thumb-card');
    expect(html).toContain('blob:mock-preview');
    expect(html).toContain('移除附件 报错截图.png');
    expect(html).toContain('日志.txt');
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
    expect(editorSrc).toContain('URL.createObjectURL');
    expect(editorSrc).toContain('URL.revokeObjectURL');
    expect(editorSrc).toContain('KEY_BACKSPACE_COMMAND');
    expect(editorSrc).toContain('KEY_DELETE_COMMAND');
    expect(editorSrc).toContain('PASTE_COMMAND');
    expect(editorSrc).toContain('registerMutationListener(AttachmentChipNode');

    const composerSrc = read('./GoalComposer.tsx');
    expect(composerSrc).toContain('InlineAttachmentEditor');
    expect(composerSrc).toContain('uploadGoalAttachmentFiles');
    expect(composerSrc).toContain('resolveGoalTitleFromDraft');
    expect(composerSrc).toContain('附件将归入首个目标');
    expect(composerSrc).toContain('goals.state?.captureUndo');
  });
});
