import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DIR = join(__dirname, '..', 'ui-templates');

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[1].trim()) scripts.push(m[1]);
  }
  return scripts;
}

for (const name of ['voice-agent', 'orb', 'blank', 'code-diff', 'architecture-board']) {
  test(`ui-templates/${name}/index.html has valid JS, no external CDNs, no innerHTML, and viewport/lang`, () => {
    const html = readFileSync(join(UI_DIR, name, 'index.html'), 'utf8');
    assert.match(html, /<html\s+lang="en">/i);
    assert.match(html, /<meta\s+name="viewport"/i);
    assert.doesNotMatch(html, /https?:\/\/[^\s"'<>]+(\.js|\.css|fonts\.googleapis)/i);
    assert.doesNotMatch(html, /\.innerHTML\s*=/);

    const scripts = extractInlineScripts(html);
    assert.ok(scripts.length > 0);
    for (const src of scripts) {
      // Syntax check inline JS without executing it
      new Function(src);
    }
  });
}

test('voice-agent retains audio node refs and guards mediaDevices + JSON.parse', () => {
  const html = readFileSync(join(UI_DIR, 'voice-agent', 'index.html'), 'utf8');
  assert.match(html, /let micAudioCtx = null;/);
  assert.match(html, /let micProcessor = null;/);
  assert.match(html, /navigator\.mediaDevices\.getUserMedia/);
  assert.match(html, /try\s*\{\s*msg = JSON\.parse/);
});

test('code-diff and architecture-board poll relative state.json', () => {
  for (const name of ['code-diff', 'architecture-board']) {
    const html = readFileSync(join(UI_DIR, name, 'index.html'), 'utf8');
    assert.match(html, /fetch\('state\.json\?t='/);
    assert.doesNotMatch(html, /fetch\('\/state\.json/);
  }
});
