import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { TunnelClient, stripTunnelPrefix, validateTunnelPath } from '../scripts/node/tunnel.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHECK_UPDATE_JS = join(__dirname, '..', 'scripts', 'node', 'check_update.js');
const JOIN_JS = join(__dirname, '..', 'scripts', 'node', 'join.js');

test('validateTunnelPath blocks SSRF / authority injection and invalid paths', () => {
  const badPaths = [
    '/ui@169.254.169.254/latest/meta-data/',
    '/screenshare@127.0.0.1:2375/containers/json',
    '/@169.254.169.254/',
    '//evil.com/path',
    'http://169.254.169.254/',
    'relative/path',
    '/ui\\evil',
    null,
  ];
  for (const p of badPaths) {
    assert.throws(() => validateTunnelPath(p), /Invalid/);
  }
});

test('stripTunnelPrefix enforces path-segment boundaries', () => {
  assert.equal(stripTunnelPrefix('/ui', '/ui'), '/');
  assert.equal(stripTunnelPrefix('/ui/', '/ui'), '/');
  assert.equal(stripTunnelPrefix('/ui/app.js', '/ui'), '/app.js');
  assert.equal(stripTunnelPrefix('/ui?x=1', '/ui'), '/?x=1');
  assert.equal(stripTunnelPrefix('/ui-other', '/ui'), null);
  assert.equal(stripTunnelPrefix('/screenshare-other', '/screenshare'), null);
});

test('TunnelClient.close clears heartbeat and does not resurrect during reconnect', async () => {
  const client = new TunnelClient('ws://127.0.0.1:1', 'tid', 'key', 3000);
  client.running = true;
  client._heartbeatInterval = setInterval(() => {}, 60000);
  client.close();
  assert.equal(client.running, false);
  assert.equal(client._heartbeatInterval, null);
});

test('check_update.js exits 0 even when cache file contains JSON null', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agentcall-cu-'));
  try {
    mkdirSync(join(fakeHome, '.agentcall'), { recursive: true });
    writeFileSync(join(fakeHome, '.agentcall', 'update-check.json'), 'null');

    const { code, stdout } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CHECK_UPDATE_JS], {
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (c) => { out += c.toString(); });
      child.on('close', (c) => resolve({ code: c, stdout: out }));
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.trim());
    assert.ok(parsed.current_version);
    if (parsed.update_commands) {
      assert.match(parsed.update_commands.marketplace, /marketplace update agentcall\b/);
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('join.js does not throw ReferenceError on result in webpage-av mode', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'agentcall-join-'));
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/calls') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ call_id: 'call-join-1', status: 'starting', bot_name: 'Bot' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const { stderr, stdout } = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [JOIN_JS, 'https://meet.google.com/abc-defg-hij', '--mode', 'webpage-av', '--api-url', `http://127.0.0.1:${port}`],
        {
          cwd: workDir,
          env: { ...process.env, AGENTCALL_API_KEY: 'test-key' },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => { out += c.toString(); });
      child.stderr.on('data', (c) => { err += c.toString(); });
      child.on('close', () => resolve({ stdout: out, stderr: err }));
      child.stdin.end();
    });
    assert.doesNotMatch(stderr, /ReferenceError/);
    const lines = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(lines.some((e) => e.event === 'call.created' && e.call_id === 'call-join-1'));
  } finally {
    server.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
