import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compileDnrPolicy } from './policy.js';

const dir = path.dirname(fileURLToPath(import.meta.url));

describe('blocked page embedding guard and exhausted frame rules', () => {
  it('refuses to render or act while framed by a web page', () => {
    const html = fs.readFileSync(path.join(dir, 'blocked.html'), 'utf8');
    const script = fs.readFileSync(path.join(dir, 'blocked.js'), 'utf8');
    // Firefox AMO CSP rejects inline scripts; all page logic must live in external files.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(script).toMatch(/^if \(window\.top !== window\.self\)/);
    expect(script).toContain("document.documentElement.innerHTML = ''");
  });

  it('drops allowed frame domains when the session is exhausted', () => {
    const base = {
      v: 1,
      onboardingDone: true,
      sharedPool: true,
      mode: 'whitelist',
      browserFree: false,
      allow: ['github.com'],
      deny: [],
      frames: ['video.study.example'],
    };
    const frameRules = (policy) => compileDnrPolicy(policy).rules
      .filter((rule) => rule.priority === 5 && rule.condition.resourceTypes.includes('sub_frame'));
    expect(frameRules({ ...base, access: 'normal' })).toHaveLength(1);
    expect(frameRules({ ...base, access: 'curfew' })).toHaveLength(1);
    expect(frameRules({ ...base, access: 'exhausted' })).toHaveLength(0);
  });
});
