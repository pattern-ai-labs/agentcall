#!/usr/bin/env node
/**
 * Stdio MCP server for AgentCall.
 *
 * Exposes the meeting lifecycle (join, wait for events, speak, chat, control,
 * status, leave) as standard MCP tools and resources over JSON-RPC 2.0 stdio,
 * using only Node stdlib and the existing `ws` dependency.
 *
 * Usage:
 *   node scripts/node/mcp-server.js
 */

import { readFileSync, existsSync, realpathSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';
import { keepAlive, openSocket, reconnectCall } from './reconnect.js';
import {
  SENT_CHATS_MAX,
  VOICE_COMMANDS,
  REALTIME_COMMANDS,
  DEGRADED_HINT,
  REALTIME_DEGRADED_HINT,
  LEAVE_REQUEST_HINT,
  backendReply,
  botReadyEvent,
  callEndedEvent,
  chatFailed,
  collaborativeConfig,
  defaultStrategy,
  lineTime,
  realtimeConfig,
  zoomOptions,
} from './stdin-commands.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const EVENT_BUFFER_MAX = 500;
const TRANSCRIPT_MAX = 2000;

function readServerVersion() {
  try {
    const pkgPath = join(__dirname, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function loadConfig() {
  const cfgPath = join(homedir(), '.agentcall', 'config.json');
  let cfg = {};
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed;
    } catch {
      cfg = {};
    }
  }
  const apiBase = (process.env.AGENTCALL_API_URL || cfg.api_url || 'https://api.agentcall.dev').replace(/\/+$/, '');
  const apiKey = process.env.AGENTCALL_API_KEY || cfg.api_key || '';
  return { apiBase, apiKey };
}

function sanitizeTtsText(text) {
  return String(text || '').replace(/\u2014/g, ', ').replace(/\u2013/g, ', ');
}

function splitSentences(text) {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  return [];
}

function speakerName(raw, fallback = 'Unknown') {
  if (raw && typeof raw === 'object') return raw.name || fallback;
  if (typeof raw === 'string' && raw) return raw;
  return fallback;
}

export const TOOL_DEFINITIONS = [
  {
    name: 'meeting_join',
    description: 'Join a Google Meet, Zoom, or Microsoft Teams call as an AgentCall bot and open its live event stream.',
    inputSchema: {
      type: 'object',
      required: ['meet_url'],
      properties: {
        meet_url: { type: 'string', description: 'Meeting URL (Google Meet, Zoom, or Microsoft Teams).' },
        bot_name: { type: 'string', description: 'Display name for the bot in the meeting (default: Agent).' },
        mode: {
          type: 'string',
          enum: ['audio', 'webpage-av', 'webpage-av-screenshare'],
          description: 'Meeting bot mode (default: audio).',
        },
        voice_strategy: {
          type: 'string',
          enum: ['realtime', 'collaborative', 'direct'],
          description: 'Voice strategy. Defaults to realtime unless a direct TTS voice is passed.',
        },
        voice: { type: 'string', description: 'Voice ID for the chosen strategy.' },
        context: { type: 'string', description: 'Background context/instructions for realtime or collaborative voice.' },
        trigger_words: {
          type: 'array',
          items: { type: 'string' },
          description: 'Words/names that address the bot.',
        },
        audience: {
          type: 'string',
          enum: ['auto', 'one-on-one', 'team'],
          description: 'Realtime audience hint (default: auto).',
        },
        search: { type: 'boolean', description: 'Enable built-in web search in realtime mode (default: true).' },
        languages: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed spoken languages in realtime mode (first is default).',
        },
        interruption_loudness: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          description: 'Realtime interruption threshold 0-100 (default: 55).',
        },
        transcription: { type: 'boolean', description: 'Enable STT transcription in direct/collaborative modes (default: true).' },
        reservation_id: { type: 'string', description: 'Optional fast-join reservation ID (res_...).' },
        zoom_join: {
          type: 'string',
          enum: ['auto', 'obf', 'browser'],
          description: 'Zoom join method (default: auto).',
        },
        zoom_connections: {
          type: 'array',
          items: { type: 'string' },
          description: 'Connected Zoom account IDs to use for OBF join.',
        },
        max_duration: { type: 'integer', minimum: 60, description: 'Max call duration in seconds.' },
        alone_timeout: { type: 'integer', minimum: 30, description: 'Leave after being alone this many seconds.' },
        silence_timeout: { type: 'integer', minimum: 30, description: 'Leave after this many seconds of silence.' },
      },
    },
  },
  {
    name: 'meeting_wait_event',
    description: 'Wait for and return unread events from the active meeting (e.g. agent.request, user.message, chat.received, call.bot_ready, call.ended).',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: {
          type: 'integer',
          minimum: 100,
          maximum: 120000,
          description: 'Max milliseconds to wait if no matching event is queued (default: 15000).',
        },
        events: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional event names to match; omit to return all unread events.',
        },
        max_events: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum events to return per call (default: 20).',
        },
      },
    },
  },
  {
    name: 'meeting_speak',
    description: 'Speak in the active meeting. Routes automatically to tts.speak (direct) or inject.natural/inject.verbatim (realtime/collaborative).',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'Short spoken response (plain text, no markdown).' },
        mode: {
          type: 'string',
          enum: ['natural', 'verbatim'],
          description: 'Delivery mode in collaborative strategy (default: natural). Realtime only supports natural.',
        },
        request_id: { type: 'string', description: 'Request ID from agent.request when replying in realtime mode.' },
        final: { type: 'boolean', description: 'Set false for a brief interim status update in realtime mode (default: true).' },
        priority: {
          type: 'string',
          enum: ['normal', 'high'],
          description: 'Priority for collaborative inject commands.',
        },
        voice: { type: 'string', description: 'Optional TTS voice override (direct mode only).' },
        speed: { type: 'number', description: 'Optional TTS speed override (direct mode only, default: 1.0).' },
      },
    },
  },
  {
    name: 'meeting_send_chat',
    description: 'Post a text message to the meeting chat.',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        message: { type: 'string', description: 'Chat message text.' },
        request_id: { type: 'string', description: 'Optional ID returned if the post fails (chat.failed).' },
      },
    },
  },
  {
    name: 'meeting_control',
    description: 'Control the bot in the active meeting (mic, raise_hand, screenshot, screenshare, context_update, set_tasks).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['mic', 'raise_hand', 'screenshot', 'screenshare_start', 'screenshare_stop', 'context_update', 'set_tasks'],
        },
        mic_action: { type: 'string', enum: ['on', 'off'], description: 'Required when action is mic.' },
        url: { type: 'string', description: 'Public URL to share when action is screenshare_start.' },
        text: { type: 'string', description: 'Context text when action is context_update.' },
        tasks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Current tasks list when action is set_tasks (up to 10 items).',
        },
        request_id: { type: 'string', description: 'Optional request correlation ID.' },
      },
    },
  },
  {
    name: 'meeting_status',
    description: 'Inspect current call state, participants, unread event count, and transcript count.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'meeting_leave',
    description: 'Gracefully leave the active meeting and end the call.',
    inputSchema: {
      type: 'object',
      properties: {
        call_id: { type: 'string', description: 'Optional call ID; defaults to the active call.' },
      },
    },
  },
];

export const RESOURCE_DEFINITIONS = [
  {
    uri: 'agentcall://meeting/state',
    name: 'Active Meeting State',
    description: 'Current AgentCall session metadata, participants, and queue status.',
    mimeType: 'application/json',
  },
  {
    uri: 'agentcall://meeting/transcript',
    name: 'Active Meeting Transcript',
    description: 'Transcript lines captured during the current or most recent meeting.',
    mimeType: 'text/plain',
  },
];

export class AgentCallMcpServer {
  constructor({ apiBase, apiKey, log = (m) => process.stderr.write(`[agentcall-mcp] ${m}\n`) } = {}) {
    const cfg = loadConfig();
    this.apiBase = (apiBase || cfg.apiBase).replace(/\/+$/, '');
    this.apiKey = apiKey !== undefined ? apiKey : cfg.apiKey;
    this.log = log;
    this.version = readServerVersion();

    this.session = null;
    this.lastTranscript = [];
    this.eventQueue = [];
    this.waiters = [];
  }

  _requireApiKey() {
    if (!this.apiKey) {
      throw new Error('AgentCall API key not found. Set AGENTCALL_API_KEY or save api_key in ~/.agentcall/config.json.');
    }
  }

  async _apiRequest(method, path, body = null) {
    this._requireApiKey();
    const opts = {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(30000),
    };
    if (body !== null) opts.body = JSON.stringify(body);
    const resp = await fetch(`${this.apiBase}${path}`, opts);
    const text = await resp.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
    }
    return { status: resp.status, ok: resp.ok, data };
  }

  _pushEvent(evt) {
    this.eventQueue.push(evt);
    if (this.eventQueue.length > EVENT_BUFFER_MAX) {
      this.eventQueue.shift();
    }
    this._notifyWaiters();
  }

  _notifyWaiters() {
    if (this.waiters.length === 0) return;
    const pending = this.waiters.slice();
    for (const waiter of pending) {
      const matched = this._drainEvents(waiter.filter, waiter.maxEvents);
      if (matched.length > 0) {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(matched);
      }
    }
  }

  _drainEvents(filterSet, maxEvents) {
    if (this.eventQueue.length === 0) return [];
    if (!filterSet || filterSet.size === 0) {
      return this.eventQueue.splice(0, maxEvents);
    }
    const out = [];
    const remaining = [];
    for (const evt of this.eventQueue) {
      if (out.length < maxEvents && filterSet.has(evt.event)) {
        out.push(evt);
      } else {
        remaining.push(evt);
      }
    }
    this.eventQueue = remaining;
    return out;
  }

  async _sendWs(payload) {
    const s = this.session;
    if (!s || !s.active) throw new Error('No active meeting. Call meeting_join first.');
    if (!s.ws || s.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Meeting WebSocket is not open (reconnecting or closed).');
    }
    s.ws.send(JSON.stringify(payload));
  }

  _recordTranscript(speaker, text, timestamp) {
    if (!text) return;
    const entry = { speaker, text, timestamp: lineTime(timestamp) || new Date().toISOString() };
    this.lastTranscript.push(entry);
    if (this.lastTranscript.length > TRANSCRIPT_MAX) {
      this.lastTranscript.shift();
    }
  }

  _wireSocket(session, socket) {
    keepAlive(socket);
    socket.on('message', (raw) => {
      if (session.done) return;
      let event;
      try { event = JSON.parse(raw.toString()); } catch { return; }
      if (!event || typeof event !== 'object') return;
      const eventType = event.event || event.type || '';

      if (eventType === 'call.bot_joining_meeting') {
        session.status = 'joining';
        this._pushEvent({ event: 'call.bot_joining_meeting', call_id: session.callId, detail: event.detail || '' });
      } else if (eventType === 'call.bot_waiting_room') {
        session.status = 'waiting_room';
        this._pushEvent({ event: 'call.bot_waiting_room', call_id: session.callId });
      } else if (eventType === 'call.bot_ready') {
        session.status = 'in_meeting';
        this._pushEvent(botReadyEvent(event, session.callId));
      } else if (eventType === 'call.zoom_rejoining' || eventType === 'call.zoom_rejoined') {
        this._pushEvent({ event: eventType, call_id: session.callId });
      } else if (eventType === 'call.reservation') {
        const out = { event: 'call.reservation', result: event.result || '' };
        if (event.reservation_id) out.reservation_id = event.reservation_id;
        this._pushEvent(out);
      } else if (eventType === 'participant.joined') {
        const name = speakerName(event.participant || event.name);
        session.participants.add(name);
        this._pushEvent({ event: 'participant.joined', name });
      } else if (eventType === 'participant.left') {
        const name = speakerName(event.participant || event.name);
        session.participants.delete(name);
        this._pushEvent({ event: 'participant.left', name });
      } else if (eventType === 'transcript.final') {
        const speaker = speakerName(event.speaker);
        const text = (event.text || '').trim();
        if (text) {
          this._recordTranscript(speaker, text, event.timestamp);
          this._pushEvent({ event: 'user.message', speaker, text, timestamp: lineTime(event.timestamp) });
        }
      } else if (eventType === 'chat.message') {
        const sender = speakerName(event.sender || event.name);
        const message = event.message || event.text || '';
        const idx = session.sentChats.indexOf(message);
        if (idx !== -1) {
          session.sentChats.splice(idx, 1);
          return;
        }
        if (sender.toLowerCase() === session.botName.toLowerCase()) return;
        this._pushEvent({ event: 'chat.received', sender, message });
      } else if (eventType === 'chat.failed') {
        this._pushEvent(chatFailed(event, session.sentChats));
      } else if (eventType === 'chat.sent') {
        return;
      } else if (eventType === 'meeting.mic.result') {
        this._pushEvent({
          event: 'meeting.mic.result',
          muted: event.muted,
          noop: Boolean(event.noop),
          ...(event.warning ? { warning: event.warning } : {}),
        });
      } else if (eventType === 'screenshot.result') {
        this._pushEvent({
          event: 'screenshot.result',
          request_id: event.request_id || '',
          format: event.format || 'png',
          data: event.data || '',
        });
      } else if (eventType === 'screenshare.started' || eventType === 'screenshare.stopped' || eventType === 'screenshare.error') {
        this._pushEvent({ event: eventType, ...(event.message ? { message: event.message } : {}) });
      } else if (eventType === 'tts.done' || eventType === 'tts.error' || eventType === 'tts.interrupted') {
        this._pushEvent({ event: eventType, ...event, type: undefined });
      } else if (eventType === 'voice.text') {
        const text = event.text || '';
        this._recordTranscript(session.botName, text, event.timestamp);
        this._pushEvent({ event: 'voice.text', text, timestamp: lineTime(event.timestamp) });
      } else if (eventType === 'agent.request' && session.voiceStrategy === 'realtime') {
        this._pushEvent({
          event: 'agent.request',
          request_id: event.request_id || '',
          question: event.question || '',
          transcript: event.transcript || [],
        });
      } else if (eventType === 'agent.leave_request' && session.voiceStrategy === 'realtime') {
        this._pushEvent({
          event: 'agent.leave_request',
          request_id: event.request_id || '',
          reason: event.reason || '',
          hint: LEAVE_REQUEST_HINT,
        });
      } else if (eventType === 'call.degraded' || eventType === 'call.recovered') {
        const out = { event: eventType, reason: event.reason || '' };
        if (eventType === 'call.degraded' && session.voiceStrategy === 'collaborative') out.hint = DEGRADED_HINT;
        if (eventType === 'call.degraded' && session.voiceStrategy === 'realtime') out.hint = REALTIME_DEGRADED_HINT;
        this._pushEvent(out);
      } else if (
        (eventType === 'command.ack' || eventType === 'command.error') &&
        (VOICE_COMMANDS.includes(event.command) ||
          (session.voiceStrategy === 'realtime' && REALTIME_COMMANDS.includes(event.command)) ||
          event.command === 'meeting.send_chat')
      ) {
        this._pushEvent(backendReply(event));
      } else if (eventType === 'call.max_duration_warning' || eventType === 'call.credits_low') {
        this._pushEvent({ event: eventType, ...event, type: undefined });
      } else if (eventType === 'call.ended') {
        session.status = 'ended';
        session.active = false;
        session.done = true;
        this._pushEvent(callEndedEvent(event));
        try { socket.close(); } catch {}
      }
    });

    socket.on('close', async () => {
      if (session.done) return;
      this.log('WebSocket disconnected, attempting reconnect...');
      const newWs = await reconnectCall({
        apiBase: this.apiBase,
        apiKey: this.apiKey,
        callId: session.callId,
        isDone: () => session.done,
        log: this.log,
      });
      if (newWs) {
        if (session.done) {
          try { newWs.close(); } catch {}
          return;
        }
        session.ws = newWs;
        this._wireSocket(session, newWs);
      } else if (!session.done) {
        session.status = 'ended';
        session.active = false;
        session.done = true;
        this._pushEvent({ event: 'call.ended', reason: 'connection_lost' });
      }
    });

    socket.on('error', (err) => {
      if (!session.done) this.log(`WebSocket error: ${err.message}`);
    });
  }

  async toolMeetingJoin(args) {
    if (!args || typeof args.meet_url !== 'string' || !args.meet_url.trim()) {
      throw new Error('meet_url is required.');
    }
    if (this.session && this.session.active) {
      throw new Error(`A meeting is already active (${this.session.callId}). Call meeting_leave first.`);
    }

    const botName = (args.bot_name || 'Agent').trim();
    const mode = args.mode || 'audio';
    const voiceStrategy = args.voice_strategy || defaultStrategy(args.voice || '');
    const opts = {
      voiceStrategy,
      voice: args.voice || '',
      triggerWords: toList(args.trigger_words).join(','),
      context: args.context || '',
      bargeInPrevention: 'on',
      audience: args.audience || 'auto',
      search: args.search === false ? 'off' : 'on',
      languages: toList(args.languages).join(','),
      interruptionLoudness: args.interruption_loudness,
    };

    const collab = collaborativeConfig(opts);
    if (collab.error) throw new Error(collab.error);
    const rt = realtimeConfig(opts);
    if (rt.error) throw new Error(rt.error);

    const payload = {
      meet_url: args.meet_url.trim(),
      bot_name: botName,
      mode,
      voice_strategy: voiceStrategy,
      transcription: voiceStrategy === 'realtime' ? false : args.transcription !== false,
    };
    if (collab.collaborative) payload.collaborative = collab.collaborative;
    if (rt.realtime) payload.realtime = rt.realtime;
    if (args.reservation_id) payload.reservation_id = args.reservation_id;
    const zoom = zoomOptions(args.zoom_join || 'auto', toList(args.zoom_connections).join(','));
    if (zoom) payload.zoom = zoom;
    if (Number.isInteger(args.max_duration)) payload.max_duration_seconds = args.max_duration;
    if (Number.isInteger(args.alone_timeout)) payload.alone_timeout_seconds = args.alone_timeout;
    if (Number.isInteger(args.silence_timeout)) payload.silence_timeout_seconds = args.silence_timeout;

    const { ok, status, data } = await this._apiRequest('POST', '/v1/calls', payload);
    if (!ok || !data.call_id) {
      throw new Error(`Failed to create call (${status}): ${data.error || data.message || JSON.stringify(data)}`);
    }

    const callId = data.call_id;
    const wsBase = this.apiBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const wsUrl = `${wsBase}/v1/calls/${encodeURIComponent(callId)}/ws?api_key=${encodeURIComponent(this.apiKey)}`;

    let ws;
    try {
      ws = await openSocket(wsUrl);
    } catch (err) {
      // Clean up created call if WS handshake fails immediately.
      await this._apiRequest('DELETE', `/v1/calls/${encodeURIComponent(callId)}`).catch(() => {});
      throw new Error(`Call created (${callId}) but WebSocket connection failed: ${err.message}`);
    }

    this.eventQueue = [];
    this.lastTranscript = [];
    const effectiveBotName = data.bot_name || botName;
    const session = {
      callId,
      botName: effectiveBotName,
      mode,
      voiceStrategy,
      voice: voiceStrategy === 'realtime' ? rt.voice : collab.voice,
      status: data.status || 'starting',
      active: true,
      done: false,
      ws,
      participants: new Set(),
      sentChats: [],
    };
    this.session = session;
    this._wireSocket(session, ws);

    return {
      call_id: callId,
      status: session.status,
      mode,
      voice_strategy: voiceStrategy,
      bot_name: effectiveBotName,
      ...(data.bot_name_requested ? { bot_name_requested: data.bot_name_requested } : {}),
    };
  }

  async toolMeetingWaitEvent(args = {}) {
    const timeoutMs = Math.min(120000, Math.max(100, Number(args.timeout_ms) || 15000));
    const maxEvents = Math.min(100, Math.max(1, Number(args.max_events) || 20));
    const filterList = Array.isArray(args.events) ? args.events.filter((e) => typeof e === 'string') : [];
    const filterSet = filterList.length > 0 ? new Set(filterList) : null;

    const immediate = this._drainEvents(filterSet, maxEvents);
    if (immediate.length > 0) {
      return {
        call_id: this.session ? this.session.callId : null,
        active: Boolean(this.session && this.session.active),
        timed_out: false,
        events: immediate,
      };
    }

    const events = await new Promise((resolve) => {
      const waiter = {
        filter: filterSet,
        maxEvents,
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          resolve([]);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });

    return {
      call_id: this.session ? this.session.callId : null,
      active: Boolean(this.session && this.session.active),
      timed_out: events.length === 0,
      events,
    };
  }

  async toolMeetingSpeak(args) {
    if (!this.session || !this.session.active) {
      throw new Error('No active meeting. Call meeting_join first.');
    }
    const text = typeof args?.text === 'string' ? args.text.trim() : '';
    if (!text) throw new Error('text is required.');

    const strategy = this.session.voiceStrategy;
    if (strategy === 'realtime') {
      if (args.mode === 'verbatim') {
        throw new Error('verbatim speech is not supported in realtime mode; use mode "natural".');
      }
      const payload = { type: 'inject.natural', text };
      if (args.request_id) payload.request_id = args.request_id;
      if (typeof args.final === 'boolean') payload.final = args.final;
      await this._sendWs(payload);
      return { sent: true, type: 'inject.natural', request_id: args.request_id || '' };
    }

    if (strategy === 'collaborative') {
      const type = args.mode === 'verbatim' ? 'inject.verbatim' : 'inject.natural';
      const payload = { type, text };
      if (args.priority) payload.priority = args.priority;
      if (args.request_id) payload.request_id = args.request_id;
      await this._sendWs(payload);
      return { sent: true, type };
    }

    // Direct mode: sanitize dashes and split into sentences for low-latency TTS.
    const sentences = splitSentences(sanitizeTtsText(text));
    const voice = args.voice || this.session.voice || 'af_heart';
    const speed = typeof args.speed === 'number' ? args.speed : 1.0;
    for (const sentence of sentences) {
      await this._sendWs({ type: 'tts.speak', text: sentence, voice, speed });
    }
    return { sent: true, type: 'tts.speak', sentences: sentences.length };
  }

  async toolMeetingSendChat(args) {
    if (!this.session || !this.session.active) {
      throw new Error('No active meeting. Call meeting_join first.');
    }
    const message = typeof args?.message === 'string' ? args.message : '';
    if (!message.trim()) throw new Error('message is required.');

    this.session.sentChats.push(message);
    if (this.session.sentChats.length > SENT_CHATS_MAX) this.session.sentChats.shift();

    const payload = { type: 'meeting.send_chat', message };
    if (args.request_id) payload.request_id = args.request_id;
    await this._sendWs(payload);
    return { sent: true, request_id: args.request_id || '' };
  }

  async toolMeetingControl(args) {
    if (!this.session || !this.session.active) {
      throw new Error('No active meeting. Call meeting_join first.');
    }
    const action = args?.action;
    if (action === 'mic') {
      const micAction = args.mic_action === 'off' ? 'off' : 'on';
      await this._sendWs({ type: 'meeting.mic', action: micAction });
      return { sent: true, type: 'meeting.mic', action: micAction };
    }
    if (action === 'raise_hand') {
      await this._sendWs({ type: 'meeting.raise_hand' });
      return { sent: true, type: 'meeting.raise_hand' };
    }
    if (action === 'screenshot') {
      const requestId = args.request_id || `ss-${Date.now()}`;
      await this._sendWs({ type: 'screenshot.take', request_id: requestId });
      return { sent: true, type: 'screenshot.take', request_id: requestId };
    }
    if (action === 'screenshare_start') {
      if (!args.url || typeof args.url !== 'string') {
        throw new Error('url is required for screenshare_start.');
      }
      await this._sendWs({ type: 'screenshare.start', url: args.url });
      return { sent: true, type: 'screenshare.start', url: args.url };
    }
    if (action === 'screenshare_stop') {
      await this._sendWs({ type: 'screenshare.stop' });
      return { sent: true, type: 'screenshare.stop' };
    }
    if (action === 'context_update') {
      if (this.session.voiceStrategy === 'direct') {
        throw new Error('context_update requires realtime or collaborative voice strategy.');
      }
      if (typeof args.text !== 'string') throw new Error('text is required for context_update.');
      const payload = { type: 'voice.context_update', text: args.text };
      if (args.request_id) payload.request_id = args.request_id;
      await this._sendWs(payload);
      return { sent: true, type: 'voice.context_update' };
    }
    if (action === 'set_tasks') {
      const tasks = Array.isArray(args.tasks) ? args.tasks.slice(0, 10).map((t) => String(t)) : [];
      if (this.session.voiceStrategy === 'realtime') {
        const payload = { type: 'tasks.set', tasks };
        if (args.request_id) payload.request_id = args.request_id;
        await this._sendWs(payload);
      }
      return { sent: true, type: 'tasks.set', tasks };
    }
    throw new Error(`Unknown control action: ${action}`);
  }

  toolMeetingStatus() {
    const s = this.session;
    if (!s) {
      return {
        active: false,
        call_id: null,
        unread_events: this.eventQueue.length,
        transcript_count: this.lastTranscript.length,
      };
    }
    return {
      active: s.active,
      call_id: s.callId,
      bot_name: s.botName,
      mode: s.mode,
      voice_strategy: s.voiceStrategy,
      status: s.status,
      participants: [...s.participants],
      unread_events: this.eventQueue.length,
      transcript_count: this.lastTranscript.length,
    };
  }

  async toolMeetingLeave(args = {}) {
    const targetId = args.call_id || (this.session && this.session.callId);
    if (!targetId) {
      return { left: false, message: 'No active call to leave.' };
    }
    if (this.session && this.session.callId === targetId) {
      this.session.done = true;
      this.session.active = false;
      this.session.status = 'ended';
      if (this.session.ws && this.session.ws.readyState === WebSocket.OPEN) {
        try { this.session.ws.send(JSON.stringify({ type: 'meeting.leave' })); } catch {}
        try { this.session.ws.close(); } catch {}
      }
    }
    await this._apiRequest('DELETE', `/v1/calls/${encodeURIComponent(targetId)}`).catch(() => {});
    return { left: true, call_id: targetId };
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      let result;
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        result = {
          protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'agentcall', version: this.version },
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: TOOL_DEFINITIONS };
      } else if (method === 'tools/call') {
        const name = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          let payload;
          if (name === 'meeting_join') payload = await this.toolMeetingJoin(toolArgs);
          else if (name === 'meeting_wait_event') payload = await this.toolMeetingWaitEvent(toolArgs);
          else if (name === 'meeting_speak') payload = await this.toolMeetingSpeak(toolArgs);
          else if (name === 'meeting_send_chat') payload = await this.toolMeetingSendChat(toolArgs);
          else if (name === 'meeting_control') payload = await this.toolMeetingControl(toolArgs);
          else if (name === 'meeting_status') payload = this.toolMeetingStatus();
          else if (name === 'meeting_leave') payload = await this.toolMeetingLeave(toolArgs);
          else {
            return isNotification ? null : {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: ${name}` },
            };
          }
          result = { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
        } catch (toolErr) {
          result = {
            isError: true,
            content: [{ type: 'text', text: toolErr.message || String(toolErr) }],
          };
        }
      } else if (method === 'resources/list') {
        result = { resources: RESOURCE_DEFINITIONS };
      } else if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri === 'agentcall://meeting/state') {
          result = {
            contents: [{
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(this.toolMeetingStatus(), null, 2),
            }],
          };
        } else if (uri === 'agentcall://meeting/transcript') {
          const text = this.lastTranscript
            .map((t) => `[${t.timestamp}] ${t.speaker}: ${t.text}`)
            .join('\n');
          result = {
            contents: [{ uri, mimeType: 'text/plain', text }],
          };
        } else {
          return isNotification ? null : {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown resource: ${uri}` },
          };
        }
      } else {
        return isNotification ? null : {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
      }

      if (isNotification) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message || 'Internal error' },
      };
    }
  }

  async shutdown() {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve([]);
    }
    if (this.session && this.session.active) {
      await this.toolMeetingLeave();
    }
  }
}

function runStdio() {
  const server = new AgentCallMcpServer();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const writeResponse = (obj) => {
    if (obj !== null) process.stdout.write(JSON.stringify(obj) + '\n');
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    server.handleMessage(msg)
      .then(writeResponse)
      .catch((err) => {
        if (msg && msg.id !== undefined) {
          writeResponse({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
        }
      });
  });

  let closing = false;
  const finish = async () => {
    if (closing) return;
    closing = true;
    rl.close();
    await server.shutdown();
    process.exit(0);
  };

  rl.on('close', finish);
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(__filename);
if (isMain) {
  runStdio();
}
