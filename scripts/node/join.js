#!/usr/bin/env node
/**
 * Main orchestrator — creates a call, starts tunnel, streams events.
 */

import { AgentCallClient } from './agentcall.js';
import { TunnelClient } from './tunnel.js';
import { createInterface } from 'readline';
import { readFileSync, writeFileSync, unlinkSync, existsSync, realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import { defaultStrategy, realtimeConfig } from './stdin-commands.js';

const STATE_FILE = '.agentcall-state.json';

export function parseArgs(args = process.argv.slice(2)) {
  const opts = {
    meetURL: '',
    mode: 'audio',
    voiceStrategy: '',
    zoomJoin: 'auto',
    zoomConnections: '',
    botName: 'Agent',
    port: 3000,
    screensharePort: 3001,
    template: '',
    webpageURL: '',
    screenshareURL: '',
    transcription: true,
    triggerWords: '',
    context: '',
    voice: '',
    audience: 'auto',
    search: 'on',
    languages: '',
    interruptionLoudness: undefined,
    bargeInPrevention: 'on',
    maxDuration: 0,
    aloneTimeout: 0,
    silenceTimeout: 0,
    reservationID: '',
    apiURL: 'https://api.agentcall.dev',
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--') && !opts.meetURL) {
      opts.meetURL = arg;
    } else if (arg === '--mode') opts.mode = args[++i];
    else if (arg === '--voice-strategy') opts.voiceStrategy = args[++i];
    else if (arg === '--bot-name') opts.botName = args[++i];
    else if (arg === '--port') opts.port = parseInt(args[++i]);
    else if (arg === '--screenshare-port') opts.screensharePort = parseInt(args[++i]);
    else if (arg === '--template') opts.template = args[++i];
    else if (arg === '--webpage-url') opts.webpageURL = args[++i];
    else if (arg === '--screenshare-url') opts.screenshareURL = args[++i];
    else if (arg === '--transcription') opts.transcription = true;
    else if (arg === '--no-transcription') opts.transcription = false;
    else if (arg === '--trigger-words') opts.triggerWords = args[++i];
    else if (arg === '--context') opts.context = args[++i];
    else if (arg === '--voice') opts.voice = args[++i];
    else if (arg === '--audience') opts.audience = args[++i];
    else if (arg === '--search') opts.search = args[++i];
    else if (arg === '--languages') opts.languages = args[++i];
    else if (arg === '--interruption-loudness') opts.interruptionLoudness = args[++i];
    else if (arg === '--barge-in-prevention') opts.bargeInPrevention = args[++i];
    else if (arg === '--max-duration') opts.maxDuration = parseInt(args[++i]);
    else if (arg === '--alone-timeout') opts.aloneTimeout = parseInt(args[++i]);
    else if (arg === '--silence-timeout') opts.silenceTimeout = parseInt(args[++i]);
    else if (arg === '--reservation-id') opts.reservationID = args[++i];
    else if (arg === '--zoom-join') opts.zoomJoin = args[++i];
    else if (arg === '--zoom-connections') opts.zoomConnections = args[++i];
    else if (arg === '--api-url') opts.apiURL = args[++i];
  }

  if (!opts.meetURL) {
    console.error('Usage: join.js <meet-url> [--mode audio] [--voice-strategy realtime|direct|collaborative] [--zoom-join auto|obf|browser] [--zoom-connections zc_...] ...');
    process.exit(1);
  }
  if (!opts.voiceStrategy) opts.voiceStrategy = defaultStrategy(opts.voice);
  if (opts.languages && opts.voiceStrategy !== 'realtime') {
    console.error('--languages needs --voice-strategy realtime');
    process.exit(1);
  }
  if (opts.interruptionLoudness !== undefined && opts.voiceStrategy !== 'realtime') {
    console.error('--interruption-loudness needs --voice-strategy realtime');
    process.exit(1);
  }
  if (!['on', 'off'].includes(opts.bargeInPrevention)) {
    console.error('--barge-in-prevention must be on or off');
    process.exit(1);
  }
  if (opts.voiceStrategy === 'realtime') {
    const { error, voice } = realtimeConfig(opts);
    if (error) {
      console.error(error);
      process.exit(1);
    }
    opts.voice = voice;
  } else if (opts.voiceStrategy === 'collaborative') {
    const voice = opts.voice || 'voice.heart';
    if (!['voice.heart', 'voice.bella', 'voice.echo', 'voice.eric'].includes(voice)) {
      console.error(`--voice ${voice} is not a collaborative voice; use one of: voice.heart, voice.bella, voice.echo, voice.eric`);
      process.exit(1);
    }
    opts.voice = voice;
  }

  return opts;
}

export function buildCreateParams(opts) {
  const params = {
    meet_url: opts.meetURL,
    bot_name: opts.botName,
    mode: opts.mode,
    voice_strategy: opts.voiceStrategy,
    transcription: opts.transcription,
  };

  if (opts.mode !== 'audio' && !opts.template) {
    if (opts.webpageURL) {
      params.webpage_url = opts.webpageURL;
    } else {
      params.ui_port = opts.port;
    }
    if (opts.screenshareURL) {
      params.screenshare_url = opts.screenshareURL;
    } else {
      params.screenshare_port = opts.screensharePort;
    }
  }
  if (opts.template) params.ui_template = opts.template;
  if (opts.reservationID) params.reservation_id = opts.reservationID;
  const zoomIds = opts.zoomConnections.split(',').map(c => c.trim()).filter(Boolean);
  if (opts.zoomJoin !== 'auto' || zoomIds.length) {
    params.zoom = { join_method: opts.zoomJoin };
    if (zoomIds.length) params.zoom.connection_ids = zoomIds;
  }
  if (opts.maxDuration > 0) params.max_duration = opts.maxDuration * 60000;
  if (opts.aloneTimeout > 0) params.alone_timeout = opts.aloneTimeout * 1000;
  if (opts.silenceTimeout > 0) params.silence_timeout = opts.silenceTimeout * 1000;

  if (opts.voiceStrategy === 'collaborative') {
    params.collaborative = {
      trigger_words: opts.triggerWords.split(',').map(w => w.trim()).filter(Boolean),
      barge_in_prevention: opts.bargeInPrevention !== 'off',
      voice: opts.voice || 'voice.heart',
      context: opts.context,
    };
  } else if (opts.voiceStrategy === 'realtime') {
    // The realtime voice hears and transcribes the meeting itself.
    const { realtime, error } = realtimeConfig(opts);
    if (error) throw new Error(error);
    params.transcription = false;
    params.realtime = realtime;
  }
  return params;
}

function emit(event) {
  console.log(JSON.stringify(event));
}

function checkExistingState() {
  try {
    if (existsSync(STATE_FILE)) {
      const data = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      // Expire after 24 hours.
      if (data.created_at) {
        const age = Date.now() - new Date(data.created_at).getTime();
        if (age > 86400000) { // 24 hours in ms
          cleanupState();
          return null;
        }
      }
      return data.call_id;
    }
  } catch {}
  return null;
}

function saveState(callId, opts) {
  writeFileSync(STATE_FILE, JSON.stringify({
    call_id: callId,
    meet_url: opts.meetURL,
    mode: opts.mode,
    created_at: new Date().toISOString(),
  }));
}

function cleanupState() {
  try { unlinkSync(STATE_FILE); } catch {}
}

async function main() {
  const opts = parseArgs();
  const apiKey = process.env.AGENTCALL_API_KEY;
  if (!apiKey) {
    console.error('Error: AGENTCALL_API_KEY environment variable required');
    process.exit(1);
  }

  const client = new AgentCallClient(apiKey, opts.apiURL);
  let callId = checkExistingState();

  if (callId) {
    emit({ event: 'recovering', call_id: callId });
    // Verify call is still active.
    try {
      const existing = await client.getCall(callId);
      if (existing.status === 'ended' || existing.status === 'error') {
        emit({ event: 'recovery_failed', reason: `call already ${existing.status}` });
        cleanupState();
        callId = null;
      }
    } catch (e) {
      emit({ event: 'recovery_failed', reason: 'call not found' });
      cleanupState();
      callId = null;
    }
  }

  if (!callId) {
    const params = buildCreateParams(opts);

    try {
      const result = await client.createCall(params);
      callId = result.call_id;
      saveState(callId, opts);
      emit({
        event: 'call.created',
        call_id: callId,
        ws_url: result.ws_url || '',
        tunnel_url: result.tunnel_url || '',
        status: result.status || '',
        // Name the bot joins under (the backend may adjust it for the platform).
        bot_name: result.bot_name || opts.botName,
        ...(result.bot_name_requested ? { bot_name_requested: result.bot_name_requested } : {}),
      });
    } catch (e) {
      emit({ event: 'error', message: e.message });
      process.exit(1);
    }
  }

  // Start tunnel client if needed (not for public URLs or templates).
  let tunnelClient = null;
  if (opts.mode !== 'audio' && !opts.template && !opts.webpageURL) {
    const wsURL = opts.apiURL.replace('https://', 'wss://').replace('http://', 'ws://');
    tunnelClient = new TunnelClient(
      `${wsURL}/internal/tunnel/connect`,
      result.tunnel_id, result.tunnel_access_key, opts.port
    );
    try {
      await tunnelClient.connect();
    } catch (e) {
      emit({ event: 'tunnel.error', message: e.message });
    }
  }

  // Read stdin for commands.
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    try {
      const cmd = JSON.parse(line.trim());
      client.sendCommand(cmd);
    } catch {}
  });

  // Connect WS and stream events.
  try {
    await client.connectWS(callId, (event) => {
      emit(event);
      if (event.event === 'call.ended' || event.type === 'call.ended') {
        cleanup();
      }
    });
  } catch (e) {
    emit({ event: 'ws.error', message: e.message });
  }

  function cleanup() {
    rl.close();
    if (tunnelClient) tunnelClient.close();
    client.close();
    cleanupState();
    process.exit(0);
  }

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

// realpath: the skill may be installed as a linked folder
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
