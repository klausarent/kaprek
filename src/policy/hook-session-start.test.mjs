import { test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openMissions } from '../missions/store.mjs';
import { openMemory } from '../memory/store.mjs';
import { accountsPath } from '../accounts/config.mjs';
import { hasSessionBinding, sessionAccount } from '../accounts/session.mjs';
import { launchClaude } from '../harness/launch-claude.mjs';
import { buildResumeStart, PATHS } from '../resume/launch.mjs';
import { writeQuota } from '../proxy/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.join(__dirname, 'hook-session-start.mjs');
const DATA_DIR_ENV = 'KAPREK_DATA_DIR';

let dataDir;
let cwd;
let memoryDir;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-hookstart-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-hookstart-cwd-'));
  memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-hookstart-mem-'));
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(memoryDir, { recursive: true, force: true });
});

function runHook(stdinPayload, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    // KAPREK_NO_AUTOSTART=1 always: without it a 'startup'/'resume' payload
    // below would make the hook actually spawn a detached kaprek server (see
    // src/server/ensure.mjs) — real processes have no place in this suite.
    // The call is still exercised (see the 'startup'/'resume' tests below),
    // just short-circuited before it can spawn anything; ensure.test.mjs
    // covers the spawn-or-not decision itself with a fake spawn.
    const env = { ...process.env, [DATA_DIR_ENV]: dataDir, KAPREK_NO_AUTOSTART: '1', KAPREK_ACCOUNT: undefined, KAPREK_ACCOUNT_IDENTITY: undefined, KAPREK_MEMORY_DIR: memoryDir, ...envOverrides };
    const child = spawn(process.execPath, [HOOK_PATH], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdinPayload);
  });
}

test('a session in a mission directory gets the mission as additionalContext, in the hook output shape', async () => {
  openMissions(dataDir).create({ title: 'Hook me', goal: 'prove the hook', cwd });
  const { code, stdout } = await runHook(JSON.stringify({ session_id: 's', transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source: 'startup' }));
  expect(code).toBe(0);
  const parsed = JSON.parse(stdout);
  expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart');
  expect(parsed.hookSpecificOutput.additionalContext).toContain('mission "Hook me"');
  expect(parsed.hookSpecificOutput.additionalContext).toContain('prove the hook');
});

test('a directory kaprek knows nothing about, no cwd, and malformed input all produce silence with exit 0', async () => {
  for (const payload of [JSON.stringify({ session_id: 's', cwd }), JSON.stringify({ session_id: 's' }), '{not json', '']) {
    const { code, stdout } = await runHook(payload);
    expect(code).toBe(0);
    expect(stdout).toBe('');
  }
});

test('SessionStart writes the shared context state after a non-empty context block, for hook-user-prompt.mjs to read', async () => {
  openMissions(dataDir).create({ title: 'Hook me', goal: 'prove the hook', cwd });
  const { code } = await runHook(JSON.stringify({ session_id: 'ctx-nonempty', transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source: 'startup' }));
  expect(code).toBe(0);
  const statePath = path.join(dataDir, 'context', 'ctx-nonempty.json');
  expect(fs.existsSync(statePath)).toBe(true);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  expect(state.cwd).toBe(cwd);
});

test('SessionStart writes the shared context state even when the context block was empty (unknown directory)', async () => {
  const { code, stdout } = await runHook(JSON.stringify({ session_id: 'ctx-empty', transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source: 'startup' }));
  expect(code).toBe(0);
  expect(stdout).toBe('');
  const statePath = path.join(dataDir, 'context', 'ctx-empty.json');
  expect(fs.existsSync(statePath)).toBe(true);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  expect(state.cwd).toBe(cwd);
});

test('SessionStart writes a start event to the session ledger', async () => {
  const { code } = await runHook(JSON.stringify({ session_id: 'ledger-1', transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source: 'startup' }));
  expect(code).toBe(0);
  const ledger = fs.readFileSync(path.join(dataDir, 'ledger', 'sessions.jsonl'), 'utf8');
  expect(ledger).toContain('"type":"start"');
  expect(ledger).toContain('"sessionId":"ledger-1"');
});

test('no cwd: no ledger event is written either (nothing to scope it to)', async () => {
  const { code } = await runHook(JSON.stringify({ session_id: 'ledger-2' }));
  expect(code).toBe(0);
  expect(fs.existsSync(path.join(dataDir, 'ledger', 'sessions.jsonl'))).toBe(false);
});

test('source startup/resume both exercise the autostart call (opted out here) without throwing or hanging; compact/clear/fork/missing all run fine too', async () => {
  for (const source of ['startup', 'resume', 'compact', 'clear', 'fork', undefined]) {
    const { code } = await runHook(JSON.stringify({ session_id: `s-${source}`, transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source }));
    expect(code).toBe(0);
  }
});

function writeMemoryFile(name, description) {
  fs.writeFileSync(
    path.join(memoryDir, name),
    `---\nname: ${name.replace(/\.md$/, '')}\ndescription: ${description}\nmetadata: \n  type: feedback\n---\n\nbody\n`,
    'utf8',
  );
}

test('source=startup runs the memory sync before building context — a memory file becomes a fact', async () => {
  openMemory(dataDir).addScope({ id: 'person:local' });
  writeMemoryFile('feedback_hooked.md', 'Learned through the SessionStart hook');

  const { code } = await runHook(JSON.stringify({ session_id: 's-sync', transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source: 'startup' }), {
    KAPREK_MEMORY_DIR: memoryDir,
  });
  expect(code).toBe(0);
  expect(fs.existsSync(path.join(dataDir, 'memory', 'sync-state.json'))).toBe(true);
  const facts = openMemory(dataDir).list({ scopeId: 'person:local' });
  expect(facts.some((fact) => fact.text === 'Learned through the SessionStart hook')).toBe(true);
});

test('source=compact does not run the memory sync', async () => {
  writeMemoryFile('feedback_skipped.md', 'Must not be synced on compact');
  const { code } = await runHook(JSON.stringify({ session_id: 's-compact', transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source: 'compact' }), {
    KAPREK_MEMORY_DIR: memoryDir,
  });
  expect(code).toBe(0);
  expect(fs.existsSync(path.join(dataDir, 'memory', 'sync-state.json'))).toBe(false);
});

// /clear and /branch: `kaprek claude` started the process, Claude Code gives
// the conversation a new ID, and only this hook hears of it.
async function accountSession({ accounts = [{ id: 'demo-a', tokenEnv: 'CLAUDE_TOKEN_DEMO_A' }, { id: 'demo-b', tokenEnv: 'CLAUDE_TOKEN_DEMO_B' }] } = {}) {
  if (accounts) fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts }));
  let env;
  const start = (args) => launchClaude(args, {
    dataDir, loginOrg: 'aaaa1111-0000', env: { CLAUDE_TOKEN_DEMO_A: 'tok-a', CLAUDE_TOKEN_DEMO_B: 'tok-b' }, envFile: null, log: () => {},
    spawnFn: (command, args, options) => {
      env = options.env;
      return { on: (event, done) => event === 'exit' && done(0) };
    },
  });
  expect(await start([])).toBe(0);
  return { start, env: () => env };
}
const sessionStart = (sessionId, source) => JSON.stringify({ session_id: sessionId, transcript_path: 'x', cwd, hook_event_name: 'SessionStart', source });

test.each(['clear', 'fork'])('source=%s notes the account for the new session ID, and both ways to resume stay on it', async (source) => {
  const session = await accountSession();
  expect(session.env().KAPREK_ACCOUNT).toBe('demo-a');
  const { code, stderr } = await runHook(sessionStart('demo-next', source), session.env());
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(sessionAccount(dataDir, 'demo-next')).toBe('demo-a');

  // demo-b has more room now: a new session would go there.
  writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 90, resetsAt: '2999-01-01T00:00:00Z' } } }, 'demo-host', 'demo-a');
  expect(await session.start([])).toBe(0);
  expect(session.env().KAPREK_ACCOUNT).toBe('demo-b');
  expect(await session.start(['--resume', 'demo-next'])).toBe(0);
  expect(session.env()).toMatchObject({ KAPREK_ACCOUNT: 'demo-a', CLAUDE_CODE_OAUTH_TOKEN: 'tok-a' });
  const { claude } = PATHS;
  PATHS.claude = 'claude.exe';
  try {
    const tab = buildResumeStart({ engine: 'claude', id: 'demo-next' }, { dataDir, env: {} });
    expect(tab.args.slice(1)).toEqual(['claude', '--dangerously-skip-permissions', '--resume', 'demo-next']);
  } finally {
    PATHS.claude = claude;
  }
});

test.each(['startup', 'resume', 'compact', undefined])('source=%s notes no account: the session is not known to be a follow-up', async (source) => {
  const session = await accountSession();
  expect((await runHook(sessionStart('demo-next', source), session.env())).code).toBe(0);
  expect(hasSessionBinding(dataDir, 'demo-next')).toBe(false);
});

test('without accounts.json, in a plain claude, or with an unreadable sign-in, /clear notes nothing and stays silent', async () => {
  const single = await accountSession({ accounts: null });
  expect(await runHook(sessionStart('demo-single', 'clear'), single.env())).toMatchObject({ code: 0, stdout: '', stderr: '' });
  const session = await accountSession();
  expect(await runHook(sessionStart('demo-plain', 'clear'))).toMatchObject({ code: 0, stdout: '', stderr: '' });
  expect(await runHook(sessionStart('demo-broken', 'clear'), { ...session.env(), KAPREK_ACCOUNT_IDENTITY: '{broken' })).toMatchObject({ code: 0, stdout: '', stderr: '' });
  for (const id of ['demo-single', 'demo-plain', 'demo-broken']) expect(hasSessionBinding(dataDir, id)).toBe(false);
});
