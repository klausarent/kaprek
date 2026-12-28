import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchClaude } from './launch-claude.mjs';
import { spawnParams } from './cmd-shim.mjs';
import { accountsPath } from '../accounts/config.mjs';
import { bindSessionAccount, hasSessionBinding, sessionAccount } from '../accounts/session.mjs';
import { writeQuota } from '../proxy/store.mjs';

let dataDir, logs, spawned;
const log = (l) => logs.push(l);
function fakeSpawn(exitCode = 0) {
  return (command, args, opts) => {
    spawned = { command, args, opts };
    const child = new EventEmitter();
    setImmediate(() => child.emit('exit', exitCode));
    return child;
  };
}
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-launch-'));
  logs = [];
  spawned = null;
  fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' }] }));
});

describe('kaprek claude', () => {
  it('starts claude with the chosen account, its args and the inherited terminal', async () => {
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 92, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
    const code = await launchClaude(['--session-id', '11111111-1111-4111-8111-111111111111'], { dataDir, loginOrg: 'demo-org-a', env: { PATH: '', CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, spawnFn: fakeSpawn(0), log });
    expect(code).toBe(0);
    expect(spawned.args).toEqual(['--session-id', '11111111-1111-4111-8111-111111111111']);
    expect(spawned.opts.stdio).toBe('inherit');
    expect(spawned.opts.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok2', KAPREK_ACCOUNT: 'konto2' });
    expect(logs.join('\n')).toMatch(/konto2/);
    expect(logs.join('\n')).not.toContain('tok2');
  });

  it('passes the exit code of claude through', async () => {
    expect(await launchClaude([], { dataDir, loginOrg: 'demo-org-a', env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(3), log })).toBe(3);
  });

  it('does not start when every account is full, and says until when', async () => {
    writeQuota(dataDir, { seenAt: 'x', windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
    const code = await launchClaude([], { dataDir, loginOrg: 'demo-org-a', env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(0), log });
    expect(code).toBe(4);
    expect(spawned).toBeNull();
    expect(logs.join('\n')).toMatch(/2999-01-01/);
  });
});

it.each([['--resume', 'unknown'], ['--resume'], ['-r'], ['--continue'], ['-c'], ['-runknown'], ['-cunknown'], ['-pc'], ['-pr', 'unknown'], ['-prunknown'],
  ['--from-pr', '12'], ['--teleport'], ['--cloud', 'demo task'], ['attach', '7c5dcf5d'], ['respawn', '7c5dcf5d']])('refuses an unbound or ambiguous continuation: %j', async (...args) => {
  const code = await launchClaude(args, { dataDir, loginOrg: 'demo-org-a', env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(), log });
  expect(code).toBe(5);
  expect(spawned).toBeNull();
});

it('resumes a known session on its original account after quotas change', async () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const opts = { dataDir, loginOrg: 'demo-org-a', env: { PATH: '', CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, spawnFn: fakeSpawn(), log };
  await launchClaude(['--session-id', id], opts);
  expect(spawned.opts.env.KAPREK_ACCOUNT).toBe('konto1');
  writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 90, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
  spawned = null;
  expect(await launchClaude(['--resume', id], opts)).toBe(0);
  expect(spawned.args).toEqual(['--resume', id]);
  expect(spawned.opts.env.KAPREK_ACCOUNT).toBe('konto1');
  writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
  spawned = null;
  expect(await launchClaude(['--resume', id], opts)).toBe(4);
  expect(spawned).toBeNull();
});

it.each([
  ['throws', () => { throw new Error('ENOENT'); }],
  ['reports an error', () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit('error', new Error('ENOENT')));
    return child;
  }],
])('takes back its own note, and no other, when claude does not start: spawn %s', async (_, spawnFn) => {
  const id = '66666666-6666-4666-8666-666666666666';
  const opts = { dataDir, loginOrg: 'demo-org-a', env: { PATH: '' }, envFile: null, spawnFn, log };
  expect(await launchClaude(['--session-id', id], opts)).toBe(1);
  expect(hasSessionBinding(dataDir, id)).toBe(false);
  expect(await launchClaude([], opts)).toBe(1);
  expect(fs.readdirSync(path.join(dataDir, 'account-sessions'))).toEqual([]);
  bindSessionAccount(dataDir, id, 'konto1', { kind: 'login', org: 'demo-org-a' });
  expect(await launchClaude(['--session-id', id], opts)).toBe(1);
  expect(await launchClaude(['--resume', id], opts)).toBe(1);
  expect(sessionAccount(dataDir, id)).toBe('konto1');
});

it('assigns a session ID before starting a new session and can resume it', async () => {
  const opts = { dataDir, loginOrg: 'demo-org-a', env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(), log };
  await launchClaude([], opts);
  expect(spawned.args[0]).toBe('--session-id');
  const id = spawned.args[1];
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(await launchClaude(['--resume', id], opts)).toBe(0);
});

it('starts on a prompt that only talks about flags', async () => {
  const opts = { dataDir, loginOrg: 'demo-org-a', env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(), log };
  expect(await launchClaude(['-p', 'erkläre bash -c ls'], opts)).toBe(0);
  expect(spawned.args.slice(-2)).toEqual(['-p', 'erkläre bash -c ls']);
  expect(await launchClaude(['-p', '--', '--from-pr'], opts)).toBe(0);
});

// PowerShell and cmd.exe hand the variable on as `Path`; session.env is a copy.
it.skipIf(process.platform !== 'win32')('finds claude.cmd on a search path spelled Path', async () => {
  const command = path.join(dataDir, 'claude.cmd');
  fs.writeFileSync(command, '');
  const opts = { dataDir, loginOrg: 'demo-org-a', env: { Path: dataDir }, envFile: null, spawnFn: fakeSpawn(), log };
  expect(await launchClaude(['-p', 'demo'], opts)).toBe(0);
  expect(spawned).toMatchObject({ command, opts: { shell: true } });
});

describe('through a .cmd that is no npm shim', () => {
  const id = '77777777-7777-4777-8777-777777777777';
  const opts = (command = 'C:\\demo\\claude.cmd') => ({ dataDir, loginOrg: 'demo-org-a', env: { PATH: '', KAPREK_CLAUDE_PATH: command }, envFile: null, spawnFn: fakeSpawn(), log });
  const quoted = (args) => spawnParams({ command: 'claude.cmd', useShell: true }, args).args;
  const unclear = [
    ['a switch in the prompt', ['-p', 'erkläre bitte --continue']],
    ['a short switch in the prompt', ['bash -c ls']],
    ['another session in the prompt', ['-p', 'weiter mit --resume demo-foreign']],
    ['a subcommand in one argument', ['attach 7c5dcf5d']],
    ['a quoted switch', ['-p', 'sag "--continue" dazu']],
    ['quotes inside a switch', ['--con"tin"ue']],
    ['quotes that swallow the end of the switches', ['"', '--', '"', '--resume', 'demo-foreign']],
    ['the same before an unnamed continuation', ['"', '--', '"', '--continue']],
    ['the same before a new id', ['"', '--', '"', '--session-id', id]],
    ['a second command', ['-p', 'Müller & Söhne']],
    ['a variable', ['-p', '100 %PATH% sicher']],
    ['an escape', ['-p', 'hoch^2']],
    ['a pipe', ['-p', 'a | b']],
    ['an input file', ['-p', 'a < b']],
    ['an output file', ['-p', 'a > b']],
    ['a delayed variable', ['-p', 'Achtung!']],
    ['a carriage return', ['-p', 'eins\rzwei']],
    ['a line break', ['-p', 'eins\nzwei']],
  ];
  it.each(unclear)('refuses %s and leaves no note', async (_, args) => {
    for (const command of ['C:\\demo\\claude.cmd', 'C:\\demo\\Claude.BAT']) expect(await launchClaude(args, opts(command))).toBe(5);
    expect(spawned).toBeNull();
    expect(fs.existsSync(path.join(dataDir, 'account-sessions'))).toBe(false);
    expect(logs.join('\n')).toMatch(/claude\.cmd läuft über cmd\.exe.*KAPREK_CLAUDE_PATH/);
  });

  it.each(unclear)('claude.exe gets %s as it is', async (_, args) => {
    expect(await launchClaude(args, opts('C:\\demo\\claude.exe'))).toBe(0);
    expect(spawned.args.slice(-args.length)).toEqual(args);
    expect(spawned.opts.shell).toBe(false);
  });

  it.each([
    ['blanks and umlauts', ['-p', 'Prüfe die Größe über Nacht']],
    ['plain quotes', ['-p', 'nenne "Äpfel" und \'Birnen\'']],
    ['words that only resemble a switch', ['-p', 'der Schalter continue, ein - Strich und attach']],
    ['switches of their own', ['--model', 'demo-model', '--verbose']],
    ['a session of its own', ['--session-id', id]],
  ])('starts on %s', async (_, args) => {
    expect(await launchClaude(args, opts())).toBe(0);
    expect(spawned.args.slice(-args.length)).toEqual(quoted(args));
    expect(spawned.opts.shell).toBe(true);
  });

  it('goes on with a noted session', async () => {
    bindSessionAccount(dataDir, id, 'konto1', { kind: 'login', org: 'demo-org-a' });
    expect(await launchClaude(['--resume', id, '-p', 'mach weiter'], opts())).toBe(0);
    expect(spawned.args).toEqual(['--resume', id, '-p', '"mach weiter"']);
  });

  it('hands everything on without accounts.json, except what cmd.exe cannot carry', async () => {
    fs.unlinkSync(accountsPath(dataDir));
    for (const [, args] of unclear) {
      const lost = args.some((a) => /[%\r\n]/.test(a));
      spawned = null;
      expect(await launchClaude(args, opts())).toBe(lost ? 1 : 0);
      if (lost) expect(spawned).toBeNull();
      else expect(spawned.args).toEqual(quoted(args));
    }
    expect(logs.join('\n')).toMatch(/KAPREK_CLAUDE_PATH/);
  });

  it.skipIf(process.platform !== 'win32')('an npm shim is started without cmd.exe, so every prompt goes', async () => {
    const command = path.join(dataDir, 'claude.cmd');
    const program = path.join(dataDir, 'claude.exe');
    fs.writeFileSync(program, '');
    fs.writeFileSync(command, ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '"%dp0%\\claude.exe"   %*', ''].join('\r\n'));
    expect(await launchClaude(['-p', '100 % & "mehr"'], opts(command))).toBe(0);
    expect(spawned).toMatchObject({ command: program, opts: { shell: false } });
    expect(spawned.args.slice(-2)).toEqual(['-p', '100 % & "mehr"']);
  });
});

it('goes on with a session of an org account on its token after a /login elsewhere, and says why it cannot without one', async () => {
  const id = '44444444-4444-4444-8444-444444444444';
  fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', org: 'aaaa1111', tokenEnv: 'CLAUDE_TOKEN_KONTO1' }] }));
  const opts = { dataDir, loginOrg: 'aaaa1111-0000', env: { PATH: '', CLAUDE_TOKEN_KONTO1: 'tok1' }, envFile: null, spawnFn: fakeSpawn(), log };
  await launchClaude(['--session-id', id], opts);
  expect(spawned.opts.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(await launchClaude(['--resume', id], { ...opts, loginOrg: 'bbbb2222-0000' })).toBe(0);
  expect(spawned.opts.env).toMatchObject({ KAPREK_ACCOUNT: 'konto1', CLAUDE_CODE_OAUTH_TOKEN: 'tok1' });
  spawned = null;
  logs = [];
  expect(await launchClaude(['--resume', id], { ...opts, loginOrg: 'bbbb2222-0000', env: { PATH: '' } })).toBe(5);
  expect(spawned).toBeNull();
  expect(logs.join('\n')).toMatch(/konto1.*CLAUDE_TOKEN_KONTO1/);
});

it('names the wrong entry in accounts.json that keeps a session from going on', async () => {
  const id = '55555555-5555-4555-8555-555555555555';
  bindSessionAccount(dataDir, id, 'konto2', { kind: 'token' });
  fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1' }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2', org: 'demo-wrong-value' }] }));
  expect(await launchClaude(['--resume', id], { dataDir, loginOrg: 'demo-org-a', env: { PATH: '', CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, spawnFn: fakeSpawn(), log })).toBe(5);
  expect(spawned).toBeNull();
  expect(logs.join('\n')).toMatch(/konto2.*entry 2 is left out because its org/);
  expect(logs.join('\n')).not.toMatch(/no longer|demo-wrong-value/);
});

it('refuses to resume when the original token is missing, even with a usable login', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 90, resetsAt: '2999-01-01T00:00:00Z' } } }, 'demo-host', 'konto1');
  await launchClaude(['--session-id', id], { dataDir, loginOrg: 'demo-org-a', env: { CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, spawnFn: fakeSpawn(), log });
  expect(spawned.opts.env.KAPREK_ACCOUNT).toBe('konto2');
  spawned = null;
  expect(await launchClaude(['--resume', id], { dataDir, loginOrg: 'demo-org-a', env: {}, envFile: null, spawnFn: fakeSpawn(), log })).toBe(5);
  expect(spawned).toBeNull();
});

describe('without accounts.json', () => {
  const id = '55555555-5555-4555-8555-555555555555';
  const at = (loginOrg) => ({ dataDir, loginOrg, env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(), log });
  const notes = () => path.join(dataDir, 'account-sessions');
  beforeEach(() => fs.unlinkSync(accountsPath(dataDir)));

  it.each(['aaaa1111-0000', null])('starts with its arguments as they are and notes nothing, organization %s', async (loginOrg) => {
    expect(await launchClaude(['-p', 'demo'], at(loginOrg))).toBe(0);
    expect(spawned.args).toEqual(['-p', 'demo']);
    expect(await launchClaude(['--session-id', id], at(loginOrg))).toBe(0);
    expect(spawned.args).toEqual(['--session-id', id]);
    expect(fs.existsSync(notes())).toBe(false);
  });

  it.each(['aaaa1111-0000', 'bbbb2222-0000', null])('resumes a session with an old konto1 note and one without, organization %s', async (loginOrg) => {
    bindSessionAccount(dataDir, id, 'konto1', { kind: 'login', org: 'aaaa1111-0000' });
    expect(await launchClaude(['--resume', id], at(loginOrg))).toBe(0);
    expect(spawned.args).toEqual(['--resume', id]);
    expect(await launchClaude(['--resume', 'demo-unnoted'], at(loginOrg))).toBe(0);
    expect(spawned.args).toEqual(['--resume', 'demo-unnoted']);
    expect(fs.readdirSync(notes())).toHaveLength(1);
  });

  it.each([['--continue'], ['-c'], ['-pc'], ['--resume'], ['-r'], ['--resume', id, '--fork-session'], ['--from-pr', '12'], ['--teleport'], ['--cloud', 'demo task'], ['attach', '7c5dcf5d'], ['respawn', '7c5dcf5d']])('hands on %j as it is', async (...args) => {
    expect(await launchClaude(args, at('aaaa1111-0000'))).toBe(0);
    expect(spawned.args).toEqual(args);
    expect(fs.existsSync(notes())).toBe(false);
  });

  it('still refuses an unnamed continuation when accounts.json is there but broken', async () => {
    fs.writeFileSync(accountsPath(dataDir), '{');
    expect(await launchClaude(['--continue'], at('aaaa1111-0000'))).toBe(5);
    expect(spawned).toBeNull();
  });

  it('does not resume a session of another account', async () => {
    bindSessionAccount(dataDir, id, 'konto2', { kind: 'token' });
    expect(await launchClaude(['--resume', id], at('aaaa1111-0000'))).toBe(5);
    expect(spawned).toBeNull();
  });
});

it('with accounts.json, an unknown organization still refuses a start on the /login', async () => {
  expect(await launchClaude([], { dataDir, loginOrg: null, env: { PATH: '' }, envFile: null, spawnFn: fakeSpawn(), log })).toBe(5);
  expect(spawned).toBeNull();
});
