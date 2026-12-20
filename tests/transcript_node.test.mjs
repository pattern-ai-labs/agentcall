// Transcript export from a bridge --output JSONL file. Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'node', 'transcript.js');

const EVENTS = [
  { event: 'call.created', call_id: 'c1' },
  { event: 'user.message', speaker: 'Dana', text: 'Name one planet.',
    timestamp: '2026-12-16T11:37:50.123456789Z' },
  { event: 'voice.text', text: 'Mars.', timestamp: '2026-12-16T11:37:53.4Z' },
  { type: 'transcript.final', speaker: { name: 'Alice', id: 'p-2' },
    text: 'And a moon?', timestamp: '2026-12-16T11:37:56Z' },
  { event: 'transcript.partial', text: 'And a' },
  { event: 'user.message', speaker: 'Dana', text: 'No time.' },
  { event: 'voice.text', text: '   ' },
];

function run(extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'agentcall-transcript-'));
  const source = join(dir, 'meeting-events.jsonl');
  writeFileSync(source, `${EVENTS.map(event => JSON.stringify(event)).join('\n')}\nnot-json\n`);
  const result = spawnSync(process.execPath, [SCRIPT, source, ...extra], { encoding: 'utf8', cwd: dir });
  return { ...result, dir };
}

test('transcript.js writes plain text and skips malformed lines', () => {
  const result = run();
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout,
      '11:37:50 Dana: Name one planet.\n'
      + '11:37:53 Bot: Mars.\n'
      + '11:37:56 Alice: And a moon?\n'
      + 'Dana: No time.\n');
    assert.match(result.stderr, /malformed line/);
  } finally {
    rmSync(result.dir, { recursive: true, force: true });
  }
});

test('transcript.js writes Markdown with a custom bot name', () => {
  const result = run(['--format', 'markdown', '--bot-name', 'Juno']);
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout,
      '# Meeting transcript\n\n'
      + '- **Dana** 11:37:50: Name one planet.\n'
      + '- **Juno** 11:37:53: Mars.\n'
      + '- **Alice** 11:37:56: And a moon?\n'
      + '- **Dana**: No time.\n');
  } finally {
    rmSync(result.dir, { recursive: true, force: true });
  }
});

test('transcript.js writes to an output file', () => {
  const result = run(['--output', 'out.txt']);
  try {
    assert.equal(result.status, 0, result.stderr);
    const dir = result.dir;
    assert.equal(readFileSync(join(dir, 'out.txt'), 'utf8').startsWith('11:37:50 Dana: Name one planet.\n'), true);
    assert.equal(result.stdout, '');
  } finally {
    rmSync(result.dir, { recursive: true, force: true });
  }
});
