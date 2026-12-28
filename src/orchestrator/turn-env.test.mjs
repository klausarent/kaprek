// No silent API billing: a turn's CLI process must not see an API key, on any
// way a turn can start. Uses the real runTurn(), the real trigger runner and
// the real Claude Code harness. Only the binary is replaced, by a node process
// that writes down the credential variables it was started with.
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTurn } from './run.mjs';
import { startTurn } from '../harness/claude-code.mjs';
import { openTriggers } from '../triggers/registry.mjs';
import { createTriggerRunner } from '../triggers/runner.mjs';
import { turnEnv, withoutVars } from '../harness/turn-env.mjs';

const REPORT_ENV = `
const fs = require('node:fs');
const names = Object.keys(process.env).filter((n) => /^(ANTHROPIC_(API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN|DEMO_TOKEN_\\w+|KAPREK_ACCOUNT)$/i.test(n)).sort();
fs.appendFileSync(process.argv[1], JSON.stringify(names) + '\\n');
fs.appendFileSync(process.argv[1] + '.token', String(process.env.CLAUDE_CODE_OAUTH_TOKEN) + '\\n');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', session_id: 'demo-session', tools: [], model: 'demo' });
say({ type: 'result', subtype: 'success', is_error: false, session_id: 'demo-session', result: 'ok' });
`;

let dataDir;
let report;
let harness;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-turn-env-'));
  report = path.join(dataDir, 'seen-by-the-cli.jsonl');
  harness = {
    startTurn: (options) =>
      startTurn({
        ...options,
        // Same options as the real spawn, `env` included or absent. Only the
        // directory differs: Windows cannot remove dataDir while the stand-in,
        // which may outlive the turn for a moment, runs in it.
        spawnFn: (_command, _args, spawnOptions) => nodeSpawn(process.execPath, ['-e', REPORT_ENV, report], { ...spawnOptions, cwd: os.tmpdir(), shell: false }),
      }),
  };
  vi.stubEnv('ANTHROPIC_API_KEY', 'demo-key');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'demo-bearer');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'demo-subscription');
  // What a kaprek session around the test run hands down.
  for (const name of ['KAPREK_ACCOUNT', 'KAPREK_ACCOUNT_IDENTITY']) vi.stubEnv(name, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** The token itself, one per start: the stand-in's own demo values, never a real one. */
const tokens = () => fs.readFileSync(`${report}.token`, 'utf8').trim().split('\n');
const seen = () => fs.readFileSync(report, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

test('a chat turn without accounts.json starts the CLI without an API key and keeps the subscription token', async () => {
  const result = await runTurn({ dataDir, text: 'demo', harness, harnessName: 'claude-code', cwd: dataDir });
  expect(result.error ?? null).toBeNull();
  expect(seen()).toEqual([['CLAUDE_CODE_OAUTH_TOKEN']]);
  expect(tokens()).toEqual(['demo-subscription']);
});

test('a trigger turn without accounts.json starts the CLI without an API key', async () => {
  const triggers = openTriggers(dataDir, { knownAppIds: new Set(), log: () => {} });
  triggers.upsert({ id: 'saved-1', type: 'saved-prompt', config: {}, promptTemplate: 'Write the report.', appScope: [], enabled: true });
  const runner = createTriggerRunner({ dataDir, triggers, runTurn, harness, harnessName: 'claude-code', cwd: dataDir, now: () => Date.now(), log: () => {}, resolveToolApp: () => null });
  await runner.fireTrigger('saved-1', { cause: { origin: 'user' } });
  expect(seen()).toEqual([['CLAUDE_CODE_OAUTH_TOKEN']]);
});

test('with accounts.json a turn carries only the token of its own account', async () => {
  vi.stubEnv('DEMO_TOKEN_A', 'demo-a');
  vi.stubEnv('DEMO_TOKEN_B', 'demo-b');
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'demo-a', tokenEnv: 'DEMO_TOKEN_A' }, { id: 'demo-b', tokenEnv: 'DEMO_TOKEN_B' }] }));
  await runTurn({ dataDir, text: 'demo', harness, harnessName: 'claude-code', cwd: dataDir });
  expect(seen()).toEqual([['CLAUDE_CODE_OAUTH_TOKEN', 'KAPREK_ACCOUNT']]);
  expect(tokens()).toEqual(['demo-a']);
});

test('Windows ignores case in variable names, other systems do not', () => {
  const env = { Anthropic_Api_Key: 'demo', PATH: 'p' };
  expect(turnEnv(env, 'win32')).toEqual({ PATH: 'p' });
  expect(turnEnv(env, 'linux')).toEqual(env);
  expect(env.Anthropic_Api_Key).toBe('demo');
  expect(withoutVars({ Demo_Token: 'x' }, ['DEMO_TOKEN'], 'win32')).toEqual({});
});
