import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildResumeArgs, buildResumeStart, buildClaudeCommand, buildCodexCommand, buildGrokCommand, buildKimiCommand, resumeSession, PATHS, psQuote, buildScript, tabEnv, openTab, SESSION_ENV_MARKERS } from './launch.mjs';

import { bindSessionAccount, chooseSession } from '../accounts/session.mjs';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: vi.fn() };
});

describe('buildResumeArgs', () => {
  it('matches the launcher command strings for every engine', () => {
    const id = 'abc-123';
    const join = (r) => r.args.join(' ');
    expect(join(buildResumeArgs({ engine: 'claude', id }))).toBe(buildClaudeCommand(id).replace(/^claude /, ''));
    expect(join(buildResumeArgs({ engine: 'codex', id }))).toBe(buildCodexCommand(id).replace(/^codex /, ''));
    expect(join(buildResumeArgs({ engine: 'grok', id }))).toBe(buildGrokCommand(id).replace(/^grok /, ''));
    expect(join(buildResumeArgs({ engine: 'kimi', id }))).toBe(buildKimiCommand(id).replace(/^kimi /, ''));
  });

  it('drops the skip flags when asked', () => {
    expect(buildResumeArgs({ engine: 'claude', id: 'x' }, { skip: false }).args).toEqual(['--resume', 'x']);
    expect(buildResumeArgs({ engine: 'codex', id: 'x' }, { skip: false }).args).toEqual(['resume', 'x']);
  });

  it('rejects unknown engines', () => {
    expect(() => buildResumeArgs({ engine: 'nope', id: 'x' })).toThrow(/unknown engine/);
  });
});

describe('buildResumeStart', () => {
  const session = { engine: 'claude', id: 'demo-session', cwd: 'C:\\p' };
  const inherited = {
    PATH: 'x', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_TOKEN_DEMO: 't', CLAUDE_CODE_CHILD_SESSION: '1',
    KAPREK_ACCOUNT: 'demo-b', KAPREK_ACCOUNT_IDENTITY: '{"kind":"token"}', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_CUSTOM_HEADERS: 'x-kaprek-account: demo-b',
  };
  const claude = PATHS.claude;
  let dataDir;
  beforeEach(() => {
    PATHS.claude = 'C:\\bin\\claude.exe';
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-resume-'));
  });
  afterEach(() => { PATHS.claude = claude; });
  const withAccounts = () => fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'demo-a', tokenEnv: 'CLAUDE_TOKEN_DEMO' }] }));

  it('opens a session with a noted account through `kaprek claude`, which picks that account', () => {
    withAccounts();
    bindSessionAccount(dataDir, session.id, 'demo-a', { kind: 'token' });
    const r = buildResumeStart(session, { dataDir, env: inherited });
    expect(r.exe).toBe(process.execPath);
    expect(r.args).toEqual([expect.stringMatching(/[\\/]bin[\\/]cli\.mjs$/), 'claude', '--dangerously-skip-permissions', '--resume', 'demo-session']);
    expect(fs.existsSync(r.args[0])).toBe(true);
    expect(r.preamble).toContain(`$env:KAPREK_DATA_DIR = ${psQuote(dataDir)}`);
    // kaprek claude needs the token variables to find the account's token, and
    // KAPREK_ACCOUNT to know whose the one Claude Code reads is.
    expect(r.env).toEqual({
      PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_TOKEN_DEMO: 't', KAPREK_ACCOUNT: 'demo-b', KAPREK_ACCOUNT_IDENTITY: '{"kind":"token"}',
    });
    const route = r.preamble.find((l) => l.startsWith('if ($env:KAPREK_ACCOUNT)'));
    expect(route).toContain("'Env:ANTHROPIC_BASE_URL'");
    expect(route).not.toMatch(/OAUTH_TOKEN|Env:KAPREK/);
  });

  it.each([['demo-a', 'o'], ['demo-b', 'own']])('resumed from a session on %s, a noted one of demo-a runs on the token %s', (from, token) => {
    fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'demo-a', tokenEnv: 'CLAUDE_CODE_OAUTH_TOKEN' }] }));
    const envFile = path.join(dataDir, 'demo.env');
    fs.writeFileSync(envFile, 'CLAUDE_CODE_OAUTH_TOKEN=own\n');
    bindSessionAccount(dataDir, session.id, 'demo-a', { kind: 'token' });
    const { env } = buildResumeStart(session, { dataDir, env: { ...inherited, KAPREK_ACCOUNT: from } });
    expect(chooseSession({ dataDir, env, envFile, loginOrg: null, sessionId: session.id }).env).toMatchObject({ KAPREK_ACCOUNT: 'demo-a', CLAUDE_CODE_OAUTH_TOKEN: token });
  });

  it('leaves a noted session the setup token of a process no kaprek session started', () => {
    bindSessionAccount(dataDir, session.id, 'demo-a', { kind: 'token' });
    expect(buildResumeStart(session, { dataDir, env: { PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'o' } }).env).toEqual({ PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'o' });
  });

  it('still goes through `kaprek claude` when accounts.json is gone: that refuses, plain claude would not', () => {
    bindSessionAccount(dataDir, session.id, 'demo-a', { kind: 'token' });
    expect(buildResumeStart(session, { dataDir, env: {} }).args).toContain('claude');
  });

  it('opens a session without a noted account on the /login, without any inherited credential', () => {
    withAccounts();
    const r = buildResumeStart(session, { dataDir, env: inherited });
    expect(r).toMatchObject({ exe: 'C:\\bin\\claude.exe', args: ['--dangerously-skip-permissions', '--resume', 'demo-session'], env: { PATH: 'x' } });
    expect(Object.keys(r.env)).toEqual(['PATH']);
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_TOKEN_DEMO']) expect(r.preamble[0]).toContain(`'Env:${name}'`);
  });

  it('without accounts.json keeps the person\'s own setup token and base URL, but no API key', () => {
    const env = { PATH: 'x', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_BASE_URL: 'https://proxy.example' };
    const r = buildResumeStart(session, { dataDir, env });
    expect(r.env).toEqual({ PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_BASE_URL: 'https://proxy.example' });
    // Only a tab that turns out to be inside a kaprek session drops the token.
    const [always, inside] = r.preamble;
    expect(always).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(inside).toMatch(/^if \(\$env:KAPREK_ACCOUNT\).*'Env:CLAUDE_CODE_OAUTH_TOKEN'/);
  });

  it('gives the other engines no Claude credential', () => {
    withAccounts();
    for (const engine of ['codex', 'grok', 'kimi']) {
      const r = buildResumeStart({ ...session, engine }, { dataDir, env: inherited });
      expect(r.args).toContain('demo-session');
      expect(r.env).toEqual({ PATH: 'x' });
    }
  });
});

describe('resumeSession', () => {
  it('writes the account route into the start script and the environment of the tab', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-resume-'));
    const claude = PATHS.claude;
    PATHS.claude = 'C:\\bin\\claude.exe';
    vi.stubEnv('ANTHROPIC_API_KEY', 'demo-key');
    bindSessionAccount(dataDir, 'demo-session', 'demo-a', { kind: 'token' });
    const child = new EventEmitter();
    child.unref = () => {};
    spawn.mockImplementationOnce(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    try {
      const launchDir = path.join(dataDir, 'launch');
      expect(await resumeSession({ engine: 'claude', id: 'demo-session', cwd: dataDir }, { dataDir, launchDir })).toMatchObject({ ok: true });
      expect(spawn.mock.lastCall[2].env).not.toHaveProperty('ANTHROPIC_API_KEY');
      const script = fs.readFileSync(path.join(launchDir, fs.readdirSync(launchDir)[0]), 'utf8');
      expect(script).toContain(`& ${psQuote(process.execPath)} `);
      expect(script).toContain("'claude' '--dangerously-skip-permissions' '--resume' 'demo-session'");
      expect(script).toContain("'Env:ANTHROPIC_API_KEY'");
      expect(script).toContain('$env:KAPREK_DATA_DIR = ');
    } finally {
      PATHS.claude = claude;
      vi.unstubAllEnvs();
      spawn.mockClear();
    }
  });

  it('reports a missing CLI instead of opening an empty tab', async () => {
    const original = PATHS.claude;
    PATHS.claude = '';
    try {
      const r = await resumeSession({ engine: 'claude', id: 'x', cwd: 'C:\\p', title: 't' });
      expect(r).toEqual({ ok: false, error: expect.stringMatching(/claude CLI not found/) });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      PATHS.claude = original;
    }
  });

  it('rejects unknown engines without opening a tab', async () => {
    const r = await resumeSession({ engine: 'nope', id: 'x' });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/unknown engine/) });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('the start script', () => {
  it('quotes typographic single quotes too — PowerShell ends a literal at any of them', () => {
    expect(psQuote("C:\\Users\\O'Brien")).toBe("'C:\\Users\\O''Brien'");
    expect(psQuote('Kunde ’X‘ ‚a‛')).toBe("'Kunde ’’X‘‘ ‚‚a‛‛'");
  });

  it('drops the session markers before anything runs, then the preamble, then the command', () => {
    const script = buildScript({ cwd: 'C:\\Büro', header: 'Übergabe · Shop', exe: 'C:\\bin\\claude.exe', args: ['--flag', "it's"], preamble: ["Remove-Item -LiteralPath 'Env:X' -ErrorAction SilentlyContinue"] });
    const lines = script.split('\r\n');
    for (const name of SESSION_ENV_MARKERS) expect(script).toContain(`Remove-Item -LiteralPath 'Env:${name}' -ErrorAction SilentlyContinue`);
    const at = (needle) => lines.findIndex((l) => l.includes(needle));
    expect(at('Env:CLAUDE_CODE_CHILD_SESSION')).toBeLessThan(at("'Env:X'"));
    expect(at("'Env:X'")).toBeLessThan(at('Set-Location'));
    expect(lines).toContain("Set-Location -LiteralPath 'C:\\Büro'");
    expect(lines).toContain("& 'C:\\bin\\claude.exe' '--flag' 'it''s'");
  });

  it('takes the markers out of the environment a tab is spawned with, whatever their case', () => {
    expect(tabEnv({ PATH: 'x', CLAUDECODE: '1', Claude_Code_Child_Session: '1', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDE_CODE_OAUTH_TOKEN: 'keep' })).toEqual({ PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'keep' });
  });
});

describe('openTab', () => {
  const fakeChild = () => {
    const child = new EventEmitter();
    child.unrefs = 0;
    child.unref = () => { child.unrefs += 1; };
    return child;
  };
  const tab = () => ({ cwd: os.tmpdir(), title: 'probe', exe: 'x.exe', args: [], launchDir: fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-launch-')) });

  it('answers once the terminal process exists, and survives a late error of it', async () => {
    const child = fakeChild();
    spawn.mockImplementationOnce(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    const r = await openTab(tab());
    expect(r.ok).toBe(true);
    expect(child.unrefs).toBe(1);
    expect(fs.readFileSync(r.script, 'utf8').charCodeAt(0)).toBe(0xfeff); // BOM: PowerShell 5.1 reads the script as UTF-8
    expect(() => child.emit('error', new Error('late'))).not.toThrow();
  });

  it('rejects when the terminal could not be started, instead of claiming a tab or crashing on an unhandled error event', async () => {
    const child = fakeChild();
    spawn.mockImplementationOnce(() => { queueMicrotask(() => child.emit('error', new Error('spawn wt.exe ENOENT'))); return child; });
    await expect(openTab(tab())).rejects.toThrow(/ENOENT/);
    expect(child.unrefs).toBe(0);
  });
});
