import { describe, expect, it } from 'vitest';
import { classifyReleaseNoteTone, parseReleaseNoteInline, parseReleaseNotes } from './releaseNotes';

describe('releaseNotes parser', () => {
  it('parses standardized ### sections, bullets, and inline code/bold', () => {
    const sections = parseReleaseNotes([
      '### 新增',
      '- 支持 **快捷更新** 弹窗。',
      '',
      '### 兼容与注意',
      '- 升级后请运行 `vigil-upgrade` 同步适配器。',
    ].join('\n'));

    expect(sections).toHaveLength(2);
    expect(sections[0].title).toBe('新增');
    expect(sections[0].tone).toBe('added');
    expect(sections[0].blocks).toEqual([
      {
        type: 'list',
        items: [[
          { type: 'text', text: '支持 ' },
          { type: 'strong', text: '快捷更新' },
          { type: 'text', text: ' 弹窗。' },
        ]],
      },
    ]);
    expect(sections[1].title).toBe('兼容与注意');
    expect(sections[1].tone).toBe('notice');
    expect(sections[1].blocks).toEqual([
      {
        type: 'list',
        items: [[
          { type: 'text', text: '升级后请运行 ' },
          { type: 'code', text: 'vigil-upgrade' },
          { type: 'text', text: ' 同步适配器。' },
        ]],
      },
    ]);
  });

  it('keeps backward compatibility with legacy bullets and plain paragraphs', () => {
    const sections = parseReleaseNotes([
      '本次维护更新说明。',
      '',
      '• 修复若干问题',
      '• 新增更新入口',
    ].join('\n'));

    expect(sections).toHaveLength(1);
    expect(sections[0].title).toBeUndefined();
    expect(sections[0].tone).toBe('neutral');
    expect(sections[0].blocks).toHaveLength(2);
    expect(sections[0].blocks[0].type).toBe('paragraph');
    expect(sections[0].blocks[1]).toEqual({
      type: 'list',
      items: [
        [{ type: 'text', text: '修复若干问题' }],
        [{ type: 'text', text: '新增更新入口' }],
      ],
    });
  });

  it('classifies standard section tones and ignores empty input', () => {
    expect(classifyReleaseNoteTone('新增')).toBe('added');
    expect(classifyReleaseNoteTone('优化')).toBe('improved');
    expect(classifyReleaseNoteTone('修复')).toBe('fixed');
    expect(classifyReleaseNoteTone('兼容与注意')).toBe('notice');
    expect(classifyReleaseNoteTone('其他')).toBe('neutral');
    expect(parseReleaseNotes('   \n  ')).toEqual([]);
    expect(parseReleaseNoteInline('')).toEqual([]);
  });
});
