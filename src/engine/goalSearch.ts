import type { FocusTask } from '../types';
import { isArchivedGoal, latest, type GoalState } from './goals';

export type GoalSearchView = 'today' | 'later' | 'waiting' | 'archive';

export const GOAL_SEARCH_VIEW_LABELS: Record<GoalSearchView, string> = {
  today: '今日',
  later: '以后',
  waiting: '待安排',
  archive: '已归档',
};

export type GoalSearchField = 'name' | 'note' | 'collabNote' | 'expectation' | 'abandoned' | 'ancestor';

export interface GoalSearchMatch {
  task: FocusTask;
  rootId: string;
  view: GoalSearchView;
  viewLabel: string;
  ancestors: string[];
  matchedFields: GoalSearchField[];
  snippet?: string;
  snippetLabel?: string;
  score: number;
}

export interface GoalSearchResult {
  query: string;
  words: string[];
  directIds: Set<string>;
  visibleIds: Set<string>;
  expandIds: Set<string>;
  matchById: Map<string, GoalSearchMatch>;
  allMatches: GoalSearchMatch[];
  countsByView: Record<GoalSearchView, number>;
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

export function parseSearchWords(query: string): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  return Array.from(new Set(normalized.split(/\s+/).filter(Boolean)));
}

export function splitHighlightSegments(text: string, words: string[]): HighlightSegment[] {
  if (!text || !words.length) return text ? [{ text, hit: false }] : [];
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const word of words) {
    if (!word) continue;
    let pos = 0;
    while (pos < lower.length) {
      const idx = lower.indexOf(word, pos);
      if (idx < 0) break;
      ranges.push([idx, idx + word.length]);
      pos = idx + Math.max(1, word.length);
    }
  }
  if (!ranges.length) return [{ text, hit: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1];
    if (!prev || start > prev[1]) {
      merged.push([start, end]);
    } else if (end > prev[1]) {
      prev[1] = end;
    }
  }
  const out: HighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) out.push({ text: text.slice(cursor, start), hit: false });
    out.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), hit: false });
  return out;
}

export function extractMatchSnippet(text: string, words: string[], maxLen = 68): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const lower = compact.toLowerCase();
  let firstHit = -1;
  for (const word of words) {
    const idx = lower.indexOf(word);
    if (idx >= 0 && (firstHit < 0 || idx < firstHit)) firstHit = idx;
  }
  if (firstHit < 0) return compact.slice(0, maxLen) + '…';
  const lead = Math.max(0, firstHit - Math.floor(maxLen * 0.3));
  const start = lead > 0 ? lead : 0;
  const end = Math.min(compact.length, start + maxLen);
  return (start > 0 ? '…' : '') + compact.slice(start, end) + (end < compact.length ? '…' : '');
}

export function classifyGoalView(
  task: FocusTask,
  archivedGoal: boolean,
  laterIds: ReadonlySet<string>,
): GoalSearchView {
  if (archivedGoal) return 'archive';
  if (task.backlog && !task.linked) return 'waiting';
  if (laterIds.has(task.id)) return 'later';
  return 'today';
}

const VIEW_SCORE: Record<GoalSearchView, number> = {
  today: 6,
  later: 4,
  waiting: 2,
  archive: 0,
};

export function searchGoals(
  state: GoalState | undefined,
  laterIds: ReadonlySet<string>,
  query: string,
): GoalSearchResult {
  const words = parseSearchWords(query);
  const directIds = new Set<string>();
  const visibleIds = new Set<string>();
  const expandIds = new Set<string>();
  const matchById = new Map<string, GoalSearchMatch>();
  const allMatches: GoalSearchMatch[] = [];
  const countsByView: Record<GoalSearchView, number> = {
    today: 0,
    later: 0,
    waiting: 0,
    archive: 0,
  };

  if (!state || !words.length) {
    return { query, words, directIds, visibleIds, expandIds, matchById, allMatches, countsByView };
  }

  const normalizedQuery = words.join(' ');

  for (const goal of state.goals) {
    const items = latest(goal).items;
    if (!items.length) continue;
    const archived = isArchivedGoal(goal);
    const byId = new Map(items.map((item) => [item.id, item]));
    const childrenMap = new Map<string, FocusTask[]>();
    for (const item of items) {
      if (item.parentId) {
        const list = childrenMap.get(item.parentId) ?? [];
        list.push(item);
        childrenMap.set(item.parentId, list);
      }
    }

    const getAncestors = (task: FocusTask): FocusTask[] => {
      const chain: FocusTask[] = [];
      const seen = new Set<string>([task.id]);
      let cur = task.parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const parent = byId.get(cur);
        if (!parent) break;
        chain.unshift(parent);
        cur = parent.parentId;
      }
      return chain;
    };

    for (const task of items) {
      const ancestorTasks = getAncestors(task);
      const ancestorNames = ancestorTasks.map((a) => a.name);
      const ancestorText = ancestorNames.join(' ').toLowerCase();

      const nameLower = task.name.toLowerCase();
      const noteText = task.note?.trim() ?? '';
      const noteLower = noteText.toLowerCase();
      const collabEntries = task.collabNotes ?? [];
      const collabText = collabEntries.map((c) => `${c.actor} ${c.text}`).join('\n');
      const collabLower = collabText.toLowerCase();
      const expectationText = [
        ...(task.expectedApps ?? []),
        ...(task.expectedDomains ?? []),
      ].join(' ');
      const expectationLower = expectationText.toLowerCase();
      const abandonedText = task.abandoned?.reason?.trim() ?? '';
      const abandonedLower = abandonedText.toLowerCase();

      const ownCombined = [nameLower, noteLower, collabLower, expectationLower, abandonedLower].join('\n');
      const fullCombined = ancestorText ? `${ancestorText}\n${ownCombined}` : ownCombined;

      if (!words.every((w) => fullCombined.includes(w))) continue;
      // Require at least one query word to match this task's own fields so non-matching
      // children of a matching parent aren't spuriously counted as direct matches.
      if (!words.some((w) => ownCombined.includes(w))) continue;

      const matchedFields: GoalSearchField[] = [];
      const nameHits = words.filter((w) => nameLower.includes(w)).length;
      if (nameHits > 0) matchedFields.push('name');
      if (noteLower && words.some((w) => noteLower.includes(w))) matchedFields.push('note');
      if (collabLower && words.some((w) => collabLower.includes(w))) matchedFields.push('collabNote');
      if (expectationLower && words.some((w) => expectationLower.includes(w))) matchedFields.push('expectation');
      if (abandonedLower && words.some((w) => abandonedLower.includes(w))) matchedFields.push('abandoned');
      if (ancestorText && words.some((w) => ancestorText.includes(w) && !ownCombined.includes(w))) {
        matchedFields.push('ancestor');
      }

      let snippet: string | undefined;
      let snippetLabel: string | undefined;
      if (matchedFields.includes('note')) {
        snippetLabel = '备注';
        snippet = extractMatchSnippet(noteText, words);
      } else if (matchedFields.includes('collabNote')) {
        const hitEntry = collabEntries.find((c) =>
          words.some((w) => `${c.actor} ${c.text}`.toLowerCase().includes(w)),
        );
        if (hitEntry) {
          snippetLabel = `备注 · ${hitEntry.actor}`;
          snippet = extractMatchSnippet(hitEntry.text, words);
        }
      } else if (matchedFields.includes('abandoned')) {
        snippetLabel = '放弃原因';
        snippet = extractMatchSnippet(abandonedText, words);
      } else if (matchedFields.includes('expectation')) {
        snippetLabel = '预期';
        snippet = extractMatchSnippet(expectationText, words);
      }

      const view = classifyGoalView(task, archived, laterIds);
      let score = VIEW_SCORE[view] + (task.done ? 0 : 2);
      if (nameLower === normalizedQuery) score += 100;
      else if (nameLower.startsWith(normalizedQuery)) score += 60;
      else if (nameHits === words.length) score += 40;
      else if (nameHits > 0) score += 20;
      if (matchedFields.includes('note') || matchedFields.includes('collabNote')) score += 12;
      if (matchedFields.includes('expectation') || matchedFields.includes('abandoned')) score += 8;

      const match: GoalSearchMatch = {
        task,
        rootId: goal.id,
        view,
        viewLabel: GOAL_SEARCH_VIEW_LABELS[view],
        ancestors: ancestorNames,
        matchedFields,
        snippet,
        snippetLabel,
        score,
      };

      directIds.add(task.id);
      visibleIds.add(task.id);
      matchById.set(task.id, match);
      allMatches.push(match);
      countsByView[view] += 1;

      for (const ancestor of ancestorTasks) {
        visibleIds.add(ancestor.id);
        expandIds.add(ancestor.id);
      }

      // Keep descendants of a directly matched node accessible if expanded by the user.
      const stack = [...(childrenMap.get(task.id) ?? [])];
      const visitedDesc = new Set<string>();
      while (stack.length) {
        const desc = stack.pop()!;
        if (visitedDesc.has(desc.id)) continue;
        visitedDesc.add(desc.id);
        visibleIds.add(desc.id);
        const nested = childrenMap.get(desc.id);
        if (nested?.length) stack.push(...nested);
      }
    }
  }

  allMatches.sort((a, b) => b.score - a.score || b.task.createdAt - a.task.createdAt);

  return {
    query,
    words,
    directIds,
    visibleIds,
    expandIds,
    matchById,
    allMatches,
    countsByView,
  };
}
