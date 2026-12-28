import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ELECTRON_DIR = path.join(ROOT, 'electron');
const SOURCE_EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs'];
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
const BANNED_PACKAGES = /^(?:react|react-dom|lucide-react)(?:\/|$)/;
const IMPORT_RE = /(?:^|\n)[ \t]*(?:import|export)\s+([^;'"]*?)\s+from\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_RE = /(?:^|\n)[ \t]*import\s+['"]([^'"]+)['"]/g;
const REQUIRE_RE = /(?:^|[^\w.])require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function isTypeOnlyClause(clause: string): boolean {
  return /^\s*type\b/.test(clause);
}

function valueImports(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    if (isTypeOnlyClause(match[1])) continue;
    specs.push(match[2]);
  }
  for (const match of source.matchAll(SIDE_EFFECT_RE)) specs.push(match[1]);
  for (const match of source.matchAll(REQUIRE_RE)) specs.push(match[1]);
  return specs;
}

function resolveRelative(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function electronEntries(): string[] {
  return fs
    .readdirSync(ELECTRON_DIR)
    .filter((name) => SOURCE_EXTS.some((ext) => name.endsWith(ext)) && !/\.test\.[^.]+$/.test(name))
    .map((name) => path.join(ELECTRON_DIR, name));
}

describe('Electron main/preload module graph', () => {
  it('never imports renderer-only packages such as react', () => {
    const violations: string[] = [];
    const visited = new Map<string, string | null>();
    const queue: string[] = [];

    for (const entry of electronEntries()) {
      if (!visited.has(entry)) {
        visited.set(entry, null);
        queue.push(entry);
      }
    }

    while (queue.length > 0) {
      const file = queue.shift()!;
      const source = fs.readFileSync(file, 'utf8');
      for (const spec of valueImports(source)) {
        if (BANNED_PACKAGES.test(spec)) {
          const chain: string[] = [];
          let current: string | null = file;
          while (current) {
            chain.unshift(path.relative(ROOT, current).replace(/\\/g, '/'));
            current = visited.get(current) ?? null;
          }
          violations.push(`${chain.join(' -> ')} -> ${spec}`);
          continue;
        }
        const target = resolveRelative(file, spec);
        if (!target || visited.has(target)) continue;
        visited.set(target, file);
        queue.push(target);
      }
    }

    expect(violations).toEqual([]);
  });
});
