import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const read = file => readFileSync(file, 'utf8');

export function readNotes(text) {
  const notes = text.replaceAll('\r\n', '\n').trim();
  if (!notes || notes.length > 1800) throw Error('RELEASE_NOTES.md must contain 1–1800 characters');
  if (/^#{1,2}\s+/m.test(notes)) {
    throw Error('RELEASE_NOTES.md must use ### headings (e.g. ### 新增 / ### 优化 / ### 修复 / ### 兼容与注意), not # or ##');
  }
  return notes;
}

export function updateChangelog(text, version, notes, date = new Date().toISOString().slice(0, 10)) {
  if (text.includes('## [' + version + ']')) return text;
  const sections = text.split(/(?=^## )/m);
  const index = sections.findIndex(section => section.startsWith('## [Unreleased]'));
  if (index < 0) throw Error('Missing Unreleased section');
  const heading = date ? `## [${version}] - ${date}` : `## [${version}]`;
  sections.splice(index + 1, 0, heading + '\n\n' + notes + '\n\n');
  return sections.join('');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_SHA: head, GITHUB_RUN_NUMBER: number, GITHUB_OUTPUT: output } = process.env;
  const channel = process.argv[2];
  if (channel === 'changelog') {
    const { version, notes } = JSON.parse(read('release-notes.json'));
    writeFileSync('CHANGELOG.md', updateChangelog(read('CHANGELOG.md'), version, notes));
  } else {
    const version = JSON.parse(read('package.json')).version + (channel === 'nightly' ? '-nightly.' + number : '');
    const notes = readNotes(read('RELEASE_NOTES.md'));
    const record = JSON.stringify({ channel, version, head, notes });
    writeFileSync('release-notes.json', record);
    appendFileSync(output, 'record=' + Buffer.from(record).toString('base64') + '\n');
  }
}
