import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAccountsCommand } from './accounts.mjs';
import { accountsPath } from '../accounts/config.mjs';
import { writeQuota } from '../proxy/store.mjs';

let dataDir, lines;
const log = (l) => lines.push(l);
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-acccli-'));
  lines = [];
  fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', label: 'Haupt', tokenEnv: null }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' }] }));
});

describe('kaprek accounts', () => {
  it('lists every account with its windows and marks the next pick', async () => {
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 42, resetsAt: null }, '7d': { usedPercent: 7, resetsAt: null } } }, 'h', 'konto1');
    const code = await runAccountsCommand([], { dataDir, env: {}, envFile: null, log });
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toMatch(/konto1.*Haupt.*42 %.*7 %/);
    expect(text).toMatch(/konto2.*kein Token \(CLAUDE_TOKEN_KONTO2\)/);
    expect(text).toMatch(/Nächste Session: konto1/);
  });

  it('pick --json names the account and the token variable, never the token', async () => {
    // konto1 over the 5h threshold, konto2 never measured: the unmeasured one goes first.
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 95, resetsAt: null } } }, 'h', 'konto1');
    const code = await runAccountsCommand(['pick', '--json'], { dataDir, env: { CLAUDE_TOKEN_KONTO2: 'sk-ant-oat01-SECRET' }, envFile: null, log });
    expect(code).toBe(0);
    const out = JSON.parse(lines.join(''));
    expect(out).toMatchObject({ id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2', exhausted: false });
    expect(lines.join('')).not.toContain('SECRET');
  });

  it('pick --json exits 4 when every account is full', async () => {
    writeQuota(dataDir, { seenAt: 'x', windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
    const code = await runAccountsCommand(['pick', '--json'], { dataDir, env: {}, envFile: null, log });
    expect(code).toBe(4);
    expect(JSON.parse(lines.join(''))).toMatchObject({ id: null, exhausted: true, retryAt: '2999-01-01T00:00:00.000Z' });
  });

  it('pick --probe --json measures stale accounts first and says so', async () => {
    writeQuota(dataDir, { seenAt: new Date(Date.now() - 3 * 3600_000).toISOString(), windows: { '5h': { usedPercent: 10, resetsAt: null } } }, 'h', 'konto1');
    const probeFn = () => ({ seenAt: new Date().toISOString(), status: 'rejected', windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } }, source: 'probe' });
    const code = await runAccountsCommand(['pick', '--probe', '--json'], { dataDir, env: {}, envFile: null, log, probeFn });
    expect(code).toBe(4);
    expect(JSON.parse(lines.join(''))).toMatchObject({ id: null, exhausted: true, probed: [{ id: 'konto1', result: 'ok' }] });
  });

  it('marks old readings and rejects unknown flags', async () => {
    writeQuota(dataDir, { seenAt: new Date(Date.now() - 3 * 3600_000).toISOString(), windows: { '5h': { usedPercent: 10, resetsAt: null } } }, 'h', 'konto1');
    await runAccountsCommand([], { dataDir, env: {}, envFile: null, log });
    expect(lines.join('\n')).toMatch(/konto1.*Stand .*\(alt\)/);
    lines = [];
    expect(await runAccountsCommand(['pick', '--jsn'], { dataDir, env: {}, envFile: null, log })).toBe(1);
  });
});

describe('an accounts.json that cannot be used', () => {
  const opts = () => ({ dataDir, env: {}, envFile: null, loginOrg: 'aaaa1111-0000', log, probeFn: () => { throw new Error('must not probe'); } });
  it.each(['{broken', '{"accounts":[]}'])('%s: names no account and does not offer the /login instead', async (text) => {
    fs.writeFileSync(accountsPath(dataDir), text);
    expect(await runAccountsCommand(['pick', '--json', '--probe'], opts())).toBe(5);
    expect(JSON.parse(lines.join(''))).toMatchObject({ id: null, tokenEnv: null, exhausted: false, reason: expect.stringMatching(/accounts\.json/), probed: [] });
    lines = [];
    expect(await runAccountsCommand(['--probe'], opts())).toBe(0);
    expect(lines.join('\n')).toContain(accountsPath(dataDir));
    expect(lines.join('\n')).not.toMatch(/konto1|Kein accounts\.json|Nächste Session/);
  });

  it('a missing one still means the /login', async () => {
    fs.unlinkSync(accountsPath(dataDir));
    expect(await runAccountsCommand(['pick', '--json'], opts())).toBe(0);
    expect(JSON.parse(lines.join(''))).toMatchObject({ id: 'konto1', tokenEnv: null });
  });
});

describe('an account accounts.json names but kaprek leaves out', () => {
  const opts = () => ({ dataDir, env: {}, envFile: null, loginOrg: null, log });
  const list = async (accounts) => {
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts }));
    lines = [];
    expect(await runAccountsCommand([], opts())).toBe(0);
    return lines.join('\n');
  };

  it('is listed with the reason when its org is misspelled', async () => {
    const text = await list([{ id: 'konto1', tokenEnv: null }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2', org: '0a1b2c3x' }]);
    expect(text).toMatch(/^Weggelassen: konto2 – org muss .*Organisations-ID/m);
    expect(text).toMatch(/^Nächste Session: konto1/m);
  });

  it('is listed too when no account is left', async () => {
    const text = await list([{ id: 'konto2', tokenEnv: null, org: '0a1b2c3x' }]);
    expect(text).toMatch(/^Weggelassen: konto2 – org muss/m);
    expect(text).toMatch(/nennt kein gültiges Konto/);
  });

  it('has a reason for every other mistake, and what stood in the wrong place is not printed', async () => {
    const text = await list([{ id: 'konto1' }, { id: 'konto1' }, { id: 'con' }, { id: 'Konto 2 SECRET' }, { id: 'konto3', tokenEnv: 'sk-ant-oat01-SECRET' }]);
    expect(text.split('\n').filter((l) => l.startsWith('Weggelassen'))).toEqual([
      expect.stringMatching(/^Weggelassen: konto1 – id gibt es/),
      expect.stringMatching(/^Weggelassen: con – id ist ein Gerätename/),
      expect.stringMatching(/^Weggelassen: Eintrag 4 – id fehlt oder ist ungültig/),
      expect.stringMatching(/^Weggelassen: konto3 – tokenEnv muss/),
    ]);
    expect(text).not.toContain('SECRET');
  });
});

describe('pick --json reports how this machine reaches the account', () => {
  it('tokenEnv is null when the account is this machine\'s /login', async () => {
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: 'CLAUDE_TOKEN_KONTO1', org: '0a1b2c3d' }] }));
    await runAccountsCommand(['pick', '--json'], { dataDir, env: {}, envFile: null, log, loginOrg: '0a1b2c3d-0000' });
    expect(JSON.parse(lines.join(''))).toMatchObject({ id: 'konto1', tokenEnv: null });
  });
});

it('lists the local /login of an org-bound token account as /login, not as a missing token', async () => {
  fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: 'CLAUDE_TOKEN_KONTO1', org: '0a1b2c3d' }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2', org: '9f8e7d6c' }] }));
  await runAccountsCommand([], { dataDir, env: {}, envFile: null, log, loginOrg: '0a1b2c3d-0000' });
  const text = lines.join('\n');
  expect(text).toMatch(/konto1.*\/login/);
  expect(text).toMatch(/konto2.*kein Token \(CLAUDE_TOKEN_KONTO2\)/);
});

describe('kaprek accounts exec', () => {
  it('hands command, args and --probe to the runner and returns its exit code', async () => {
    let call;
    const execFn = async (command, args, opts) => ((call = { command, args, opts }), 7);
    const code = await runAccountsCommand(['exec', '--probe', '--', 'node', 'agent.js', '--flag'], { dataDir, env: {}, envFile: null, log, execFn });
    expect(code).toBe(7);
    expect(call).toMatchObject({ command: 'node', args: ['agent.js', '--flag'], opts: { dataDir, probe: true } });
    expect(lines).toEqual([]);
  });

  it('--data-dir= overrides the data dir (Paperclip drops KAPREK_DATA_DIR from the agent env)', async () => {
    let call;
    const execFn = async (command, args, opts) => ((call = opts), 0);
    await runAccountsCommand(['exec', '--data-dir=C:/x/.kaprek', '--', 'node'], { dataDir, env: {}, envFile: null, log, execFn });
    expect(call).toMatchObject({ dataDir: 'C:/x/.kaprek', probe: false });
  });

  it('without a command, or with an unknown flag, prints usage to stderr, never to stdout', async () => {
    const errors = [];
    const execFn = async () => 0;
    expect(await runAccountsCommand(['exec', '--probe'], { dataDir, env: {}, envFile: null, log, execFn, errorLog: (l) => errors.push(l) })).toBe(1);
    expect(await runAccountsCommand(['exec', '--json', '--', 'node'], { dataDir, env: {}, envFile: null, log, execFn, errorLog: (l) => errors.push(l) })).toBe(1);
    expect(lines).toEqual([]);
    expect(errors.join('\n')).toMatch(/accounts exec/);
    // The help must not promise a start on the /login: exec refuses instead.
    expect(errors.join('\n')).toMatch(/starts nothing when every account is full \(exit 4\)[\s\S]*\(exit 5\)/);
  });
});

describe('a rejected account in the list', () => {
  it('is marked', async () => {
    writeQuota(dataDir, { seenAt: new Date().toISOString(), status: 'rejected', windows: {} }, 'h', 'konto1');
    await runAccountsCommand([], { dataDir, env: {}, envFile: null, log });
    expect(lines.find((l) => l.startsWith('konto1'))).toMatch(/abgelehnt/);
  });
});
