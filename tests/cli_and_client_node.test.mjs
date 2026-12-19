import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseStart } from '../scripts/node/reserve.js';
import { runDiagnostics } from '../scripts/node/doctor.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NODE_SCRIPTS = join(__dirname, '..', 'scripts', 'node');
const HAS_WS = existsSync(join(NODE_SCRIPTS, 'node_modules', 'ws'));

test('reserve.js rejects out-of-range relative start and count outside 1-4', async () => {
  assert.throws(() => parseStart('+999999999999d'), /out of range/);

  for (const badCount of ['0', '5', '']) {
    const res = await new Promise((resolve) => {
      const p = spawn(process.execPath, [join(NODE_SCRIPTS, 'reserve.js'), 'book', '--start', '+10m', '--count', badCount], {
        env: { ...process.env, AGENTCALL_API_KEY: 'ak_test' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let err = '';
      p.stderr.on('data', (c) => { err += c.toString(); });
      p.on('close', (code) => resolve({ code, err }));
    });
    assert.equal(res.code, 2);
    assert.match(res.err, /1-4/);
  }
});

test('doctor.js returns structured runtime report and respects --strict', async () => {
  const report = runDiagnostics();
  assert.equal(report.runtime, 'node');
  assert.ok(report.node_version);
  assert.ok(typeof report.dependencies.ws === 'boolean');

  const res = await new Promise((resolve) => {
    const p = spawn(process.execPath, [join(NODE_SCRIPTS, 'doctor.js')], {
      env: { ...process.env, AGENTCALL_API_KEY: 'ak_test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (c) => { out += c.toString(); });
    p.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(res.code, 0);
  const parsed = JSON.parse(res.out);
  assert.equal(parsed.api_key_configured, true);
  assert.equal(parsed.api_key_source, 'env');
});

test('agentcall.js getTranscript supports both json and plain text and trims trailing slash', { skip: !HAS_WS && 'ws not installed' }, async () => {
  const { AgentCallClient } = await import('../scripts/node/agentcall.js');
  const server = http.createServer((req, res) => {
    if (req.url.includes('format=text')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('[00:00:01] Alice: Hello');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ entries: [{ speaker: 'Alice', text: 'Hello' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const client = new AgentCallClient('ak_test', `http://127.0.0.1:${port}/`);
    assert.equal(client.baseURL, `http://127.0.0.1:${port}`);
    const j = await client.getTranscript('call-1', 'json');
    assert.equal(j.entries[0].speaker, 'Alice');
    const t = await client.getTranscript('call-1', 'text');
    assert.match(t, /Alice: Hello/);
  } finally {
    server.close();
  }
});
