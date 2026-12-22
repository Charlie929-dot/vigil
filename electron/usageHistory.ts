import fs from 'node:fs';

const valid = (name: string) => /^[^\\/:*?"<>|\x00-\x1f]{1,128}$/u.test(name) && !Object.hasOwn(Object.prototype, name);
export class UsageHistory {
  days: Record<string, Record<string, number>> = {};
  private file = '';
  private last = 0;
  private previous = '';
  private dirty = false;

  load(file: string) {
    this.file = file;
    try {
      if (fs.statSync(file).size > 1000000) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.dirty = true;
      for (let i = 0; i < 7; i++) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const key = d.toLocaleDateString('sv-SE');
        const rows = raw[key];
        if (!rows || typeof rows !== 'object') continue;
        this.days[key] = Object.fromEntries(Object.entries<number>(rows).slice(0, 256)
          .filter(([name, n]) => valid(name) && Number.isFinite(n) && n > 0 && n <= 90000));
      }
    } catch { /* Missing or unreadable history starts empty. */ }
  }

  sample(process: string | undefined, now: number) {
    const name = process?.trim().toLowerCase().replace(/\.exe$/, '') || '';
    const delta = now - this.last;
    const date = new Date(now).toLocaleDateString('sv-SE');
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - 6);
    const oldest = cutoff.toLocaleDateString('sv-SE');
    for (const key of Object.keys(this.days)) {
      if (key < oldest || key > date) {
        delete this.days[key];
        this.dirty = true;
      }
    }
    const count = name === this.previous && delta > 0 && delta <= 2500
      && new Date(this.last).toLocaleDateString('sv-SE') === date;
    this.last = now;
    this.previous = name;
    if (!count || !valid(name)) return;
    const rows = this.days[date] ??= {};
    if (!(name in rows) && Object.keys(rows).length >= 256) return;
    rows[name] = (rows[name] || 0) + delta / 1000;
    this.dirty = true;
  }

  save() {
    if (!this.file || !this.dirty) return;
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.days));
      fs.renameSync(this.file + '.tmp', this.file);
      this.dirty = false;
    } catch { /* Keep the in-memory counters and retry next flush. */ }
  }
}
