export type ReleaseNoteTone = 'added' | 'improved' | 'fixed' | 'notice' | 'neutral';

export type ReleaseNoteInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; text: string };

export type ReleaseNoteBlock =
  | { type: 'list'; items: ReleaseNoteInline[][] }
  | { type: 'paragraph'; spans: ReleaseNoteInline[] };

export interface ReleaseNoteSection {
  title?: string;
  tone: ReleaseNoteTone;
  blocks: ReleaseNoteBlock[];
}

const HEADING_RE = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const BULLET_RE = /^(?:[-*•·]|(?:\d+[.)]))\s+(.+)$/;
const INLINE_TOKEN_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;

export function classifyReleaseNoteTone(title?: string): ReleaseNoteTone {
  const clean = String(title || '').trim().toLowerCase();
  if (!clean) return 'neutral';
  if (/新增|功能|亮点|特性|added|feature|highlight/.test(clean)) return 'added';
  if (/修复|修正|问题|缺陷|fix|bug/.test(clean)) return 'fixed';
  if (/注意|兼容|破坏|迁移|升级|安全|警告|breaking|notice|security|warning|deprecat/.test(clean)) return 'notice';
  if (/优化|改进|体验|调整|性能|变更|improv|enhanc|polish|chang|perf/.test(clean)) return 'improved';
  return 'neutral';
}

export function parseReleaseNoteInline(text: string): ReleaseNoteInline[] {
  const source = String(text || '');
  if (!source) return [];
  const spans: ReleaseNoteInline[] = [];
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(source))) {
    if (match.index > lastIndex) {
      spans.push({ type: 'text', text: source.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      spans.push({ type: 'code', text: match[1] });
    } else if (match[2] !== undefined) {
      spans.push({ type: 'strong', text: match[2] });
    }
    lastIndex = INLINE_TOKEN_RE.lastIndex;
  }
  if (lastIndex < source.length) {
    spans.push({ type: 'text', text: source.slice(lastIndex) });
  }
  return spans;
}

export function parseReleaseNotes(raw?: string): ReleaseNoteSection[] {
  const normalized = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const sections: ReleaseNoteSection[] = [];
  let current: ReleaseNoteSection | null = null;
  let paragraphLines: string[] = [];

  const ensureSection = () => {
    if (!current) {
      current = { tone: 'neutral', blocks: [] };
      sections.push(current);
    }
    return current;
  };

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const section = ensureSection();
    section.blocks.push({
      type: 'paragraph',
      spans: parseReleaseNoteInline(paragraphLines.join('\n')),
    });
    paragraphLines = [];
  };

  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      const title = headingMatch[1].trim();
      current = {
        title,
        tone: classifyReleaseNoteTone(title),
        blocks: [],
      };
      sections.push(current);
      continue;
    }

    const bulletMatch = BULLET_RE.exec(trimmed);
    if (bulletMatch) {
      flushParagraph();
      const section = ensureSection();
      const itemSpans = parseReleaseNoteInline(bulletMatch[1].trim());
      const lastBlock = section.blocks[section.blocks.length - 1];
      if (lastBlock && lastBlock.type === 'list') {
        lastBlock.items.push(itemSpans);
      } else {
        section.blocks.push({ type: 'list', items: [itemSpans] });
      }
      continue;
    }

    paragraphLines.push(trimmed);
  }

  flushParagraph();
  return sections.filter((section) => section.blocks.length > 0);
}
