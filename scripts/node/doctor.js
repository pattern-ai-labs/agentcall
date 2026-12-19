#!/usr/bin/env node
/**
 * Environment diagnostics for the AgentCall skill (Node stdlib only).
 *
 * Prints a JSON report covering Node version, `ws` package availability,
 * config/API key presence, and skill version.
 */

import { existsSync, readFileSync, realpathSync } from 'fs';
import { homedir, platform } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CONFIG_PATH = join(homedir(), '.agentcall', 'config.json');

function skillVersion() {
  try {
    const p = resolve(__dirname, '..', '..', '.claude-plugin', 'plugin.json');
    return String(JSON.parse(readFileSync(p, 'utf8')).version || 'unknown');
  } catch {
    return 'unknown';
  }
}

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return { cfg: {}, error: '' };
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { cfg: {}, error: 'config.json is not a JSON object' };
    }
    return { cfg: parsed, error: '' };
  } catch (e) {
    return { cfg: {}, error: e.message };
  }
}

export function runDiagnostics() {
  const major = parseInt(process.versions.node.split('.')[0], 10);
  const nodeOk = Number.isInteger(major) && major >= 18;
  const wsInstalled = existsSync(join(__dirname, 'node_modules', 'ws'));
  const { cfg, error: cfgErr } = loadConfig();
  const envKey = Boolean((process.env.AGENTCALL_API_KEY || '').trim());
  const cfgKey = Boolean(String(cfg.api_key || '').trim());
  const apiUrl = (process.env.AGENTCALL_API_URL || cfg.api_url || 'https://api.agentcall.dev').replace(/\/+$/, '');

  const issues = [];
  if (!nodeOk) issues.push(`Node.js 18+ required (found ${process.versions.node})`);
  if (!wsInstalled) issues.push('Missing Node dependency: ws (npm install --prefix scripts/node)');
  if (cfgErr) issues.push(`Could not read ${CONFIG_PATH}: ${cfgErr}`);
  if (!envKey && !cfgKey) issues.push('API key not configured (set AGENTCALL_API_KEY or run scripts/node/register.js)');

  return {
    ok: issues.length === 0,
    runtime: 'node',
    node_version: process.versions.node,
    platform: platform(),
    skill_version: skillVersion(),
    dependencies: { ws: wsInstalled },
    config_path: CONFIG_PATH,
    config_exists: existsSync(CONFIG_PATH),
    api_key_configured: envKey || cfgKey,
    api_key_source: envKey ? 'env' : (cfgKey ? 'config' : 'none'),
    api_url: apiUrl,
    issues,
  };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(__filename);
if (isMain) {
  const strict = process.argv.includes('--strict');
  const report = runDiagnostics();
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exit(!strict || report.ok ? 0 : 1);
}
