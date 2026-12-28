import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionEnv, chooseSession, bindFollowUpSession, bindSessionAccount, hasSessionBinding, sessionAccount, refreshStale, acquireProbeLock, PROBE_LOCK_STALE_MS } from './session.mjs';
import { accountsPath } from './config.mjs';
import { writeQuota, writePid, proxyDir } from '../proxy/store.mjs';

describe('sessionEnv', () => {
  it.each([null, 'chosen'])('removes every Windows credential spelling before setting %s', (token) => {
    const env = sessionEnv({ base: { anthropic_api_key: 'foreign', Anthropic_Auth_Token: 'foreign', claude_code_oauth_token: 'foreign', CLAUDE_CODE_OAUTH_TOKEN: 'foreign', other_token: 'foreign', PATH: 'p' }, account: { id: 'demo' }, token, strip: ['OTHER_TOKEN'], platform: 'win32' });
    expect(Object.keys(env).filter((k) => /^(anthropic_api_key|anthropic_auth_token|other_token|claude_code_oauth_token)$/i.test(k))).toEqual(token ? ['CLAUDE_CODE_OAUTH_TOKEN'] : []);
    expect(env.PATH).toBe('p');
  });
  it('a token account gets the token, the tag and the proxy', () => {
    const env = sessionEnv({ base: { PATH: 'p' }, account: { id: 'konto2' }, token: 'tok', proxyPort: 4911 });
    expect(env).toMatchObject({ PATH: 'p', CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_CUSTOM_HEADERS: 'x-kaprek-account: konto2', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4911', KAPREK_ACCOUNT: 'konto2' });
  });

  it('the /login account removes an inherited token, so it really runs on /login', () => {
    const env = sessionEnv({ base: { CLAUDE_CODE_OAUTH_TOKEN: 'inherited' }, account: { id: 'konto1' }, token: null, proxyPort: null });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it('keeps other custom headers and replaces only an old kaprek tag', () => {
    const env = sessionEnv({ base: { ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a\nx-kaprek-account: old' }, account: { id: 'konto3' }, token: null, proxyPort: null });
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe('X-Team: a\nx-kaprek-account: konto3');
  });

  it('never overrides a base URL someone set on purpose', () => {
    const env = sessionEnv({ base: { ANTHROPIC_BASE_URL: 'http://gw' }, account: { id: 'konto1' }, token: null, proxyPort: 4911 });
    expect(env.ANTHROPIC_BASE_URL).toBe('http://gw');
  });
});

describe('chooseSession', () => {
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-session-'));
    fs.writeFileSync(
      accountsPath(dataDir),
      JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null }, { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' }, { id: 'konto3', tokenEnv: 'CLAUDE_TOKEN_KONTO3' }] }),
    );
  });

  it('two processes noting the same session agree, even when one finds the other\'s file still empty', () => {
    bindSessionAccount(dataDir, 'demo-race', 'konto1', { kind: 'token' });
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('');
    try {
      expect(() => bindSessionAccount(dataDir, 'demo-race', 'konto1', { kind: 'token' })).not.toThrow();
      expect(read.mock.calls.length).toBeGreaterThan(1);
    } finally {
      read.mockRestore();
    }
  });

  it('pins the full login organization and refuses changed, missing or legacy identities', () => {
    const options = { dataDir, env: {}, envFile: null, loginOrg: 'demo-org-a' };
    const first = chooseSession(options);
    bindSessionAccount(dataDir, 'demo-session', first.pick.account.id, first.identity);
    expect(chooseSession({ ...options, sessionId: 'demo-session' }).pick.account.id).toBe('konto1');
    expect(() => chooseSession({ ...options, sessionId: 'demo-session', loginOrg: 'demo-org-b' })).toThrow(/identity/i);
    expect(() => chooseSession({ ...options, sessionId: 'demo-session', loginOrg: null })).toThrow(/identity/i);
    bindSessionAccount(dataDir, 'legacy', 'konto1');
    expect(() => chooseSession({ ...options, sessionId: 'legacy' })).toThrow(/identity/i);
    const unknown = chooseSession({ ...options, loginOrg: null });
    expect(() => bindSessionAccount(dataDir, 'unknown', 'konto1', unknown.identity)).toThrow(/identity/i);
  });

  describe('an account with org and tokenEnv', () => {
    const ORG = 'aaaa1111-0000-4000-8000-000000000000';
    const OTHER = 'bbbb2222-0000-4000-8000-000000000000';
    const withToken = { CLAUDE_TOKEN_DEMO: 'tok' };
    const at = (loginOrg, env = withToken) => ({ dataDir, env, envFile: null, loginOrg });
    beforeEach(() => {
      fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo', org: 'aaaa1111', tokenEnv: 'CLAUDE_TOKEN_DEMO' }] }));
    });
    const start = (options) => {
      const s = chooseSession(options);
      bindSessionAccount(dataDir, 'demo-session', s.pick.account.id, s.identity);
      return s;
    };

    it('continues a session from its /login on the token after a /login elsewhere, and back', () => {
      expect(start(at(ORG)).env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      const away = chooseSession({ ...at(OTHER), sessionId: 'demo-session' });
      expect(away.env).toMatchObject({ KAPREK_ACCOUNT: 'demo', CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
      const back = chooseSession({ ...at(ORG), sessionId: 'demo-session' });
      expect(back.env).toMatchObject({ KAPREK_ACCOUNT: 'demo' });
      expect(back.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    });

    it('continues a session from its token on the /login of the same organization', () => {
      expect(start(at(OTHER)).env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok');
      expect(chooseSession({ ...at(ORG), sessionId: 'demo-session' }).env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    });

    it('files the same account again from either side, and nothing else', () => {
      const login = start(at(ORG));
      const token = chooseSession(at(OTHER));
      expect(() => bindSessionAccount(dataDir, 'demo-session', 'demo', token.identity)).not.toThrow();
      expect(() => bindSessionAccount(dataDir, 'demo-session', 'demo', login.identity)).not.toThrow();
      expect(() => bindSessionAccount(dataDir, 'demo-session', 'demo', { kind: 'login', org: OTHER })).toThrow(/identity/i);
      expect(() => bindSessionAccount(dataDir, 'demo-session', 'demo', { kind: 'token', org: 'bbbb2222' })).toThrow(/identity/i);
      expect(() => bindSessionAccount(dataDir, 'demo-session', 'someone-else', token.identity)).toThrow(/account/i);
      expect(sessionAccount(dataDir, 'demo-session')).toBe('demo');
    });

    it('refuses without the token, and names the variable', () => {
      start(at(ORG));
      expect(() => chooseSession({ ...at(OTHER, {}), sessionId: 'demo-session' })).toThrow(/account demo.*token \(CLAUDE_TOKEN_DEMO\) is missing/);
    });

    it('refuses once the account id stands for another organization, on the token as on the /login', () => {
      start(at(ORG));
      fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo', org: 'bbbb2222', tokenEnv: 'CLAUDE_TOKEN_DEMO' }] }));
      for (const org of [ORG, OTHER]) expect(() => chooseSession({ ...at(org), sessionId: 'demo-session' })).toThrow(/not the one the session started on/);
    });

    it('a token without an organization cannot take over a session from a /login', () => {
      start(at(ORG));
      fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo', tokenEnv: 'CLAUDE_TOKEN_DEMO' }] }));
      expect(() => chooseSession({ ...at(OTHER), sessionId: 'demo-session' })).toThrow(/identity/i);
    });
  });

  it('a token account that no longer names its organization cannot go on with a session noted with one', () => {
    const at = { dataDir, env: { CLAUDE_TOKEN_DEMO: 'demo-secret' }, envFile: null, loginOrg: null };
    const accounts = (org) => fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo', tokenEnv: 'CLAUDE_TOKEN_DEMO', ...(org ? { org } : {}) }] }));
    bindSessionAccount(dataDir, 's-with', 'demo', { kind: 'token', org: 'aaaa1111' });
    bindSessionAccount(dataDir, 's-without', 'demo', { kind: 'token' });
    accounts(null);
    expect(() => chooseSession({ ...at, sessionId: 's-with' })).toThrow(/account demo.*names no organization/);
    expect(chooseSession({ ...at, sessionId: 's-without' }).env).toMatchObject({ KAPREK_ACCOUNT: 'demo' });
    // Naming it later is a gain: a session noted without one goes on.
    accounts('aaaa1111');
    for (const sessionId of ['s-with', 's-without']) expect(chooseSession({ ...at, sessionId }).env).toMatchObject({ KAPREK_ACCOUNT: 'demo' });
  });

  it('an accounts.json without a usable entry is not a missing one', () => {
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [] }));
    expect(() => chooseSession({ dataDir, env: {}, envFile: null, loginOrg: 'aaaa1111-0000' })).toThrow(/configuration unavailable/);
  });

  it('says why a session cannot go on', () => {
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo-login', org: 'aaaa1111' }, { id: 'demo-any' }] }));
    const at = (loginOrg) => ({ dataDir, env: {}, envFile: null, loginOrg });
    bindSessionAccount(dataDir, 's-login', 'demo-login', { kind: 'login', org: 'aaaa1111-0000' });
    bindSessionAccount(dataDir, 's-any', 'demo-any', { kind: 'login', org: 'aaaa1111-0000' });
    bindSessionAccount(dataDir, 's-gone', 'demo-gone', { kind: 'token' });
    expect(() => chooseSession({ ...at('bbbb2222-0000'), sessionId: 's-login' })).toThrow(/account demo-login.*not logged in to its organization/);
    expect(() => chooseSession({ ...at('bbbb2222-0000'), sessionId: 's-any' })).toThrow(/not the one the session started on/);
    expect(() => chooseSession({ ...at(null), sessionId: 's-any' })).toThrow(/organization of the \/login on this machine is unknown/);
    expect(() => chooseSession({ ...at('aaaa1111-0000'), sessionId: 's-gone' })).toThrow(/no longer in accounts\.json/);
  });

  describe('an account kaprek leaves out of accounts.json', () => {
    const SECRET = 'sk-ant-oat01-demo-secret';
    const at = { env: { CLAUDE_TOKEN_DEMO: 'tok' }, envFile: null, loginOrg: 'aaaa1111-0000' };
    const reasonFor = (...entries) => {
      fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: entries }));
      bindSessionAccount(dataDir, 's-demo', 'demo', { kind: 'token' });
      try {
        chooseSession({ ...at, dataDir, sessionId: 's-demo' });
      } catch (err) {
        return err.message;
      }
      return null;
    };
    const wrong = [
      ['org', { id: 'demo', tokenEnv: 'CLAUDE_TOKEN_DEMO', org: SECRET }, /names it, but entry 2 is left out because its org/],
      ['tokenEnv', { id: 'demo', tokenEnv: SECRET }, /names it, but entry 2 is left out because its tokenEnv/],
      ['id', { id: `Demo ${SECRET}`, tokenEnv: 'CLAUDE_TOKEN_DEMO' }, /does not name it, but entry 2 is left out because its id is missing or not valid/],
      ['duplicate', { id: 'demo-first', tokenEnv: 'CLAUDE_TOKEN_DEMO', label: SECRET }, /does not name it, but entry 2 is left out because an entry above already has its id/],
    ];
    it.each(wrong)('is not reported as gone, but with the reason: %s', (_, entry, reason) => {
      const message = reasonFor({ id: 'demo-first' }, entry);
      expect(message).toMatch(/^the session belongs to account demo, /);
      expect(message).toMatch(reason);
      expect(message).not.toMatch(/no longer/);
      expect(message).not.toContain(SECRET);
    });

    it.each(wrong.slice(0, 3))('says so too when no valid account is left: %s', (_, entry) => {
      const message = reasonFor(null, entry);
      expect(message).toMatch(/^Claude account configuration unavailable: entry 1 is left out because .*; entry 2 is left out because its /);
      expect(message).not.toContain(SECRET);
    });

    it('names a Windows device name, which older notes may carry', () => {
      fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo-first' }, { id: 'aux' }] }));
      bindSessionAccount(dataDir, 's-aux', 'aux', { kind: 'token' });
      expect(() => chooseSession({ ...at, dataDir, sessionId: 's-aux' })).toThrow(/names it, but entry 2 is left out because its id is a Windows device name/);
    });

    it('an entry left out for another account is no reason for this one', () => {
      expect(reasonFor({ id: 'demo-first' }, { id: 'demo-other', org: 'x' })).toMatch(/no longer in accounts\.json$/);
    });
  });

  it('picks the emptiest usable account and builds its env; accounts without token are skipped', () => {
    const now = Date.parse('2026-10-02T12:00:00Z');
    writeQuota(dataDir, { seenAt: '2026-10-02T11:59:00Z', windows: { '5h': { usedPercent: 95, resetsAt: '2026-10-02T14:00:00Z' } } }, 'h', 'konto1');
    writeQuota(dataDir, { seenAt: '2026-10-02T11:59:00Z', windows: { '5h': { usedPercent: 20, resetsAt: '2026-10-02T14:00:00Z' } } }, 'h', 'konto2');
    writePid(dataDir, { pid: process.pid, port: 4911 });
    const s = chooseSession({ dataDir, env: { CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, now });
    expect(s.pick.account.id).toBe('konto2');
    expect(s.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok2', KAPREK_ACCOUNT: 'konto2', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4911' });
    expect(s.unusable).toEqual(['konto3']);
  });

  it('all full: no env, the pick says until when', () => {
    const now = Date.parse('2026-10-02T12:00:00Z');
    writeQuota(dataDir, { seenAt: 'x', windows: { '5h': { usedPercent: 100, resetsAt: '2026-10-02T13:00:00Z' } } }, 'h', 'konto1');
    const s = chooseSession({ dataDir, env: {}, envFile: null, now });
    expect(s.env).toBeNull();
    expect(s.pick).toMatchObject({ exhausted: true, retryAt: '2026-10-02T13:00:00.000Z' });
  });

  it('with probe: old and missing readings are measured first, fresh and known-full ones are left alone', () => {
    // 24.10.2026: konto3 read 23 % from two hours before and was at 100 %.
    const now = Date.now();
    const iso = (msAgo) => new Date(now - msAgo).toISOString();
    const later = new Date(now + 3600_000).toISOString();
    writeQuota(dataDir, { seenAt: iso(60_000), windows: { '5h': { usedPercent: 100, resetsAt: later } } }, 'h', 'konto1');
    writeQuota(dataDir, { seenAt: iso(5 * 60_000), windows: { '5h': { usedPercent: 79, resetsAt: later } } }, 'h', 'konto2');
    writeQuota(dataDir, { seenAt: iso(2 * 3600_000), windows: { '5h': { usedPercent: 23, resetsAt: later } } }, 'h', 'konto3');
    const probedEnvs = [];
    const probeFn = ({ env }) => {
      probedEnvs.push(env);
      return { seenAt: new Date().toISOString(), status: 'rejected', windows: { '5h': { usedPercent: 100, resetsAt: later } }, source: 'probe' };
    };
    const s = chooseSession({ dataDir, env: { CLAUDE_TOKEN_KONTO2: 'tok2', CLAUDE_TOKEN_KONTO3: 'tok3' }, envFile: null, now, probe: true, probeFn });
    expect(s.probed).toEqual([{ id: 'konto3', result: 'ok' }]);
    expect(probedEnvs[0]).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok3', KAPREK_ACCOUNT: 'konto3' });
    expect(probedEnvs[0].CLAUDE_TOKEN_KONTO2).toBeUndefined();
    expect(probedEnvs[0].ANTHROPIC_BASE_URL).toBeUndefined();
    // Without the probe this would have been konto3.
    expect(s.pick.account.id).toBe('konto2');
  });

  it('passes probeModel from accounts.json to the probe function', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-probe-model-'));
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null }], probeModel: 'example-model' }));
    const now = Date.now();
    writeQuota(dataDir, { seenAt: new Date(now - 3 * 3600_000).toISOString(), windows: { '5h': { usedPercent: 40, resetsAt: null } } }, 'h', 'konto1');
    let capturedModel;
    const probeFn = ({ model }) => {
      capturedModel = model;
      return { seenAt: new Date().toISOString(), status: 'rejected', windows: { '5h': { usedPercent: 100, resetsAt: '2999-01-01T00:00:00Z' } }, source: 'probe' };
    };
    refreshStale({ dataDir, env: {}, envFile: null, now, probeFn });
    expect(capturedModel).toBe('example-model');
  });

  it('a probe that learns nothing keeps the old reading', () => {
    const now = Date.now();
    writeQuota(dataDir, { seenAt: new Date(now - 3 * 3600_000).toISOString(), windows: { '5h': { usedPercent: 40, resetsAt: null } } }, 'h', 'konto1');
    const probed = refreshStale({ dataDir, env: {}, envFile: null, now, probeFn: () => null });
    expect(probed).toEqual([{ id: 'konto1', result: 'none' }]);
    expect(chooseSession({ dataDir, env: {}, envFile: null, now }).pick.load).toEqual({ fiveHour: 40, sevenDay: null });
  });
});

describe('bindFollowUpSession', () => {
  const ORG = 'aaaa1111-0000-4000-8000-000000000000';
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-followup-'));
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo', org: 'aaaa1111', tokenEnv: 'CLAUDE_TOKEN_DEMO' }] }));
  });
  const at = (loginOrg) => ({ dataDir, env: { CLAUDE_TOKEN_DEMO: 'demo-secret' }, envFile: null, loginOrg });

  it.each([['its /login', ORG, 'bbbb2222-0000'], ['its token', 'bbbb2222-0000', ORG]])('notes the account and the sign-in of a session started on %s', (_, started, later) => {
    const { env } = chooseSession(at(started));
    expect(env.KAPREK_ACCOUNT_IDENTITY).not.toContain('demo-secret');
    expect(bindFollowUpSession(dataDir, 'demo-next', { env })).toBe(true);
    expect(sessionAccount(dataDir, 'demo-next')).toBe('demo');
    for (const org of [started, later]) expect(chooseSession({ ...at(org), sessionId: 'demo-next' }).env).toMatchObject({ KAPREK_ACCOUNT: 'demo' });
  });

  it('notes it in the data directory the session was started with, not in the one the hook was given', () => {
    const { env } = chooseSession(at(ORG));
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-followup-hook-'));
    expect(bindFollowUpSession(hookDir, 'demo-next', { env })).toBe(true);
    expect(sessionAccount(dataDir, 'demo-next')).toBe('demo');
    expect(hasSessionBinding(hookDir, 'demo-next')).toBe(false);
    fs.writeFileSync(accountsPath(hookDir), JSON.stringify({ accounts: [{ id: 'demo' }] }));
    expect(bindFollowUpSession(hookDir, 'demo-later', { env })).toBe(true);
    expect(hasSessionBinding(hookDir, 'demo-later')).toBe(false);
    // The note itself says who, never where.
    const notes = path.join(dataDir, 'account-sessions');
    for (const f of fs.readdirSync(notes)) expect(JSON.parse(fs.readFileSync(path.join(notes, f), 'utf8')).identity).toEqual({ kind: 'login', org: ORG });
  });

  it('leaves an earlier note as it is', () => {
    bindSessionAccount(dataDir, 'demo-next', 'someone-else', { kind: 'token' });
    expect(() => bindFollowUpSession(dataDir, 'demo-next', { env: chooseSession(at(ORG)).env })).toThrow(/cannot change/);
    expect(sessionAccount(dataDir, 'demo-next')).toBe('someone-else');
  });

  it('notes nothing without accounts.json or in a session kaprek did not start on an account', () => {
    const { env } = chooseSession(at(ORG));
    expect(bindFollowUpSession(dataDir, 'demo-plain', { env: {} })).toBe(false);
    expect(bindFollowUpSession(dataDir, 'demo-plain', { env: { KAPREK_ACCOUNT: 'demo' } })).toBe(false);
    expect(bindFollowUpSession(dataDir, 'demo-plain', { env: { ...env, KAPREK_ACCOUNT_IDENTITY: '{}' } })).toBe(false);
    fs.unlinkSync(accountsPath(dataDir));
    expect(bindFollowUpSession(dataDir, 'demo-plain', { env })).toBe(false);
    expect(hasSessionBinding(dataDir, 'demo-plain')).toBe(false);
  });

  it('the token of the session kaprek was started from is not the one of the same id in another data directory', () => {
    const accounts = JSON.stringify({ accounts: [{ id: 'demo', tokenEnv: 'CLAUDE_CODE_OAUTH_TOKEN' }] });
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-followup-other-'));
    for (const d of [dataDir, otherDir]) fs.writeFileSync(accountsPath(d), accounts);
    const envFile = path.join(otherDir, 'demo.env');
    fs.writeFileSync(envFile, 'CLAUDE_CODE_OAUTH_TOKEN=other-secret\n');
    const { env } = chooseSession({ dataDir, env: { CLAUDE_CODE_OAUTH_TOKEN: 'demo-secret' }, envFile: null, loginOrg: null });
    expect(chooseSession({ dataDir, env, envFile, loginOrg: null }).env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'demo-secret' });
    expect(chooseSession({ dataDir: otherDir, env, envFile, loginOrg: null }).env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'other-secret' });
    expect(chooseSession({ dataDir: otherDir, env, envFile: null, loginOrg: null }).env).toBeNull();
  });

  it('that token is not the one of the same id either once accounts.json names another organization', () => {
    const accounts = (org) => fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'demo', org, tokenEnv: 'CLAUDE_CODE_OAUTH_TOKEN' }] }));
    const envFile = path.join(dataDir, 'demo.env');
    fs.writeFileSync(envFile, 'CLAUDE_CODE_OAUTH_TOKEN=other-secret\n');
    accounts('aaaa1111');
    const { env } = chooseSession({ dataDir, env: { CLAUDE_CODE_OAUTH_TOKEN: 'demo-secret' }, envFile: null, loginOrg: null });
    accounts('aaaa');
    expect(chooseSession({ dataDir, env, envFile, loginOrg: null }).env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'demo-secret' });
    accounts('bbbb2222');
    expect(chooseSession({ dataDir, env, envFile, loginOrg: null }).env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'other-secret' });
  });

  it('the sign-in of the session kaprek was started from does not leak into the next one', () => {
    const base = { KAPREK_ACCOUNT: 'other', KAPREK_ACCOUNT_IDENTITY: '{"kind":"login","org":"bbbb2222-0000"}' };
    fs.unlinkSync(accountsPath(dataDir));
    expect(chooseSession({ dataDir, env: base, envFile: null, loginOrg: ORG }).env).not.toHaveProperty('KAPREK_ACCOUNT_IDENTITY');
  });
});

describe('chooseSession without accounts.json', () => {
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-single-'));
  });
  const at = (loginOrg, extra = {}) => ({ dataDir, env: { CLAUDE_CODE_OAUTH_TOKEN: 'inherited' }, envFile: null, loginOrg, ...extra });

  it.each(['aaaa1111-0000', null])('runs on the /login without an identity to note, organization %s', (loginOrg) => {
    const s = chooseSession(at(loginOrg));
    expect(s.pick.account.id).toBe('konto1');
    expect(s.env).toMatchObject({ KAPREK_ACCOUNT: 'konto1' });
    expect(s.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(s.identity).toBeNull();
  });

  it('goes on with a session nobody noted', () => {
    expect(chooseSession(at(null, { sessionId: 'demo-unnoted' })).env).toMatchObject({ KAPREK_ACCOUNT: 'konto1' });
    expect(hasSessionBinding(dataDir, 'demo-unnoted')).toBe(false);
  });

  it.each(['aaaa1111-0000', 'bbbb2222-0000', null])('goes on with an old konto1 note on the /login, organization now %s', (loginOrg) => {
    bindSessionAccount(dataDir, 'demo-old', 'konto1', { kind: 'login', org: 'aaaa1111-0000' });
    const s = chooseSession(at(loginOrg, { sessionId: 'demo-old' }));
    expect(s.env).toMatchObject({ KAPREK_ACCOUNT: 'konto1' });
    expect(s.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(s.identity).toBeNull();
  });

  it('refuses a note that names another account or a token, and a damaged one', () => {
    bindSessionAccount(dataDir, 'demo-other', 'konto2', { kind: 'login', org: 'aaaa1111-0000' });
    bindSessionAccount(dataDir, 'demo-token', 'konto1', { kind: 'token' });
    bindSessionAccount(dataDir, 'demo-damaged', 'konto1', { kind: 'login', org: 'aaaa1111-0000' });
    for (const id of ['demo-other', 'demo-token']) expect(() => chooseSession(at('aaaa1111-0000', { sessionId: id }))).toThrow(/configuration unavailable/);
    const notes = path.join(dataDir, 'account-sessions');
    const damaged = fs.readdirSync(notes).find((f) => fs.readFileSync(path.join(notes, f), 'utf8').includes('demo-damaged'));
    fs.writeFileSync(path.join(notes, damaged), '{broken');
    expect(() => chooseSession(at('aaaa1111-0000', { sessionId: 'demo-damaged' }))).toThrow(/mapping missing/);
  });

  it('a broken accounts.json is not a missing one', () => {
    bindSessionAccount(dataDir, 'demo-old', 'konto1', { kind: 'login', org: 'aaaa1111-0000' });
    fs.writeFileSync(accountsPath(dataDir), '{broken');
    expect(() => chooseSession(at('aaaa1111-0000'))).toThrow(/configuration unavailable/);
    expect(() => chooseSession(at('aaaa1111-0000', { sessionId: 'demo-old' }))).toThrow(/configuration unavailable/);
  });
});

describe('council fixes: foreign credentials', () => {
  it('drops API keys and the other accounts token variables from the child env', () => {
    const env = sessionEnv({
      base: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', CLAUDE_TOKEN_KONTO3: 'other', PATH: 'p' },
      account: { id: 'konto2' },
      token: 'tok',
      proxyPort: null,
      strip: ['CLAUDE_TOKEN_KONTO2', 'CLAUDE_TOKEN_KONTO3'],
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_TOKEN_KONTO3).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok');
    expect(env.PATH).toBe('p');
  });

  it('a dropped account (malformed org) still has its token variable stripped from every child env', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-session-'));
    fs.writeFileSync(
      accountsPath(dataDir),
      JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: 'CLAUDE_TOKEN_KONTO1' }, { id: 'konto2', org: 'not hex!', tokenEnv: 'CLAUDE_TOKEN_KONTO2' }] }),
    );
    const env = { CLAUDE_TOKEN_KONTO1: 'tok' + '1', CLAUDE_TOKEN_KONTO2: 'tok' + '2', PATH: 'p' };
    const s = chooseSession({ dataDir, env, envFile: null, loginOrg: null });
    expect(s.pick.account.id).toBe('konto1');
    expect(s.env.CLAUDE_TOKEN_KONTO2).toBeUndefined();
    expect(s.env.CLAUDE_TOKEN_KONTO1).toBeUndefined();
    expect(s.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok1');
    const probedEnvs = [];
    refreshStale({ dataDir, env, envFile: null, loginOrg: null, probeFn: ({ env: e }) => (probedEnvs.push(e), null), lock: () => () => {} });
    expect(probedEnvs).toHaveLength(1);
    expect(probedEnvs[0].CLAUDE_TOKEN_KONTO2).toBeUndefined();
  });
});

describe('probe lock', () => {
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-lock-'));
    fs.writeFileSync(accountsPath(dataDir), JSON.stringify({ accounts: [{ id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' }] }));
  });
  const lockFile = () => path.join(proxyDir(dataDir), 'probe.lock');

  it('is taken and given back', () => {
    const release = acquireProbeLock(dataDir);
    expect(fs.existsSync(lockFile())).toBe(true);
    expect(acquireProbeLock(dataDir, { waitMs: 0 })).toBeNull();
    release();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('a lock older than PROBE_LOCK_STALE_MS belongs to a crashed prober and is taken over', () => {
    fs.mkdirSync(proxyDir(dataDir), { recursive: true });
    fs.writeFileSync(lockFile(), '{}');
    const old = (Date.now() - PROBE_LOCK_STALE_MS - 60_000) / 1000;
    fs.utimesSync(lockFile(), old, old);
    const release = acquireProbeLock(dataDir, { waitMs: 0 });
    expect(release).toBeTypeOf('function');
    release();
  });

  it('while someone else probes, refreshStale waits and then measures only what is still stale', () => {
    let calls = 0;
    const lock = () => {
      // the other prober filed a fresh reading while we waited
      writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 10, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto2');
      return () => {};
    };
    const probed = refreshStale({ dataDir, env: { CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, probeFn: () => (calls++, null), lock });
    expect(probed).toEqual([]);
    expect(calls).toBe(0);
  });

  it('gives up probing when the lock never comes free', () => {
    let calls = 0;
    const probed = refreshStale({ dataDir, env: { CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, probeFn: () => (calls++, null), lock: () => null });
    expect(probed).toEqual([]);
    expect(calls).toBe(0);
  });

  it('nothing stale, no lock taken', () => {
    writeQuota(dataDir, { seenAt: new Date().toISOString(), windows: { '5h': { usedPercent: 10, resetsAt: '2999-01-01T00:00:00Z' } } }, 'h', 'konto2');
    let taken = false;
    refreshStale({ dataDir, env: { CLAUDE_TOKEN_KONTO2: 'tok2' }, envFile: null, probeFn: () => null, lock: () => ((taken = true), () => {}) });
    expect(taken).toBe(false);
  });
});
