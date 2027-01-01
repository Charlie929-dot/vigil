import { describe, expect, it } from 'vitest';
import {
  applyAppChangeDecisions,
  buildGuardianChangeRequestText,
  findAppRuleReferences,
  isAppChangeResolved,
  unresolvedAppChanges,
} from './appChangeRules';
import { createEmptyPolicy } from './policy';
import type { AppChangeEvent } from '../types';

describe('appChangeRules pure policy builder', () => {
  it('assigns installed apps to existing/new groups, allowed/patterns, rejects protected apps, and cleans up uninstalled apps', () => {
    const base = createEmptyPolicy('Guardian');
    base.allowed = ['code', 'oldtool'];
    base.patterns = ['oldgame'];
    base.appGroups = [
      {
        id: 'grp-ent',
        label: '娱乐',
        apps: ['bilibili', 'removedapp'],
        start: '19:00',
        end: '22:00',
        minutes: 30,
        usedMinutes: 0,
        color: '#2B5B53',
      },
    ];

    const next = applyAppChangeDecisions(
      base,
      {
        steam: 'group:grp-ent',
        figma: 'allowed',
        epicgames: 'new-group:tmp-1',
        chrome: 'patterns', // protected browser must NOT enter patterns
        removedapp: 'cleanup',
        oldtool: 'cleanup',
      },
      [
        {
          tempId: 'tmp-1',
          label: '游戏平台',
          start: '20:00',
          end: '22:00',
          minutes: 45,
          color: '#C85A32',
        },
      ],
    );

    expect(next.allowed).toEqual(['code', 'figma']);
    expect(next.patterns).toEqual(['oldgame']); // chrome was blocked from restricted patterns
    const ent = next.appGroups.find((g) => g.id === 'grp-ent')!;
    expect(ent.apps).toEqual(['bilibili', 'steam']); // removedapp cleaned up, steam added
    const created = next.appGroups.find((g) => g.label === '游戏平台')!;
    expect(created).toBeDefined();
    expect(created.apps).toEqual(['epicgames']);
    expect(created.minutes).toBe(45);
  });

  it('finds rule references and builds structured guardian request text for readonly mode', () => {
    const base = createEmptyPolicy('Guardian');
    base.appGroups = [
      {
        id: 'grp-vid',
        label: '视频',
        apps: ['vlc'],
        start: '18:00',
        end: '23:00',
        minutes: 40,
        usedMinutes: 0,
        color: '#3B6E9C',
      },
    ];
    expect(findAppRuleReferences(base, 'vlc').labels).toEqual(['规则组「视频」']);

    const events: AppChangeEvent[] = [
      { id: '1', kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: 1 },
      { id: '2', kind: 'uninstalled', process: 'vlc', label: 'VLC', source: 'installed', detectedAt: 2 },
    ];
    const text = buildGuardianChangeRequestText(events, { steam: 'group:grp-vid', vlc: 'cleanup' }, base);
    expect(text).toContain('Steam (steam)');
    expect(text).toContain('规则组「视频」');
    expect(text).toContain('已卸载 VLC (vlc)');
  });

  it('treats installs already placed in rules as resolved but keeps uninstalls', () => {
    const base = createEmptyPolicy('Guardian');
    base.allowed = ['Cursor.exe'];
    const events: AppChangeEvent[] = [
      { id: '1', kind: 'installed', process: 'cursor', label: 'Grok Build', source: 'installed', detectedAt: 1 },
      { id: '2', kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: 2 },
      { id: '3', kind: 'uninstalled', process: 'vlc', label: 'VLC', source: 'installed', detectedAt: 3 },
    ];
    expect(isAppChangeResolved(base, events[0])).toBe(true);
    expect(unresolvedAppChanges(base, events).map((e) => e.id)).toEqual(['2', '3']);
    expect(unresolvedAppChanges(null, events)).toHaveLength(3);
  });
});
