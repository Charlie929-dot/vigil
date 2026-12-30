import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { featureIds, guideFor, type Feature } from './exploration';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Closed-world classification table for every Feature in src/engine/exploration.ts.
 * Adding or removing a featureId without classifying it here fails CI immediately.
 */
const FEATURE_SURFACE_REGISTRY: Record<
  Feature,
  'focus_workflow' | 'guardian_rules' | 'approval_and_emergency' | 'config_with_prompt' | 'utility_and_settings'
> = {
  timer: 'focus_workflow',
  flow: 'focus_workflow',
  deadline: 'focus_workflow',
  zen: 'focus_workflow',
  soundscape: 'focus_workflow',
  goals: 'focus_workflow',
  focusExpect: 'focus_workflow',

  curfew: 'guardian_rules',
  appGroups: 'guardian_rules',
  websites: 'guardian_rules',
  appDetect: 'guardian_rules',

  requests: 'approval_and_emergency',
  emergency: 'approval_and_emergency',
  breathGate: 'approval_and_emergency',

  guardian: 'config_with_prompt',
  companion: 'config_with_prompt',
  sync: 'config_with_prompt',
  ruleCollab: 'config_with_prompt',
  extension: 'config_with_prompt',

  orbit: 'utility_and_settings',
  thoughts: 'utility_and_settings',
  quotas: 'utility_and_settings',
  review: 'utility_and_settings',
  privacy: 'utility_and_settings',
  updates: 'utility_and_settings',
};

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsxFiles(full));
    } else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('closed-world UI exploration and data-tour contracts', () => {
  it('classifies every exploration featureId with zero unknown or stale entries', () => {
    const actual = [...featureIds].sort();
    const registered = Object.keys(FEATURE_SURFACE_REGISTRY).sort();
    expect(actual.filter((id) => !(id in FEATURE_SURFACE_REGISTRY)), 'Unclassified featureId(s)').toEqual([]);
    expect(registered.filter((id) => !featureIds.includes(id as Feature)), 'Stale featureId(s)').toEqual([]);

    const ctx = { localGuardian: true, canWrite: true, paired: true, extensionPath: 'C:\\VIGIL\\extension' };
    for (const [id, role] of Object.entries(FEATURE_SURFACE_REGISTRY)) {
      const guide = guideFor(id as Feature, ctx);
      expect(Boolean(guide.prompt), `Feature ${id} (${role}) prompt presence mismatch`).toBe(
        role === 'config_with_prompt',
      );
    }
  });

  it('verifies every [data-tour="..."] selector referenced by exploration.ts exists in src/ TSX components', () => {
    const tsxSources = collectTsxFiles(path.join(ROOT_DIR, 'src'))
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');

    const declaredTours = new Set<string>();
    for (const match of tsxSources.matchAll(/data-tour=["']([^"']+)["']/g)) {
      declaredTours.add(match[1]);
    }
    for (const match of tsxSources.matchAll(/data-tour=\{([^}]+)\}/g)) {
      for (const lit of match[1].matchAll(/['"]([a-zA-Z0-9_-]+)['"]/g)) {
        declaredTours.add(lit[1]);
      }
    }
    // Also recognize dynamic prefix patterns like data-tour={`orbit-action-${...}`} or data-tour={... 'timer-' + kind ...}
    const dynamicPrefixes = new Set<string>();
    for (const match of tsxSources.matchAll(/data-tour=\{`([^`$]+)\$\{/g)) {
      dynamicPrefixes.add(match[1]);
    }
    for (const match of tsxSources.matchAll(/data-tour=\{[^}]*['"]([a-zA-Z0-9_-]+-)['"]\s*\+/g)) {
      dynamicPrefixes.add(match[1]);
    }

    const contexts = [
      { localGuardian: true, canWrite: true, paired: true, extensionPath: 'C:\\VIGIL\\extension' },
      { localGuardian: false, canWrite: true, paired: false, extensionPath: 'C:\\VIGIL\\extension' },
      { localGuardian: false, canWrite: false, paired: false, extensionPath: '' },
    ];
    const missing: string[] = [];
    for (const ctx of contexts) {
      for (const id of featureIds) {
        for (const step of guideFor(id, ctx).tourSteps) {
          if (!step.selector) continue;
          for (const match of step.selector.matchAll(/\[data-tour="([^"]+)"\]/g)) {
            const tourId = match[1];
            const found =
              declaredTours.has(tourId) ||
              [...dynamicPrefixes].some((prefix) => tourId.startsWith(prefix));
            if (!found) missing.push(`${id}:${tourId}`);
          }
        }
      }
    }
    expect([...new Set(missing)], `exploration.ts references missing data-tour selector(s)`).toEqual([]);
  });
});
