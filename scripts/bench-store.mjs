import { VigilStore, todayIsoDate, formatAuditClock } from '../server/store.mjs';
import { computeFocusStats } from '../server/status.js';
import { writeJsonAtomic } from '../server/atomic-file.mjs';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function measure(label, count, run) {
  run();
  const samples = Array.from({ length: 7 }, () => {
    const start = performance.now();
    for (let i = 0; i < count; i++) run();
    return performance.now() - start;
  });
  console.log(label, count, 'iterations, median ms', samples.sort((a,b) => a-b)[3].toFixed(2));
}
const apps = Array.from({ length: 500 }, (_, i) => 'app' + i);
const sessions = apps.map((app, i) => ({ app, date: i % 2 ? '2026-01-01' : '2026-01-02', minutes: 10 }));
measure('calendar + clock', 1000, () => {
  todayIsoDate(0, 'Asia/Taipei');
  formatAuditClock(0, 'Asia/Taipei');
});
measure('focus', 5000, () => computeFocusStats(sessions, '2026-01-02'));
measure('move without signing or IO', 5, () => {
  const policy = { allowed: [], appGroups: [{ id: 'a', apps }, { id: 'b', apps: [] }] };
  VigilStore.prototype.moveAppsToGroup.call({
    state: { policy }, assertServerCanSign() {}, resignPolicy() {},
  }, { apps, groupId: 'b' });
});
const dir = mkdtempSync(join(tmpdir(), 'vigil-bench-'));
try {
  const file = join(dir, 'state.json');
  measure('atomic write', 20, () => writeJsonAtomic(file, { usage: { sessions } }));
  console.log('bytes', statSync(file).size);
} finally {
  rmSync(dir, { recursive: true });
}
