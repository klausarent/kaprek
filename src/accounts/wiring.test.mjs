// The places that hand the data directory on to the account choice: the
// automatic council, the council route, the resume route, `kaprek council` and
// `kaprek resume`. Each test drives the real path. Only the binary at its end is replaced: a
// node script answers for the Claude CLI, and node itself, which rejects the
// arguments and exits, stands in for Windows Terminal. Without the data
// directory the CLI starts without an account and the tab without `kaprek
// claude`, and the test here fails.
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCouncil } from '../council/config.mjs';
import { PATHS, psQuote } from '../resume/launch.mjs';
import { withoutVars } from '../harness/turn-env.mjs';
import { startServer } from '../server/server.mjs';
import { TOKEN_HEADER } from '../server/token.mjs';
import { bindSessionAccount, sessionAccount } from './session.mjs';

const CLI_PATH = fileURLToPath(new URL('../../bin/cli.mjs', import.meta.url));
const SESSION = '22222222-2222-4222-8222-222222222222';
const PATHS_BEFORE = { ...PATHS };

let base;
let dataDir;
let started;

const dir = (name) => {
  const full = path.join(base, name);
  fs.mkdirSync(full, { recursive: true });
  return full;
};

/** Writes the stand-in CLI: it notes the account it was started on and agrees. */
function standInCli() {
  const bin = dir('bin');
  fs.writeFileSync(path.join(bin, 'stand-in.cjs'), `
const fs = require('node:fs');
const path = require('node:path');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.once('data', () => {
  fs.appendFileSync(path.join(__dirname, 'accounts.txt'), (process.env.KAPREK_ACCOUNT || 'none') + '\\n');
  say({ type: 'system', subtype: 'init', session_id: 'demo-peer', tools: [], model: 'demo' });
  say({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify({ verdict: 'agree', summary: 'sound', risks: [] }) }] } });
  say({ type: 'result', subtype: 'success', is_error: false, session_id: 'demo-peer', result: 'ok' });
  process.stdin.destroy();
});
`);
  const windows = process.platform === 'win32';
  const file = path.join(bin, windows ? 'claude.cmd' : 'claude');
  fs.writeFileSync(file, windows ? `@"${process.execPath}" "%~dp0stand-in.cjs"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/stand-in.cjs"\n`, { mode: 0o755 });
  return file;
}

/** The accounts the stand-in CLI was started on, one per start. */
const startedOn = () => fs.readFileSync(path.join(base, 'bin', 'accounts.txt'), 'utf8').trim().split('\n');

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-wiring-'));
  dataDir = dir('data');
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'demo-a', tokenEnv: 'DEMO_TOKEN_A' }] }));
  writeCouncil(dataDir, { level: 'plans', assignment: { lead: 'codex', thinker: 'codex', worker: 'codex', peer: ['claude-code'] } }, ['codex', 'claude-code']);
  vi.stubEnv('DEMO_TOKEN_A', 'demo-a');
  vi.stubEnv('KAPREK_ACCOUNT', '');
  vi.stubEnv('KAPREK_ACCOUNT_IDENTITY', '');
  vi.stubEnv('KAPREK_CLAUDE_PATH', standInCli());
});

afterEach(async () => {
  if (started) {
    await new Promise((resolve) => started.server.close(resolve));
    await started.closed;
    started = null;
  }
  Object.assign(PATHS, PATHS_BEFORE);
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Starts a server on directories of this test and returns a fetch for it. */
async function boot(opts = {}) {
  started = await startServer({ port: 0, rootDir: dir('projects'), resumeHome: dir('home'), dataDir, tmpRoot: dir('tmp'), ...opts });
  const { url, token } = started;
  return (route, body) =>
    fetch(`${url}${route}`, {
      headers: { 'x-app-request': '1', 'Content-Type': 'application/json', [TOKEN_HEADER]: token },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
}

test('the council route asks a Claude peer on an account from accounts.json', async () => {
  const request = await boot();
  const res = await request('/api/council/consult', { question: 'Is this sound?' });
  const { consultation } = await res.json();
  expect(consultation.answers).toMatchObject([{ peerId: 'claude-code', verdict: 'agree' }]);
  expect(startedOn()).toEqual(['demo-a']);
  expect(sessionAccount(dataDir, 'demo-peer')).toBe('demo-a');
});

test('the automatic council asks a Claude peer on an account from accounts.json', async () => {
  // The chat turn itself is a stand-in that writes the plan it was asked for.
  const harness = {
    startTurn: async (options) => {
      const plan = /\n\n {2}(.+\.md)\n/.exec(options.appendSystemPrompt)[1].trim();
      fs.mkdirSync(path.dirname(plan), { recursive: true });
      fs.writeFileSync(plan, '# Counter\n\n- [ ] First step\n');
      return { sessionId: 'demo-chat', costUsd: null, usage: null, stopReason: 'result', error: null };
    },
  };
  const request = await boot({ harness });
  const turn = await (await request('/api/chat/turn', { text: 'plan a line counter', mode: 'plan' })).text();
  const { consultationId } = turn.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6))).find((f) => f.type === 'council-started');
  await vi.waitFor(async () => {
    const { consultation } = await (await request(`/api/council/consultations/${consultationId}`)).json();
    expect(consultation).toMatchObject({ status: 'completed', result: { agreed: ['claude-code'] } });
  }, { timeout: 60_000, interval: 50 });
  expect(startedOn()).toEqual(['demo-a']);
  expect(sessionAccount(dataDir, 'demo-peer')).toBe('demo-a');
});

test('`kaprek council` asks a Claude peer on an account from accounts.json', async () => {
  const child = spawn(process.execPath, [CLI_PATH, 'council', 'Is this sound?', '--json'], {
    cwd: dir('work'),
    env: { ...process.env, KAPREK_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  expect(await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve))).toBe(0);
  expect(JSON.parse(stdout).agreed).toEqual(['claude-code']);
  expect(startedOn()).toEqual(['demo-a']);
  expect(sessionAccount(dataDir, 'demo-peer')).toBe('demo-a');
});

test('the resume route opens a session with a noted account through `kaprek claude`', async () => {
  Object.assign(PATHS, { wt: process.execPath, claude: 'claude.exe' });
  const line = { type: 'user', cwd: dir('work'), sessionId: SESSION, timestamp: '2026-08-28T06:00:00.000Z', message: { role: 'user', content: 'demo' } };
  fs.writeFileSync(path.join(dir('projects/-C--demo-proj'), `${SESSION}.jsonl`), `${JSON.stringify(line)}\n`);
  bindSessionAccount(dataDir, SESSION, 'demo-a', { kind: 'token' });
  const request = await boot();
  const res = await request('/api/resume', { engine: 'claude', id: SESSION });
  expect(await res.json()).toEqual({ ok: true, method: 'wt-tab' });
  expectAccountTab();
});

// Windows Terminal and claude.exe are looked up on the PATH: node under both
// names. Elsewhere there is no wt.exe to look up and no tab to open.
test.skipIf(process.platform !== 'win32')('`kaprek resume <key>` opens a session with a noted account through `kaprek claude`', async () => {
  const bin = path.join(base, 'bin');
  for (const name of ['wt.exe', 'claude.exe']) {
    try {
      fs.linkSync(process.execPath, path.join(bin, name));
    } catch {
      fs.copyFileSync(process.execPath, path.join(bin, name)); // another volume
    }
  }
  const home = dir('home');
  const line = { type: 'user', cwd: dir('work'), sessionId: SESSION, timestamp: '2026-08-28T06:00:00.000Z', message: { role: 'user', content: 'demo' } };
  fs.writeFileSync(path.join(dir('home/.claude/projects/-C--demo-proj'), `${SESSION}.jsonl`), `${JSON.stringify(line)}\n`);
  bindSessionAccount(dataDir, SESSION, 'demo-a', { kind: 'token' });
  const env = withoutVars(process.env, ['PATH', 'CLAUDE_CONFIG_DIR']);
  Object.assign(env, { PATH: [bin, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter), USERPROFILE: home, KAPREK_DATA_DIR: dataDir });
  const child = spawn(process.execPath, [CLI_PATH, 'resume', `claude:${SESSION}`, '--unfiltered'], { cwd: dir('work'), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
  expect({ code, output }).toEqual({ code: 0, output: expect.stringContaining('(wt-tab)') });
  expectAccountTab();
});

/** The one script a tab was opened with starts the session through `kaprek claude` on this data directory. */
function expectAccountTab() {
  const launchDir = path.join(dataDir, 'resume-cache', 'launch');
  const [script, ...more] = fs.readdirSync(launchDir).map((name) => fs.readFileSync(path.join(launchDir, name), 'utf8'));
  expect(more).toEqual([]);
  expect(script).toContain(`${psQuote(CLI_PATH)} 'claude' '--dangerously-skip-permissions' '--resume' '${SESSION}'`);
  expect(script).toContain(`$env:KAPREK_DATA_DIR = ${psQuote(dataDir)}`);
}
