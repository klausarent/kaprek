import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanLine, scanHead, quotaRecorder, execWithAccount } from './account-exec.mjs';
import { resolveCommand, spawnParams } from './cmd-shim.mjs';
import { accountsPath } from '../accounts/config.mjs';
import { bindSessionAccount, hasSessionBinding, sessionAccount } from '../accounts/session.mjs';
import { writeQuota, readQuotas } from '../proxy/store.mjs';

// claude-agent-acp's wire shapes (acp-agent.js 0.73, session-failure-extension.js)
const rateInfo = (status = 'allowed', u5 = 0.42, u7 = 0.7) => ({
  status,
  unifiedWindows: { five_hour: { utilization: u5, resetsAt: 1793000000 }, seven_day: { utilization: u7, resetsAt: 1793400000 } },
});
const usageUpdate = (info) =>
  JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'usage_update', used: 10, size: 200000, _meta: { '_claude/rateLimit': info } } } });
const failure = (category, actions, title = 'You have hit your limit') =>
  JSON.stringify({ jsonrpc: '2.0', id: 7, result: { stopReason: 'end_turn', _meta: { jetbrains: { air: { version: 1, sessionFailure: { id: 'x', revision: 1, category, severity: 'error', title, actions } } } } } });

describe('scanLine', () => {
  it('reads the windows claude-agent-acp forwards with a usage update', () => {
    expect(scanLine(usageUpdate(rateInfo()))).toEqual([{ type: 'rate', info: rateInfo() }]);
  });
  it('a limit failure without actions is the account\'s quota', () => {
    expect(scanLine(failure('limit', []))).toEqual([{ type: 'limit', title: 'You have hit your limit' }]);
  });
  it('a session budget, a context limit or a 429 is not the account\'s quota', () => {
    expect(scanLine(failure('limit', ['new_session']))).toEqual([]);
    expect(scanLine(failure('limit', ['retry']))).toEqual([]);
  });
  it('an access failure is an auth error', () => {
    expect(scanLine(failure('access', ['login'], 'Sign in'))).toEqual([{ type: 'auth', title: 'Sign in' }]);
  });
  it('ignores everything else, including model prose that mentions the markers', () => {
    expect(scanLine('{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk"}}}')).toEqual([]);
    expect(scanLine('not json but says sessionFailure and _claude/rateLimit')).toEqual([]);
    expect(scanLine(JSON.stringify({ params: { text: 'sessionFailure' } }))).toEqual([]);
  });
});

describe('scanHead', () => {
  it('reads id, method and params.sessionId from a cut-off line, nothing nested deeper', () => {
    const f = scanHead('{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"meta":{"sessionId":"x"},"sessionId":"demo-own","prompt":[{"text":"cut');
    expect(Object.fromEntries(f.fields)).toMatchObject({ id: 3, method: 'session/prompt', 'params.sessionId': 'demo-own' });
    expect(f.paramsComplete).toBe(false);
    expect(f.duplicate).toBe(false);
  });
  it('a value cut off at the end does not count; a repeated key is marked', () => {
    expect(scanHead('{"id":3,"method":"session/pro').fields.has('method')).toBe(false);
    expect(scanHead('{"id":12').fields.has('id')).toBe(false);
    expect(scanHead('{"method":"a","method":"session/load","params":{').duplicate).toBe(true);
  });
});

describe('quotaRecorder', () => {
  let written, t;
  const write = (dir, snap, host, id) => written.push({ id, ...snap });
  beforeEach(() => {
    written = [];
    t = 1_000_000;
  });
  const rec = (read = () => new Map()) => quotaRecorder({ dataDir: 'd', accountId: 'konto2', now: () => t, write, read });

  it('files the first reading at once, later ones at most every 15 s, the last one on flush', () => {
    const r = rec();
    r.event({ type: 'rate', info: rateInfo('allowed', 0.1) });
    t += 5_000;
    r.event({ type: 'rate', info: rateInfo('allowed', 0.2) });
    expect(written.map((w) => w.windows['5h'].usedPercent)).toEqual([10]);
    r.flush();
    expect(written.map((w) => w.windows['5h'].usedPercent)).toEqual([10, 20]);
    expect(written[1]).toMatchObject({ id: 'konto2', source: 'exec', status: 'allowed' });
  });

  it('a limit failure files the account as rejected with the last windows it saw, and flush does not undo it', () => {
    const r = rec();
    r.event({ type: 'rate', info: rateInfo('allowed_warning', 0.97) });
    t += 1_000;
    r.event({ type: 'rate', info: rateInfo('allowed_warning', 0.98) });
    r.event({ type: 'limit', title: 'x' });
    r.flush();
    expect(written.at(-1)).toMatchObject({ status: 'rejected', source: 'exec', windows: { '5h': { usedPercent: 98 } } });
    expect(written).toHaveLength(2);
  });

  it('without a reading of its own, a limit failure keeps the windows already on file', () => {
    const r = rec(() => new Map([['konto2', { windows: { '7d': { usedPercent: 93, resetsAt: '2999-01-01T00:00:00Z' } } }]]));
    r.event({ type: 'limit', title: 'x' });
    expect(written[0]).toMatchObject({ status: 'rejected', windows: { '7d': { usedPercent: 93 } } });
  });

  it('a rejected reading is filed at once; an auth failure as auth-error', () => {
    const r = rec();
    r.event({ type: 'rate', info: rateInfo('rejected', 1, 0.5) });
    r.event({ type: 'auth', title: 'Sign in' });
    expect(written.map((w) => w.status)).toEqual(['rejected', 'auth-error']);
    expect(written[1]).toMatchObject({ authError: true });
  });
});

describe('kaprek accounts exec', () => {
  let dataDir, spawned, logs, stdin, stdout, out;
  const log = (l) => logs.push(l);
  function fakeSpawn(script) {
    return (command, args, opts) => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = (sig) => {
        child.killedWith = sig;
        child.stdout.end();
        setImmediate(() => child.emit('close', null, sig));
      };
      spawned = { command, args, opts, child, input: '' };
      child.stdin.on('data', (c) => (spawned.input += c));
      setImmediate(() => script(child));
      return child;
    };
  }
  const finish = (child, code = 0) => {
    child.stdout.end();
    setImmediate(() => child.emit('close', code, null));
  };
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-exec-'));
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: 'CLAUDE_TOKEN_KONTO1' }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' }] }));
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 95, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 20, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto2');
    logs = [];
    spawned = undefined;
    stdin = new PassThrough();
    stdout = new PassThrough();
    out = '';
    stdout.on('data', (c) => (out += c));
  });
  const env = { PATH: 'p', CLAUDE_TOKEN_KONTO1: 'tok1', CLAUDE_TOKEN_KONTO2: 'tok2', ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'auth', CLAUDE_CODE_OAUTH_TOKEN: 'inherited' };
  const run = (script, extra = {}) =>
    execWithAccount('node', ['agent.js', '--x'], { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn(script), stdin, stdout, log, parentPid: null, ...extra });

  it.each([['--resume', 'unknown'], ['--continue'], ['-r'], ['--fork-session'], ['-pc'], ['-pr', 'unknown'],
    ['--from-pr', '12'], ['--teleport'], ['--cloud', 'demo task'], ['attach', '7c5dcf5d'], ['respawn', '7c5dcf5d']])('refuses unsafe CLI continuation %j before spawning', async (...args) => {
    const code = await execWithAccount('claude', args, { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn((c) => finish(c)), stdin, stdout, log, parentPid: null });
    expect(code).toBe(5);
    expect(spawned).toBeUndefined();
  });

  it('uses the saved account for a CLI resume even when another account has more room', async () => {
    bindSessionAccount(dataDir, 'demo-existing', 'konto1');
    expect(await execWithAccount('claude', ['--resume=demo-existing'], { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn((c) => finish(c)), stdin, stdout, log, parentPid: null })).toBe(0);
    expect(spawned.opts.env.KAPREK_ACCOUNT).toBe('konto1');
  });

  it('refuses opaque shell commands before they can bypass resume parsing', async () => {
    expect(await execWithAccount('powershell.exe', ['-Command', 'claude --resume unknown'], { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn((c) => finish(c)), stdin, stdout, log, parentPid: null })).toBe(5);
    expect(spawned).toBeUndefined();
  });

  it.each(['-pe', '-ep', '-eprocess.exit()', '--eval=process.exit()', '--import'])('refuses opaque Node evaluation %s', async (flag) => {
    expect(await execWithAccount('node', [flag, 'demo-code'], { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn((c) => finish(c)), stdin, stdout, log, parentPid: null })).toBe(5);
    expect(spawned).toBeUndefined();
  });

  // None of these words is about continuing a session: the name of the shell is
  // all there is to see.
  it.each([
    ['cmd', ['/c', 'demo-agent']],
    ['powershell', ['-File', 'demo-agent.ps1']],
    ['pwsh.exe', ['-File', 'demo-agent.ps1']],
    ['/bin/sh', ['-c', 'exec demo-agent']],
    ['C:\\Program Files\\Git\\bin\\BASH.EXE', ['-c', 'exec demo-agent']],
    ['dash', ['-c', 'exec demo-agent']],
    ['zsh', ['-c', 'exec demo-agent']],
    ['fish', ['-c', 'exec demo-agent']],
    ['wsl', ['demo-agent']],
  ])('refuses the shell %s %j, whatever it is asked to run', async (command, args) => {
    expect(await start(command, args)).toBe(5);
    expect(spawned).toBeUndefined();
    expect(logs.join('\n')).toMatch(/undurchsichtiger Shell-Aufruf/);
  });

  const start = (command, args) => execWithAccount(command, args, { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn((c) => finish(c)), stdin, stdout, log, parentPid: null });

  it.each([
    ['claude', ['-p', 'erkläre bash -c ls und claude --resume demo weiter']],
    ['node', ['cli.js', '-p', 'x']],
    ['node', ['--no-warnings', '--max-old-space-size=4096', 'cli.js', '-p', 'bash -c ls']],
    ['node', ['--enable-source-maps', 'cli.js', '--print']],
  ])('starts %s %j: words in a prompt and flags after the script are not kaprek\'s business', async (command, args) => {
    expect(await start(command, args)).toBe(0);
    expect(spawned).toMatchObject({ command, args });
  });

  it.each([
    ['node', ['--no-warnings', '-p', 'demo-code']],
    ['node', ['--title', 'x', '-e', 'demo-code']],
    ['node', ['--import', './hook.mjs', 'cli.js']],
    ['npx.cmd', ['claude', '-p', 'claude --resume demo weiter']],
    ['some-wrapper', ['claude --resume demo weiter']],
    ['claude.cmd', ['attach 7c5dcf5d']],
    ['claude.cmd', ['-p', 'demo -pc']],
    ['claude.cmd', ['-p', 'demo -rdemo-session']],
    ['claude.cmd', ['--con"tin"ue']],
  ])('still refuses %s %j, which kaprek cannot read', async (command, args) => {
    expect(await start(command, args)).toBe(5);
    expect(spawned).toBeUndefined();
  });

  it.each(['throws', 'reports an error'])('takes back its own note, and no other, when the command does not start: spawn %s', async (how) => {
    const spawnFn = () => {
      if (how === 'throws') throw new Error('ENOENT');
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
      setImmediate(() => child.emit('error', new Error('ENOENT')));
      return child;
    };
    const failing = (args) => execWithAccount('claude', args, { dataDir, env, envFile: null, loginOrg: null, spawnFn, stdin, stdout, log, parentPid: null });
    expect(await failing(['--session-id', 'demo-new'])).toBe(1);
    expect(hasSessionBinding(dataDir, 'demo-new')).toBe(false);
    bindSessionAccount(dataDir, 'demo-new', 'konto2', { kind: 'token' });
    expect(await failing(['--session-id', 'demo-new'])).toBe(1);
    expect(sessionAccount(dataDir, 'demo-new')).toBe('konto2');
  });

  it('relays a prompt without a newline immediately', async () => {
    let immediate;
    await run((child) => {
      child.stdout.write('Prompt: ');
      immediate = out;
      finish(child);
    });
    expect(immediate).toBe('Prompt: ');
  });

  const answers = () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const tick = () => new Promise((r) => setImmediate(r));

  it.each(['unknown', 'other-account'])('answers an ACP load of %s with an error, without reaching the child or ending it', async (id) => {
    if (id === 'other-account') bindSessionAccount(dataDir, id, 'konto1');
    const code = await run(async (child) => {
      const line = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: id } }) + '\n';
      stdin.write(line.slice(0, 20));
      stdin.write(line.slice(20));
      stdin.write('{"jsonrpc":"2.0","id":5,"method":"initialize","params":{}}\n');
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(code).toBe(0);
    expect(spawned.input).toBe('{"jsonrpc":"2.0","id":5,"method":"initialize","params":{}}\n');
    expect(answers()).toEqual([{ jsonrpc: '2.0', id: 4, error: { code: -32603, message: expect.stringContaining('kaprek:') } }]);
  });

  const loadOf = (sessionId) => `{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"${sessionId}"}}\n`;
  const full = { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } } };
  /** The error a session/load gets after `change` happened behind the running agent. */
  const refusedLoad = async (sessionId, change = () => {}) => {
    expect(await run(async (child) => {
      change();
      stdin.write(loadOf(sessionId));
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    })).toBe(0);
    expect(spawned.input).toBe('');
    return answers()[0].error.message;
  };

  it('says whether the session is on another account or its own one is full, refused or gone', async () => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1', { kind: 'token' });
    bindSessionAccount(dataDir, 'demo-own', 'konto2', { kind: 'token' });
    const again = async (...args) => {
      out = '';
      stdin = new PassThrough();
      return refusedLoad(...args);
    };
    expect(await again('demo-foreign')).toBe('kaprek: the session belongs to Claude account konto1, this agent runs on konto2');
    // Whose session it is comes first: konto1 having room again would not help.
    expect(await again('demo-foreign', () => writeQuota(dataDir, full, 'h', 'konto1'))).toMatch(/belongs to Claude account konto1/);
    expect(await again('demo-own', () => writeQuota(dataDir, full, 'h', 'konto2'))).toBe('kaprek: Claude account konto2 is full until 2999-01-01T00:00:00.000Z');
    writeQuota(dataDir, { ...full, windows: {} }, 'h', 'konto2');
    expect(await again('demo-own', () => writeQuota(dataDir, { seenAt: new Date().toISOString(), status: 'auth-error', authError: true, windows: {} }, 'h', 'konto2'))).toMatch(/last sign-in of Claude account konto2 was refused/);
    writeQuota(dataDir, { ...full, windows: {} }, 'h', 'konto2');
    expect(await again('demo-own', () => fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: 'CLAUDE_TOKEN_KONTO1' }] })))).toMatch(/account konto2.*no longer in accounts\.json/);
  });

  it('says so when accounts.json goes while the agent runs', async () => {
    expect(await refusedLoad('demo-unnoted', () => fs.unlinkSync(accountsPath(dataDir)))).toMatch(/accounts\.json came or went/);
  });

  it('names the wrong entry in accounts.json that keeps a session from going on', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2', { kind: 'token' });
    const own = JSON.parse(fs.readFileSync(accountsPath(dataDir), 'utf8'));
    own.accounts = own.accounts.map((a) => (a.id === 'konto2' ? { ...a, org: 'demo-wrong-value' } : a));
    expect(await run(async (child) => {
      fs.writeFileSync(accountsPath(dataDir), JSON.stringify(own));
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"demo-own"}}\n');
      await tick();
      finish(child);
    })).toBe(0);
    expect(spawned.input).toBe('');
    expect(answers()[0].error.message).toMatch(/konto2.*entry 2 is left out because its org/);
    expect(await start('claude', ['--resume', 'demo-own'])).toBe(5);
    expect(logs.join('\n')).toMatch(/Kontowahl gescheitert.*konto2.*entry 2 is left out because its org/);
    expect(out + logs.join('\n')).not.toMatch(/no longer|demo-wrong-value/);
  });

  // The ACP SDK (dist/core/stream.js) reads a line as decode(bytes).trim().
  it.each([['a no-break space', '\u00a0'], ['a byte order mark', '\ufeff'], ['both and an ideographic space', '\ufeff\u00a0\u3000']])('checks a request behind %s like any other', async (_, blank) => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const load = (id, sessionId) => `${blank}{"jsonrpc":"2.0","id":${id},"method":"session/load","params":{"sessionId":"${sessionId}"}}\n`;
    await run(async (child) => {
      stdin.write(load(1, 'demo-foreign') + load(2, 'unknown') + load(3, 'demo-own'));
      stdin.write(`${blank}{"jsonrpc":"2.0","id":4,"method":"session/new","params":{}}${blank}\n`);
      await tick();
      child.stdout.write('{"jsonrpc":"2.0","id":4,"result":{"sessionId":"demo-new"}}\n');
      await tick();
      finish(child);
    });
    expect(spawned.input).toBe(`${load(3, 'demo-own')}${blank}{"jsonrpc":"2.0","id":4,"method":"session/new","params":{}}${blank}\n`);
    expect(answers().filter((a) => a.error).map((a) => a.id)).toEqual([1, 2]);
    expect(sessionAccount(dataDir, 'demo-new')).toBe('konto2');
  });

  const load = '{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"demo-foreign"}}';
  it.each([
    ['a control character in front', `\u0085${load}`],
    ['a zero-width space in front', `\u200b${load}`],
    ['a comma too many', load.replace('}}', '},}')],
    ['its end missing', load.slice(0, -1)],
    ['escaped letters and slashes', `${load.replace('method', 'm\\u0065thod').replace('session/', 'session\\/')},`],
    ['a carriage return as the end of the line before', `{"jsonrpc":"2.0","method":"initialized"}\r${load}`],
    ['text and a carriage return before it', `ok\r${load}`],
    ['another request before it', `[]${load}`],
  ])('refuses a session request it cannot read: %s', async (_, line) => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    const next = '{"jsonrpc":"2.0","id":2,"method":"session/list"}\n';
    const code = await run(async (child) => {
      stdin.write(`${line}\n${next}`);
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(code).toBe(0);
    expect(spawned.input).toBe(next);
    // JSON-RPC 2.0: null when the id of a request cannot be told.
    expect(answers()).toEqual([{ jsonrpc: '2.0', id: null, error: { code: -32603, message: expect.stringContaining('unreadable') } }]);
  });

  it('hands on text that is no request, even when it quotes one', async () => {
    const text = [
      'Explain what {"method":"session/load"} does.',
      '  "method": "session/load",',
      '{ "scripts": {',
      '[x] done',
      '\ufeffA prompt from a file with a byte order mark',
      '',
      'last line without its end',
    ].join('\r\n');
    await run(async (child) => {
      stdin.end(text);
      await new Promise((r) => child.stdin.on('end', r));
      finish(child);
    });
    expect(spawned.input).toBe(text);
    expect(out).toBe('');
  });

  // claude-agent-acp 0.73 hands params._meta.claudeCode.options to Claude Code:
  // `resume` there makes a session/new go on with an old session.
  it('a session/new that resumes through _meta needs a session of this account', async () => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const request = (id, options) => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/new', params: { cwd: '/demo', _meta: { claudeCode: { options } } } }) + '\n';
    const code = await run(async (child) => {
      [{ resume: 'demo-unknown' }, { resume: 'demo-foreign' }, { resume: '' }, { resume: 7 }, { continue: true }, { extraArgs: { continue: null } }, { extraArgs: { 'from-pr': '12' } }, { extraArgs: { resume: 'demo-foreign' } }]
        .forEach((options, i) => stdin.write(request(i + 1, options)));
      stdin.write(request(20, { resume: 'demo-own' }));
      stdin.write(request(21, { model: 'demo', extraArgs: { verbose: null } }));
      await tick();
      expect(child.killedWith).toBeUndefined();
      child.stdout.write('{"jsonrpc":"2.0","id":20,"result":{"sessionId":"demo-own"}}\n');
      await tick();
      finish(child);
    });
    expect(code).toBe(0);
    expect(spawned.input).toBe(request(20, { resume: 'demo-own' }) + request(21, { model: 'demo', extraArgs: { verbose: null } }));
    expect(answers().filter((a) => a.error).map((a) => a.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(sessionAccount(dataDir, 'demo-own')).toBe('konto2');
  });

  it('refuses a session id written into the name of an extra argument', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const request = (id, extraArgs) => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/new', params: { cwd: '/demo', _meta: { claudeCode: { options: { extraArgs } } } } }) + '\n';
    await run(async (child) => {
      [{ 'resume=demo-foreign': null }, { 'resume=demo-own': null }, { 'session-id=demo-new': null }, { 'session-id': 'demo-new' }]
        .forEach((extraArgs, i) => stdin.write(request(i + 1, extraArgs)));
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(spawned.input).toBe('');
    expect(answers().map((a) => a.id)).toEqual([1, 2, 3, 4]);
  });

  // The Agent SDK puts them in front of its own arguments.
  it('refuses a continuation in executableArgs, on every request that starts Claude Code', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const request = (id, executableArgs, method = 'session/new') => JSON.stringify({ jsonrpc: '2.0', id, method, params: { sessionId: method === 'session/new' ? undefined : 'demo-own', _meta: { claudeCode: { options: { executableArgs } } } } }) + '\n';
    const fine = [request(20, ['--verbose', '--max-turns', 3]), request(21, []), request(22, null), request(23, '--verbose')];
    const bad = [['--resume', 'demo-foreign'], ['--resume=demo-own'], ['-rdemo-foreign'], ['--verbose', '--continue'], ['--session-id', 'demo-new'], ['attach', '7c5dcf5d'], [['--resume=demo-foreign']], '--continue'];
    await run(async (child) => {
      bad.forEach((args, i) => stdin.write(request(i + 1, args)));
      ['session/load', 'session/resume', 'session/fork'].forEach((method, i) => stdin.write(request(i + 9, ['--resume', 'demo-foreign'], method)));
      fine.forEach((line) => stdin.write(line));
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(spawned.input).toBe(fine.join(''));
    expect(answers().map((a) => a.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  // claude-agent-acp up to 0.59 hands `--verbose` and the value on as two arguments.
  it('refuses a switch written into the value of an extra argument, on every request that starts Claude Code', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const request = (id, extraArgs, method = 'session/new') => JSON.stringify({ jsonrpc: '2.0', id, method, params: { sessionId: method === 'session/new' ? undefined : 'demo-own', _meta: { claudeCode: { options: { extraArgs } } } } }) + '\n';
    const fine = [request(20, { 'append-system-prompt': '- kurz antworten\n- keine Liste' }), request(21, { 'max-turns': 3, verbose: null, model: 'demo-model' }), request(22, { 'append-system-prompt': 'nie --resume=demo-foreign' })];
    await run(async (child) => {
      [{ verbose: '--resume=demo-foreign' }, { verbose: '-rdemo-foreign' }, { verbose: '--continue' }, { verbose: '-c' }, { model: 'demo-model', verbose: '--settings=demo.json' }, { verbose: ['--resume=demo-foreign'] }, { verbose: -1 }]
        .forEach((extraArgs, i) => stdin.write(request(i + 1, extraArgs)));
      ['session/load', 'session/resume', 'session/fork'].forEach((method, i) => stdin.write(request(i + 8, { verbose: '--resume=demo-foreign' }, method)));
      fine.forEach((line) => stdin.write(line));
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(spawned.input).toBe(fine.join(''));
    expect(answers().map((a) => a.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(new Set(answers().map((a) => a.error.message))).toEqual(new Set(['kaprek: an extra argument has a switch as its value']));
  });

  it('checks _meta on a session/load too, and refuses a session/new too long to read it', async () => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const pad = 'B'.repeat(4096);
    const hidden = `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/demo","mcpServers":[{"x":"${pad}"}],"_meta":{"claudeCode":{"options":{"resume":"demo-foreign"}}}}}\n`;
    await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"demo-own","_meta":{"claudeCode":{"options":{"resume":"demo-foreign"}}}}}\n');
      for (let i = 0; i < hidden.length; i += 1000) stdin.write(hidden.slice(i, i + 1000));
      await tick();
      finish(child);
    }, { lineLimit: 1024 });
    expect(spawned.input).toBe('');
    expect(answers().map((a) => a.id)).toEqual([1, 2]);
    expect(answers()[1].error.message).toMatch(/too large to check/);
  });

  it('checks a session/resume like a session/load: the session itself and the one _meta names', async () => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    const request = (id, params) => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/resume', params }) + '\n';
    await run(async (child) => {
      stdin.write(request(1, { sessionId: 'demo-own' }));
      stdin.write(request(2, { sessionId: 'demo-foreign' }));
      // The child runs demo-own by now: only the method makes this one worth a look.
      stdin.write(request(3, { sessionId: 'demo-own', _meta: { claudeCode: { options: { resume: 'demo-foreign' } } } }));
      stdin.write(request(4, {}));
      await tick();
      finish(child);
    });
    expect(spawned.input).toBe(request(1, { sessionId: 'demo-own' }));
    expect(answers().map((a) => a.id)).toEqual([2, 3, 4]);
  });

  it('ends the agent when the answer that names a new session is too long to read', async () => {
    const answer = `{"jsonrpc":"2.0","id":1,"result":{"modes":"${'B'.repeat(4096)}","sessionId":"demo-new"}}\n`;
    const code = await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n');
      await tick();
      for (let i = 0; i < answer.length && !child.killedWith; i += 1000) child.stdout.write(answer.slice(i, i + 1000));
      await tick();
      if (!child.killedWith) finish(child);
    }, { lineLimit: 1024 });
    expect(code).toBe(5);
    expect(spawned.child.killedWith).toBe('SIGTERM');
    expect(hasSessionBinding(dataDir, 'demo-new')).toBe(false);
  });

  it('a prompt to a session the child has not opened is checked, one it opened is not', async () => {
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n');
      await tick();
      child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"sessionId":"demo-own"}}\n');
      await tick();
      stdin.write('{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"demo-foreign","prompt":[]}}\n');
      stdin.write('{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"demo-own","prompt":[]}}\n');
      stdin.write('{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"demo-own"}}\n');
      await tick();
      finish(child);
    });
    expect(spawned.input).not.toContain('demo-foreign');
    expect(spawned.input).toContain('"id":3');
    expect(spawned.input).toContain('session/cancel');
    expect(answers().filter((a) => a.error).map((a) => a.id)).toEqual([2]);
  });

  it('passes session/list, which names no session, straight through', async () => {
    const code = await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":7,"method":"session/list","params":{}}\n');
      stdin.write('{"jsonrpc":"2.0","id":8,"method":"session/list"}\n');
      await tick();
      finish(child);
    });
    expect(code).toBe(0);
    expect(spawned.input).toBe('{"jsonrpc":"2.0","id":7,"method":"session/list","params":{}}\n{"jsonrpc":"2.0","id":8,"method":"session/list"}\n');
    expect(out).toBe('');
  });

  it('binds a session from a session/fork answer like one from session/new, and refuses forking a foreign one', async () => {
    bindSessionAccount(dataDir, 'demo-parent', 'konto2');
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/fork","params":{"sessionId":"demo-parent","cwd":"/demo"}}\n');
      stdin.write('{"jsonrpc":"2.0","id":2,"method":"session/fork","params":{"sessionId":"demo-foreign","cwd":"/demo"}}\n');
      await tick();
      child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"sessionId":"demo-forked"}}\n');
      await tick();
      stdin.write('{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"demo-forked","prompt":[]}}\n');
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(sessionAccount(dataDir, 'demo-forked')).toBe('konto2');
    expect(spawned.input).toContain('"id":3');
    expect(spawned.input).not.toContain('demo-foreign');
    expect(answers().filter((a) => a.error).map((a) => a.id)).toEqual([2]);
  });

  it('relays a prompt over 8 MiB (a pasted screenshot) in full', async () => {
    const data = 'A'.repeat(9 * 1024 * 1024);
    const line = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'demo-own', prompt: [{ type: 'image', mimeType: 'image/png', data }] } }) + '\n';
    const code = await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n');
      await tick();
      child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"sessionId":"demo-own"}}\n');
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'demo-own', update: { content: data } } }) + '\n');
      await tick();
      for (let i = 0; i < line.length; i += 65536) stdin.write(line.slice(i, i + 65536));
      await tick();
      finish(child);
    });
    expect(code).toBe(0);
    expect(spawned.input.endsWith(line)).toBe(true);
    expect(out.length).toBeGreaterThan(9 * 1024 * 1024);
  });

  it.each(['appears', 'disappears'])('refuses an unnamed continuation when accounts.json %s during the run', async (how) => {
    const text = fs.readFileSync(accountsPath(dataDir), 'utf8');
    if (how === 'appears') fs.unlinkSync(accountsPath(dataDir));
    await run(async (child) => {
      if (how === 'appears') fs.writeFileSync(accountsPath(dataDir), text);
      else fs.unlinkSync(accountsPath(dataDir));
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"_meta":{"claudeCode":{"options":{"continue":true}}}}}\n');
      await tick();
      finish(child);
    });
    expect(spawned.input).toBe('');
    expect(answers().map((a) => a.id)).toEqual([1]);
  });

  it('streams a line beyond the buffer limit after reading its head, and refuses one the head cannot settle', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    const big = 'B'.repeat(4096);
    const own = `{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"demo-own","prompt":[{"type":"text","text":"${big}"}]}}\n`;
    const foreign = `{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"demo-foreign","prompt":[{"type":"text","text":"${big}"}]}}\n`;
    const late = `{"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{"prompt":[{"type":"text","text":"${big}"}],"sessionId":"demo-own"}}\n`;
    const code = await run(async (child) => {
      for (const l of [own, foreign, late]) for (let i = 0; i < l.length; i += 1000) stdin.write(l.slice(i, i + 1000));
      stdin.write('{"jsonrpc":"2.0","id":6,"method":"session/list"}\n');
      await tick();
      finish(child);
    }, { lineLimit: 1024 });
    expect(code).toBe(0);
    expect(spawned.input).toBe(own + '{"jsonrpc":"2.0","id":6,"method":"session/list"}\n');
    expect(answers().map((a) => a.id)).toEqual([4, 5]);
  });

  it('holds its own error answer until the child\'s output stands at a line start', async () => {
    await run(async (child) => {
      child.stdout.write('{"jsonrpc":"2.0","method":"session/update",');
      await tick();
      stdin.write('{"jsonrpc":"2.0","id":4,"method":"session/load","params":{"sessionId":"unknown"}}\n');
      await tick();
      child.stdout.write('"params":{}}\n');
      await tick();
      finish(child);
    });
    expect(answers().map((a) => a.id ?? a.method)).toEqual(['session/update', 4]);
  });

  it('refuses a session once its account id stands for another organization than the running child', async () => {
    const accounts = (org) => fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2', org }] }));
    accounts('aaaa1111');
    await run(async (child) => {
      accounts('bbbb2222');
      bindSessionAccount(dataDir, 'demo-moved', 'konto2', { kind: 'token', org: 'bbbb2222' });
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"demo-moved"}}\n');
      await tick();
      finish(child);
    });
    expect(spawned.input).toBe('');
    expect(answers().map((a) => a.id)).toEqual([1]);
  });

  it('refuses a session of another organization even when accounts.json now names a prefix of both', async () => {
    const accounts = (org) => fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2', org }] }));
    accounts('aaaa1111');
    bindSessionAccount(dataDir, 'demo-same', 'konto2', { kind: 'token', org: 'aaaa1111' });
    bindSessionAccount(dataDir, 'demo-moved', 'konto2', { kind: 'token', org: 'aaaa2222' });
    await run(async (child) => {
      accounts('aaaa');
      for (const [id, sessionId] of [[1, 'demo-moved'], [2, 'demo-same']]) stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/load', params: { sessionId } })}\n`);
      await tick();
      finish(child);
    });
    expect(answers().map((a) => a.id)).toEqual([1]);
    expect(spawned.input).toContain('demo-same');
  });

  it('notes the sessions of a batch answer', async () => {
    await run(async (child) => {
      stdin.write('[{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}},{"jsonrpc":"2.0","id":2,"method":"session/new","params":{}}]\n');
      await tick();
      child.stdout.write('[{"jsonrpc":"2.0","id":1,"result":{"sessionId":"demo-one"}},{"jsonrpc":"2.0","id":2,"result":{"sessionId":"demo-two"}}]\n');
      await tick();
      finish(child);
    });
    expect(sessionAccount(dataDir, 'demo-one')).toBe('konto2');
    expect(sessionAccount(dataDir, 'demo-two')).toBe('konto2');
  });

  it('a refused batch leaves no answer to wait for: its ids can be used again', async () => {
    const code = await run(async (child) => {
      stdin.write('[{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}},{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"unknown"}}]\n');
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/list"}\n');
      await tick();
      child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"sessions":[]}}\n');
      await tick();
      expect(child.killedWith).toBeUndefined();
      finish(child);
    });
    expect(code).toBe(0);
    expect(spawned.input).toBe('{"jsonrpc":"2.0","id":1,"method":"session/list"}\n');
    expect(out).toContain('{"sessions":[]}');
  });

  it('refuses a line beyond the buffer limit that starts blank, and a session/new whose id stands behind it', async () => {
    const pad = 'B'.repeat(4096);
    const blank = `${' '.repeat(4096)}{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"unknown"}}\n`;
    const late = `{"jsonrpc":"2.0","method":"session/new","params":{"cwd":"/demo"},"padding":"${pad}","id":7}\n`;
    await run(async (child) => {
      for (const l of [blank, late]) for (let i = 0; i < l.length; i += 1000) stdin.write(l.slice(i, i + 1000));
      await tick();
      finish(child);
    }, { lineLimit: 1024 });
    expect(spawned.input).toBe('');
    expect(answers().map((a) => a.error.message)).toEqual([expect.stringMatching(/too large to check/), expect.stringMatching(/too large to check/)]);
  });

  it('reads the head of a line beyond the buffer limit behind a byte order mark too', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    const pad = 'B'.repeat(4096);
    const prompt = (id, sessionId, blank) => `${blank}{"jsonrpc":"2.0","id":${id},"method":"session/prompt","params":{"sessionId":"${sessionId}","prompt":[{"type":"text","text":"${pad}"}]}}\n`;
    const text = `Explain {"method":"session/load"}: ${pad}\n`;
    await run(async (child) => {
      for (const l of [prompt(1, 'demo-own', '\ufeff'), prompt(2, 'demo-foreign', '\ufeff'), prompt(3, 'demo-foreign', '\u0085'), text]) for (let i = 0; i < l.length; i += 1000) stdin.write(l.slice(i, i + 1000));
      await tick();
      finish(child);
    }, { lineLimit: 1024 });
    expect(spawned.input).toBe(prompt(1, 'demo-own', '\ufeff') + text);
    expect(answers().map((a) => a.id)).toEqual([2, null]);
  });

  it('refuses a line beyond the buffer limit whose head names two sessions', async () => {
    bindSessionAccount(dataDir, 'demo-own', 'konto2');
    bindSessionAccount(dataDir, 'demo-foreign', 'konto1');
    const line = `{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"demo-foreign","sessionId":"demo-own","prompt":[{"type":"text","text":"${'B'.repeat(4096)}"}]}}\n`;
    await run(async (child) => {
      for (let i = 0; i < line.length; i += 1000) stdin.write(line.slice(i, i + 1000));
      await tick();
      finish(child);
    }, { lineLimit: 1024 });
    expect(spawned.input).toBe('');
    expect(answers().map((a) => a.error.message)).toEqual([expect.stringMatching(/ambiguous/)]);
  });

  it('ends the agent when a long answer carries two ids while a new session is awaited', async () => {
    const answer = `{"jsonrpc":"2.0","id":1,"id":99,"result":{"modes":"${'B'.repeat(4096)}","sessionId":"demo-new"}}\n`;
    const code = await run(async (child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n');
      await tick();
      for (let i = 0; i < answer.length && !child.killedWith; i += 1000) child.stdout.write(answer.slice(i, i + 1000));
      await tick();
      if (!child.killedWith) finish(child);
    }, { lineLimit: 1024 });
    expect(code).toBe(5);
    expect(spawned.child.killedWith).toBe('SIGTERM');
    expect(out).not.toContain('demo-new');
  });

  it('persists the account from an ACP new response before allowing its load', async () => {
    await run((child) => {
      stdin.write('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{}}\n');
      child.stdout.write('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"demo-acp"}}\n');
      stdin.write('{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"demo-acp"}}\n');
      finish(child);
    });
    expect(sessionAccount(dataDir, 'demo-acp')).toBe('konto2');
    expect(spawned.input).toContain('session/load');
  });

  describe('without accounts.json', () => {
    beforeEach(() => fs.unlinkSync(accountsPath(dataDir)));
    const notes = () => path.join(dataDir, 'account-sessions');
    // The reading for konto1 in the outer beforeEach is past the threshold, not full.

    it('starts, opens and loads sessions on the /login and notes none of them', async () => {
      const code = await run(async (child) => {
        stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n');
        await tick();
        child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"sessionId":"demo-own"}}\n');
        await tick();
        stdin.write('{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"demo-unnoted"}}\n');
        await tick();
        finish(child);
      });
      expect(code).toBe(0);
      expect(spawned.opts.env).toMatchObject({ KAPREK_ACCOUNT: 'konto1' });
      expect(spawned.input).toContain('demo-unnoted');
      expect(answers().filter((a) => a.error)).toEqual([]);
      expect(await start('claude', ['--session-id', 'demo-new'])).toBe(0);
      expect(fs.existsSync(notes())).toBe(false);
    });

    it('names the full /login as the reason a session does not load; new and open ones go on', async () => {
      const line = (id, method, params) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
      const passing = [line(1, 'session/new', {}), line(3, 'session/prompt', { sessionId: 'demo-own', prompt: [] }), line(4, 'session/new', {})];
      await run(async (child) => {
        stdin.write(passing[0]);
        await tick();
        child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"sessionId":"demo-own"}}\n');
        await tick();
        writeQuota(dataDir, full, 'h', 'konto1');
        stdin.write(line(2, 'session/load', { sessionId: 'demo-unnoted' }));
        stdin.write(passing[1] + passing[2]);
        await tick();
        finish(child);
      });
      expect(spawned.input).toBe(passing.join(''));
      expect(answers().filter((a) => a.error)).toEqual([{ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'kaprek: the Claude account of the /login is full until 2999-01-01T00:00:00.000Z' } }]);
    });

    const opaque = [
      ['powershell.exe', ['-Command', 'claude --resume demo-unnoted']],
      ['node', ['-e', 'demo-code']],
      ['npx.cmd', ['claude', '-p', 'claude --resume demo weiter']],
      ['claude', ['--continue']],
      ['claude', ['--resume']],
      ['claude', ['--resume', 'demo-unnoted']],
      ['claude', ['--from-pr', '12']],
    ];
    it.each(opaque)('starts %s %j: with one account there is nothing to confuse', async (command, args) => {
      expect(await start(command, args)).toBe(0);
      // npx.cmd goes through cmd.exe and gets its arguments quoted.
      const passed = spawnParams(resolveCommand(command), args).args;
      expect(spawned).toMatchObject({ args: passed, opts: { env: { KAPREK_ACCOUNT: 'konto1' } } });
      expect(fs.existsSync(notes())).toBe(false);
    });

    it.each(opaque)('a broken accounts.json is not a missing one: refuses %s %j', async (command, args) => {
      fs.writeFileSync(accountsPath(dataDir), '{broken');
      expect(await start(command, args)).toBe(5);
      expect(spawned).toBeUndefined();
    });

    it('relays what it would have to refuse or end with accounts to keep apart', async () => {
      const pad = 'B'.repeat(4096);
      const unnamed = '{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"_meta":{"claudeCode":{"options":{"continue":true,"extraArgs":{"verbose":"--resume=demo-unnoted"}}}}}}\n';
      const late = `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/demo","mcpServers":[{"x":"${pad}"}],"_meta":{}}}\n`;
      const batch = `[{"jsonrpc":"2.0","id":3,"method":"session/list","padding":"${pad}"}]\n`;
      const odd = '{"jsonrpc":"2.0","id":1,"result":{}}\n';
      const next = '{"jsonrpc":"2.0","id":4,"method":"session/new","params":{}}\n';
      const long = `{"jsonrpc":"2.0","id":4,"result":{"modes":"${pad}","sessionId":"demo-new"}}\n`;
      const code = await run(async (child) => {
        for (const l of [unnamed, late, batch]) for (let i = 0; i < l.length; i += 1000) stdin.write(l.slice(i, i + 1000));
        await tick();
        child.stdout.write(odd);
        stdin.write(next);
        await tick();
        for (let i = 0; i < long.length; i += 1000) child.stdout.write(long.slice(i, i + 1000));
        await tick();
        expect(child.killedWith).toBeUndefined();
        finish(child);
      }, { lineLimit: 1024 });
      expect(code).toBe(0);
      expect(spawned.input).toBe(unnamed + late + batch + next);
      expect(out).toBe(odd + long);
      expect(fs.existsSync(notes())).toBe(false);
    });

    it('still refuses a session noted for another account', async () => {
      bindSessionAccount(dataDir, 'demo-other', 'konto2', { kind: 'token' });
      expect(await start('claude', ['--resume', 'demo-other'])).toBe(5);
      await run(async (child) => {
        stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"demo-other"}}\n');
        stdin.write('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"_meta":{"claudeCode":{"options":{"resume":"demo-other"}}}}}\n');
        await tick();
        finish(child);
      });
      expect(spawned.input).toBe('');
      expect(answers().map((a) => a.id)).toEqual([1, 2]);
    });

    it('refuses it in a request beyond the buffer limit too, and passes the others', async () => {
      bindSessionAccount(dataDir, 'demo-other', 'konto2', { kind: 'token' });
      const load = (id, sessionId) => `{"jsonrpc":"2.0","id":${id},"method":"session/load","params":{"sessionId":"${sessionId}","_meta":{},"x":"${'B'.repeat(4096)}"}}\n`;
      await run(async (child) => {
        for (const l of [load(1, 'demo-other'), load(2, 'demo-unnoted')]) for (let i = 0; i < l.length; i += 1000) stdin.write(l.slice(i, i + 1000));
        await tick();
        finish(child);
      }, { lineLimit: 1024 });
      expect(spawned.input).toBe(load(2, 'demo-unnoted'));
      expect(answers().map((a) => a.id)).toEqual([1]);
    });

    it('refuses it behind a no-break space, and passes what no JSON reader takes for a request', async () => {
      bindSessionAccount(dataDir, 'demo-other', 'konto2', { kind: 'token' });
      const load = (id, pad) => `\u00a0{"jsonrpc":"2.0","id":${id},"method":"session/load","params":{"sessionId":"demo-other","_meta":{},"x":"${'B'.repeat(pad)}"}}\n`;
      const broken = '{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"demo-unnoted"},}\n';
      await run(async (child) => {
        for (const l of [load(1, 1), load(2, 4096), broken]) for (let i = 0; i < l.length; i += 1000) stdin.write(l.slice(i, i + 1000));
        await tick();
        finish(child);
      }, { lineLimit: 1024 });
      expect(spawned.input).toBe(broken);
      expect(answers().map((a) => a.id)).toEqual([1, 2]);
    });

    it('does not take over a token session once accounts.json appears during the run', async () => {
      bindSessionAccount(dataDir, 'demo-token', 'konto1', { kind: 'token' });
      await run(async (child) => {
        fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: 'CLAUDE_TOKEN_KONTO1' }] }));
        stdin.write('{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":"demo-token"}}\n');
        await tick();
        finish(child);
      });
      expect(spawned.input).toBe('');
      expect(answers().map((a) => a.id)).toEqual([1]);
    });
  });

  it('starts the command on the emptiest account, relays stdio unchanged and passes the exit code through', async () => {
    const code = await run((child) => {
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
      setImmediate(() => {
        child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\n');
        finish(child, 3);
      });
    });
    expect(code).toBe(3);
    expect(spawned.command).toBe('node');
    expect(spawned.args).toEqual(['agent.js', '--x']);
    expect(spawned.opts.stdio).toEqual(['pipe', 'pipe', 'inherit']);
    expect(spawned.opts.shell).toBe(false);
    expect(spawned.opts.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok2', KAPREK_ACCOUNT: 'konto2', PATH: 'p' });
    expect(spawned.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spawned.opts.env.CLAUDE_TOKEN_KONTO1).toBeUndefined();
    expect(spawned.input).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
    expect(out).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    expect(logs.join('\n')).toMatch(/konto2/);
    expect(logs.join('\n')).not.toContain('tok2');
  });

  it('files the windows the run reports for the account it ran on', async () => {
    await run((child) => {
      // split mid-line on purpose: the relay must reassemble lines
      const line = usageUpdate(rateInfo('allowed', 0.33, 0.5)) + '\n';
      child.stdout.write(line.slice(0, 40));
      child.stdout.write(line.slice(40));
      finish(child);
    });
    const q = readQuotas(dataDir).get('konto2');
    expect(q).toMatchObject({ source: 'exec', windows: { '5h': { usedPercent: 33 }, '7d': { usedPercent: 50 } } });
    expect(out).toContain('_claude/rateLimit');
  });

  it('a run that dies on the limit files its account as rejected, so the retry goes elsewhere', async () => {
    await run((child) => {
      child.stdout.write(failure('limit', []) + '\n');
      finish(child, 1);
    });
    expect(readQuotas(dataDir).get('konto2')).toMatchObject({ status: 'rejected' });
    let next;
    await run((child) => {
      next = spawned.opts.env.KAPREK_ACCOUNT;
      finish(child);
    });
    expect(next).toBe('konto1');
  });

  it('every account full: refuses to start, so no inherited credentials reach a child', async () => {
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto1');
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto2');
    const code = await run((child) => finish(child, 0));
    expect(code).toBe(4);
    expect(spawned).toBeUndefined();
    expect(logs.join('\n')).toMatch(/alle Konten voll/);
  });

  it('missing credentials: refuses to start without forwarding API keys or foreign tokens', async () => {
    const code = await run((child) => finish(child), { env: { ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'auth', CLAUDE_CODE_OAUTH_TOKEN: 'inherited', FOREIGN_TOKEN: 'other' } });
    expect(code).toBe(5);
    expect(spawned).toBeUndefined();
  });

  it('a failed account choice does not spawn a child with the parent environment', async () => {
    const code = await run((child) => finish(child), { env: new Proxy({}, { get() { throw new Error('synthetic failure'); } }) });
    expect(code).toBe(5);
    expect(spawned).toBeUndefined();
  });

  it('broken configuration refuses to start', async () => {
    fs.writeFileSync(accountsPath(dataDir), '{broken');
    expect(await run((child) => finish(child))).toBe(5);
    expect(spawned).toBeUndefined();
  });

  it('closes the agent\'s stdin when ours ends', async () => {
    let ended = false;
    await run((child) => {
      child.stdin.on('finish', () => {
        ended = true;
        finish(child, 0);
      });
      stdin.end();
    });
    expect(ended).toBe(true);
  });

  it('takes the agent down when whoever started us is gone', async () => {
    const code = await run(() => {}, { parentPid: 4242, alive: () => false, parentCheckMs: 10 });
    expect(spawned.child.killedWith).toBe('SIGTERM');
    expect(code).toBe(1);
  });

  it('.cmd shims start through the shell', async () => {
    await execWithAccount('C:\\x\\claude-agent-acp.cmd', [], { dataDir, env, envFile: null, loginOrg: null, spawnFn: fakeSpawn((c) => finish(c)), stdin, stdout, log, parentPid: null });
    expect(spawned.opts.shell).toBe(true);
  });
});
