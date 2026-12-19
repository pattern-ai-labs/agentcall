import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = join(__dirname, '..', 'scripts', 'node', 'mcp-server.js');
const WS_WRAPPER = join(__dirname, '..', 'scripts', 'node', 'node_modules', 'ws', 'wrapper.mjs');
const HAS_WS = existsSync(WS_WRAPPER);

async function startFakeBackend() {
  const { WebSocketServer } = await import(pathToFileURL(WS_WRAPPER).href);
  const created = [];
  const deleted = [];
  const wsReceived = [];
  let activeWs = null;
  let nextId = 1;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      if (req.method === 'POST' && req.url === '/v1/calls') {
        const callId = `call-${nextId++}`;
        created.push({ callId, body });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          call_id: callId,
          status: 'starting',
          bot_name: body.bot_name || 'Agent',
        }));
        return;
      }
      if (req.method === 'DELETE' && req.url.startsWith('/v1/calls/')) {
        deleted.push(req.url.slice('/v1/calls/'.length));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/calls/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'in_meeting' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    activeWs = ws;
    ws.on('message', (data) => {
      wsReceived.push(JSON.parse(data.toString()));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    created,
    deleted,
    wsReceived,
    sendEvent(evt) {
      assert.ok(activeWs, 'expected active WS connection');
      activeWs.send(JSON.stringify(evt));
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((r) => wss.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}

function startMcpClient(apiUrl) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      AGENTCALL_API_URL: apiUrl,
      AGENTCALL_API_KEY: 'ak_test_mcp',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextReqId = 1;
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const key = msg.id === null ? '__null__' : msg.id;
    const resolver = pending.get(key);
    if (resolver) {
      pending.delete(key);
      resolver(msg);
    }
  });

  return {
    child,
    get stderr() { return stderr; },
    request(method, params) {
      const id = nextReqId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method} (stderr: ${stderr})`));
        }, 5000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    sendRaw(text) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete('__null__');
          reject(new Error('timeout waiting for parse error'));
        }, 3000);
        pending.set('__null__', (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        child.stdin.write(text + '\n');
      });
    },
    async close() {
      rl.close();
      child.stdin.end();
      await new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', resolve);
      });
    },
  };
}

function parseToolResult(resp) {
  assert.ok(resp.result, `expected result, got ${JSON.stringify(resp)}`);
  const text = resp.result.content[0].text;
  return {
    isError: Boolean(resp.result.isError),
    text,
    data: resp.result.isError ? null : JSON.parse(text),
  };
}

test('full MCP stdio lifecycle: handshake, realtime call, events, speak, chat, resources, leave', { skip: !HAS_WS && 'ws not installed in scripts/node' }, async () => {
  const backend = await startFakeBackend();
  const client = startMcpClient(backend.url);

  try {
    // 1. Handshake & discovery
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'agentcall');
    client.notify('notifications/initialized', {});

    const ping = await client.request('ping', {});
    assert.deepEqual(ping.result, {});

    const tools = await client.request('tools/list', {});
    const toolNames = tools.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('meeting_join'));
    assert.ok(toolNames.includes('meeting_wait_event'));
    assert.ok(toolNames.includes('meeting_speak'));
    assert.ok(toolNames.includes('meeting_leave'));

    const resources = await client.request('resources/list', {});
    assert.equal(resources.result.resources.length, 2);

    // 2. Join call (defaults to realtime)
    const joined = parseToolResult(await client.request('tools/call', {
      name: 'meeting_join',
      arguments: {
        meet_url: 'https://meet.google.com/abc-defg-hij',
        bot_name: 'Helper',
        context: 'Standup meeting.',
      },
    }));
    assert.equal(joined.isError, false);
    assert.equal(joined.data.call_id, 'call-1');
    assert.equal(joined.data.voice_strategy, 'realtime');
    assert.equal(backend.created[0].body.transcription, false);
    assert.equal(backend.created[0].body.realtime.voice, 'female.breezy');

    // 3. Push live events and wait with filter
    const waitPromise = client.request('tools/call', {
      name: 'meeting_wait_event',
      arguments: { events: ['agent.request'], timeout_ms: 3000 },
    });
    backend.sendEvent({ type: 'call.bot_ready' });
    backend.sendEvent({ type: 'participant.joined', participant: { id: 'p1', name: 'Alice' } });
    backend.sendEvent({
      type: 'transcript.final',
      speaker: { id: 'p1', name: 'Alice' },
      text: 'Check our deploy status.',
      timestamp: '2026-12-19T12:00:00.123456Z',
    });
    backend.sendEvent({
      type: 'agent.request',
      request_id: 'req-42',
      question: 'What is the deploy status?',
      transcript: [{ speaker: 'Alice', text: 'Check our deploy status.' }],
    });

    const waited = parseToolResult(await waitPromise);
    assert.equal(waited.data.timed_out, false);
    assert.equal(waited.data.events.length, 1);
    assert.equal(waited.data.events[0].event, 'agent.request');
    assert.equal(waited.data.events[0].request_id, 'req-42');

    // 4. Speak in realtime: verbatim rejected, natural forwarded with request_id + final
    const badSpeak = parseToolResult(await client.request('tools/call', {
      name: 'meeting_speak',
      arguments: { text: 'Exact words', mode: 'verbatim' },
    }));
    assert.equal(badSpeak.isError, true);

    const statusUpdate = parseToolResult(await client.request('tools/call', {
      name: 'meeting_speak',
      arguments: { text: 'Checking now.', request_id: 'req-42', final: false },
    }));
    assert.equal(statusUpdate.isError, false);
    assert.equal(statusUpdate.data.type, 'inject.natural');

    // 5. Chat echo suppression + chat.failed
    await client.request('tools/call', {
      name: 'meeting_send_chat',
      arguments: { message: 'https://status.example', request_id: 'c-1' },
    });
    backend.sendEvent({ type: 'chat.message', sender: 'Helper', message: 'https://status.example' });
    backend.sendEvent({ type: 'chat.message', sender: 'Alice', message: 'Thanks!' });
    backend.sendEvent({ type: 'chat.failed', message: 'oops', reason: 'chat_disabled', request_id: 'c-2' });

    const chatEvents = parseToolResult(await client.request('tools/call', {
      name: 'meeting_wait_event',
      arguments: { events: ['chat.received', 'chat.failed'], timeout_ms: 2000 },
    }));
    assert.equal(chatEvents.data.events.length, 2);
    assert.equal(chatEvents.data.events[0].sender, 'Alice');
    assert.equal(chatEvents.data.events[1].reason, 'chat_disabled');

    // 6. Control commands
    await client.request('tools/call', {
      name: 'meeting_control',
      arguments: { action: 'set_tasks', tasks: ['Checking deploy'] },
    });
    await client.request('tools/call', {
      name: 'meeting_control',
      arguments: { action: 'mic', mic_action: 'on' },
    });

    // 7. Resources read
    const stateRes = await client.request('resources/read', { uri: 'agentcall://meeting/state' });
    const stateObj = JSON.parse(stateRes.result.contents[0].text);
    assert.equal(stateObj.call_id, 'call-1');
    assert.deepEqual(stateObj.participants, ['Alice']);

    const transcriptRes = await client.request('resources/read', { uri: 'agentcall://meeting/transcript' });
    assert.match(transcriptRes.result.contents[0].text, /Alice: Check our deploy status\./);

    // 8. Leave cleanly
    const left = parseToolResult(await client.request('tools/call', {
      name: 'meeting_leave',
      arguments: {},
    }));
    assert.equal(left.data.left, true);
    assert.ok(backend.wsReceived.some((m) => m.type === 'inject.natural' && m.request_id === 'req-42' && m.final === false));
    assert.ok(backend.wsReceived.some((m) => m.type === 'tasks.set' && m.tasks[0] === 'Checking deploy'));
    assert.ok(backend.wsReceived.some((m) => m.type === 'meeting.mic' && m.action === 'on'));
    assert.ok(backend.wsReceived.some((m) => m.type === 'meeting.leave'));
    assert.ok(backend.deleted.includes('call-1'));
  } finally {
    await client.close();
    await backend.close();
  }
});

test('direct mode splits sentences, handles protocol errors, and cleans up call on stdin EOF', { skip: !HAS_WS && 'ws not installed in scripts/node' }, async () => {
  const backend = await startFakeBackend();
  const client = startMcpClient(backend.url);

  try {
    // Error paths
    const badJson = await client.sendRaw('{not json');
    assert.equal(badJson.error.code, -32700);

    const unknownMethod = await client.request('does/not/exist', {});
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await client.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);

    const speakNoCall = parseToolResult(await client.request('tools/call', {
      name: 'meeting_speak',
      arguments: { text: 'hello' },
    }));
    assert.equal(speakNoCall.isError, true);

    // Join in direct mode via direct voice name
    const joined = parseToolResult(await client.request('tools/call', {
      name: 'meeting_join',
      arguments: { meet_url: 'https://meet.google.com/xyz', voice: 'af_heart' },
    }));
    assert.equal(joined.data.voice_strategy, 'direct');

    const spoken = parseToolResult(await client.request('tools/call', {
      name: 'meeting_speak',
      arguments: { text: 'First — sentence. Second sentence!' },
    }));
    assert.equal(spoken.data.sentences, 2);

    // Wait briefly so WS frames flush, then drop stdin without calling meeting_leave
    await new Promise((r) => setTimeout(r, 50));
    await client.close();

    const ttsMsgs = backend.wsReceived.filter((m) => m.type === 'tts.speak');
    assert.equal(ttsMsgs.length, 2);
    assert.equal(ttsMsgs[0].text, 'First ,  sentence.');
    assert.equal(ttsMsgs[1].text, 'Second sentence!');
    // EOF shutdown must have left and deleted the call automatically
    assert.ok(backend.wsReceived.some((m) => m.type === 'meeting.leave'));
    assert.ok(backend.deleted.includes('call-1'));
  } finally {
    await backend.close();
  }
});
