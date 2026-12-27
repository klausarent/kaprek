import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { availablePeerIds, makeAskPeer } from './ask.mjs';
import { sessionAccount } from '../accounts/session.mjs';
import { writeQuota } from '../proxy/store.mjs';
import { registerPeerDriver } from '../harness/peers/driver.mjs';
import { GROK_MAX_PROMPT_BYTES } from '../harness/peers/grok.mjs';
import { getEngine } from '../harness/registry.mjs';

vi.mock('../harness/registry.mjs', () => ({ getEngine: vi.fn() }));

test('a peer stands in an empty scratch directory, and it is gone afterwards', async () => {
  let seenCwd = null;
  getEngine.mockReturnValue({
    startTurn: async ({ cwd, onEvent }) => {
      seenCwd = cwd;
      // Empty at the moment the peer starts: nothing to read, by construction.
      expect(fs.readdirSync(cwd)).toEqual([]);
      onEvent({ type: 'text', text: '{"verdict":"agree","summary":"ok"}' });
      return { stopReason: 'result' };
    },
  });
  const answer = await makeAskPeer({})('claude-code', 'sound?', {});
  expect(answer).toContain('agree');
  expect(seenCwd).toContain('kaprek-council-');
  expect(fs.existsSync(seenCwd)).toBe(false);
});

describe('with accounts.json', () => {
  let dataDir;
  const quota = (id, usedPercent) => writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent, resetsAt: '2999-01-01T00:00:00Z' } } }, 'demo-host', id);
  const engine = (seen) => getEngine.mockReturnValue({
    startTurn: async (options) => {
      seen.push(options);
      options.onEvent({ type: 'text', text: 'ok' });
      return { sessionId: 'demo-review', stopReason: 'result' };
    },
  });

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-ask-'));
    fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'demo-a', tokenEnv: 'CLAUDE_TOKEN_DEMO_A' }, { id: 'demo-b', tokenEnv: 'CLAUDE_TOKEN_DEMO_B' }] }));
    vi.stubEnv('CLAUDE_TOKEN_DEMO_A', 'tok-a');
    vi.stubEnv('CLAUDE_TOKEN_DEMO_B', 'tok-b');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'inherited');
    quota('demo-a', 95);
    quota('demo-b', 10);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('a Claude peer runs on the one picked account and sees no other token', async () => {
    const seen = [];
    engine(seen);
    await makeAskPeer({ dataDir })('claude-code', 'sound?', {});
    expect(seen[0].env).toMatchObject({ KAPREK_ACCOUNT: 'demo-b', CLAUDE_CODE_OAUTH_TOKEN: 'tok-b' });
    expect(seen[0].env).not.toHaveProperty('CLAUDE_TOKEN_DEMO_A');
    expect(seen[0].env).not.toHaveProperty('CLAUDE_TOKEN_DEMO_B');
    expect(sessionAccount(dataDir, 'demo-review')).toBe('demo-b');
  });

  test('with every account full, a Claude peer is not started on whatever is inherited', async () => {
    const seen = [];
    engine(seen);
    quota('demo-a', 100);
    quota('demo-b', 100);
    await expect(makeAskPeer({ dataDir })('claude-code', 'sound?', {})).rejects.toThrow(/no Claude account has room/);
    expect(seen).toHaveLength(0);
  });

  test('codex is told which token variables its CLI must not inherit', async () => {
    const seen = [];
    engine(seen);
    await makeAskPeer({ dataDir })('codex', 'sound?', {});
    expect(seen[0].tokenVars).toEqual(['CLAUDE_TOKEN_DEMO_A', 'CLAUDE_TOKEN_DEMO_B']);
    expect(seen[0]).not.toHaveProperty('env');
  });

  test('a peer driver such as grok is told the same', async () => {
    let seen;
    registerPeerDriver({ id: 'demo-peer', runTurn: async (options) => ((seen = options), { message: 'ok' }) });
    await makeAskPeer({ dataDir })('demo-peer', 'sound?', {});
    expect(seen.tokenVars).toEqual(['CLAUDE_TOKEN_DEMO_A', 'CLAUDE_TOKEN_DEMO_B']);
  });
});

test('the engines kaprek knows about are always offerable as peers', () => {
  const ids = availablePeerIds({ engineIds: ['claude-code', 'codex'] });
  expect(ids).toContain('claude-code');
  expect(ids).toContain('codex');
});

test('a peer driver only shows up when it says it is installed', () => {
  // grok resolves a bare command name when nothing is on PATH, which its own
  // available() reports as "probably there"; with a bogus absolute override
  // it must say no.
  const missing = availablePeerIds({ engineIds: [], env: { KAPREK_GROK_PATH: 'C:\\definitely\\not\\here\\grok.exe', PATH: '' } });
  expect(missing).not.toContain('grok');
});

test('nothing is listed twice', () => {
  const ids = availablePeerIds({ engineIds: ['codex', 'codex'] });
  expect(ids.filter((id) => id === 'codex')).toHaveLength(1);
});

describe('prompt limits per peer', () => {
  test('the askPeer function knows which peer cannot take a big package', () => {
    const askPeer = makeAskPeer({ timeoutMs: 1_000 });
    expect(typeof askPeer.promptLimit).toBe('function');
    expect(askPeer.promptLimit('grok')).toBe(GROK_MAX_PROMPT_BYTES);
    expect(askPeer.promptLimit('codex')).toBeNull();
    expect(askPeer.promptLimit('claude-code')).toBeNull();
  });
});
