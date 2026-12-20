#!/usr/bin/env node
/**
 * Render a bridge --output JSONL file as a readable transcript.
 *
 * Usage:
 *   node scripts/node/transcript.js meeting-events.jsonl
 *   node scripts/node/transcript.js meeting-events.jsonl --format markdown --output meeting.md
 */

import { readFileSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';

const SPOKEN_EVENTS = new Set(['user.message', 'transcript.final', 'voice.text']);

function speaker(event, botName) {
  if (event.event === 'voice.text') return botName;
  const value = event.speaker;
  if (value && typeof value === 'object') return String(value.name || value.id || 'Unknown');
  if (typeof value === 'string' && value.trim()) return value.trim();
  return 'Unknown';
}

function clock(timestamp) {
  if (typeof timestamp !== 'string') return '';
  const marker = timestamp.indexOf('T');
  if (marker === -1 || timestamp.length < marker + 9) return '';
  return timestamp.slice(marker + 1, marker + 9);
}

function line(event, botName, outputFormat) {
  const text = event.text;
  if (typeof text !== 'string' || !text.trim()) return '';
  const who = speaker(event, botName);
  const when = clock(event.timestamp);
  if (outputFormat === 'markdown') {
    return `- **${who}**${when ? ` ${when}` : ''}: ${text.trim()}`;
  }
  return `${when ? `${when} ` : ''}${who}: ${text.trim()}`;
}

export function render(events, outputFormat = 'text', botName = 'Bot') {
  const lines = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const name = event.event || event.type || '';
    if (!SPOKEN_EVENTS.has(name)) continue;
    const text = line(event, botName, outputFormat);
    if (text) lines.push(text);
  }
  if (outputFormat === 'markdown') {
    const body = lines.length ? lines.join('\n') : '_No spoken lines found._';
    return `# Meeting transcript\n\n${body}\n`;
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function usage() {
  console.error('Usage: node scripts/node/transcript.js <events.jsonl> [--format text|markdown] [--output <file>] [--bot-name <name>]');
  process.exit(2);
}

export function parseArgs(argv) {
  const args = { events: '', format: 'text', output: '', botName: 'Bot' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--format') args.format = argv[++i];
    else if (arg === '--output') args.output = argv[++i];
    else if (arg === '--bot-name') args.botName = argv[++i];
    else if (!arg.startsWith('--') && !args.events) args.events = arg;
    else usage();
  }
  if (!args.events) usage();
  if (!['text', 'markdown'].includes(args.format)) usage();
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let raw;
  try {
    raw = readFileSync(args.events, 'utf8');
  } catch (error) {
    console.error(`error: cannot read ${args.events}: ${error.message}`);
    process.exit(1);
  }

  const events = [];
  raw.split(/\r?\n/).forEach((text, index) => {
    if (!text.trim()) return;
    try {
      events.push(JSON.parse(text));
    } catch (error) {
      console.error(`warning: skipped malformed line ${index + 1}: ${error.message}`);
    }
  });

  const result = render(events, args.format, args.botName);
  if (args.output) {
    try {
      writeFileSync(args.output, result, 'utf8');
    } catch (error) {
      console.error(`error: cannot write ${args.output}: ${error.message}`);
      process.exit(1);
    }
  } else {
    process.stdout.write(result);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
