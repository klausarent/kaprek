import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAccounts, parseEnvFile, resolveToken, resolveCredential, accountsPath } from './config.mjs';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-acc-'));
});

describe('loadAccounts', () => {
  it('returns one default /login account when accounts.json is missing', () => {
    expect(loadAccounts(dir)).toEqual({
      thresholds: { fiveHour: 90, sevenDay: 95, full: 99 },
      staleMinutes: 30,
      probeModel: 'haiku',
      accounts: [{ id: 'konto1', label: 'Konto 1', tokenEnv: null }],
      configured: false,
      stripEnv: [],
      dropped: [],
    });
  });

  it('reads accounts and thresholds, dropping malformed entries and duplicate ids', () => {
    fs.writeFileSync(
      accountsPath(dir),
      JSON.stringify({
        thresholds: { fiveHour: 80 },
        accounts: [
          { id: 'konto1', label: 'Haupt', tokenEnv: null },
          { id: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' },
          { id: 'konto2', tokenEnv: 'DUP' },
          { id: 'bad id!', tokenEnv: 'X' },
          { label: 'no id' },
          { id: 'konto3', tokenEnv: 'lower-case is not an env name' },
        ],
      }),
    );
    const out = loadAccounts(dir);
    expect(out.configured).toBe(true);
    expect(out.thresholds).toEqual({ fiveHour: 80, sevenDay: 95, full: 99 });
    expect(out.accounts).toEqual([
      { id: 'konto1', label: 'Haupt', tokenEnv: null },
      { id: 'konto2', label: 'konto2', tokenEnv: 'CLAUDE_TOKEN_KONTO2' },
    ]);
    // Dropped and duplicate entries still name variables a session must not inherit.
    expect(out.stripEnv).toEqual(['CLAUDE_TOKEN_KONTO2', 'DUP', 'X']);
  });

  it('says which entries it left out and why, without the value that was wrong', () => {
    const good = { id: 'konto1', tokenEnv: null, org: '0a1b2c3d' };
    const bad = [
      { id: 'konto2', tokenEnv: null, org: 'demo-org' },
      { id: 'konto3', tokenEnv: 'sk-ant-oat01-SECRET' },
      { id: 'sk-ant-oat01-SECRET!' },
      { id: 'nul' },
      { id: 'konto1' },
      null,
    ];
    fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: [good, ...bad] }));
    const { dropped } = loadAccounts(dir);
    expect(dropped).toEqual([
      { position: 2, id: 'konto2', reason: 'org' },
      { position: 3, id: 'konto3', reason: 'tokenEnv' },
      { position: 4, id: null, reason: 'id' },
      { position: 5, id: 'nul', reason: 'reserved' },
      { position: 6, id: 'konto1', reason: 'duplicate' },
      { position: 7, id: null, reason: 'id' },
    ]);
    fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: bad.slice(0, 1) }));
    expect(loadAccounts(dir)).toMatchObject({ configured: false, dropped: [{ position: 1, id: 'konto2', reason: 'org' }] });
  });

  it('falls back to the default on broken JSON', () => {
    fs.writeFileSync(accountsPath(dir), '{');
    expect(loadAccounts(dir).configured).toBe(false);
    expect(loadAccounts(dir).probeModel).toBe('haiku');
  });

  it('defaults probeModel to haiku when accounts.json has no probeModel field', () => {
    fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null }] }));
    expect(loadAccounts(dir).probeModel).toBe('haiku');
  });

  it('accepts a valid probeModel string', () => {
    fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null }], probeModel: 'example-model' }));
    expect(loadAccounts(dir).probeModel).toBe('example-model');
  });

  it('falls back to haiku for invalid probeModel values', () => {
    for (const bad of ['a b', 'x"&calc', 42, '']) {
      fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null }], probeModel: bad }));
      expect(loadAccounts(dir).probeModel).toBe('haiku');
    }
  });
});

describe('parseEnvFile', () => {
  it('reads KEY=VALUE lines, strips CRLF, quotes and comments', () => {
    const text = '# c\r\nCLAUDE_TOKEN_KONTO2="sk-ant-oat01-abc"\r\nexport OTHER=1\r\nEMPTY=\r\nBROKEN LINE\r\n';
    expect(parseEnvFile(text)).toEqual({ CLAUDE_TOKEN_KONTO2: 'sk-ant-oat01-abc', OTHER: '1', EMPTY: '' });
  });
});

describe('resolveToken', () => {
  it('null tokenEnv means the /login credential: no token, but usable', () => {
    expect(resolveToken({ tokenEnv: null }, { env: {}, envFile: null })).toEqual({ usable: true, token: null });
  });

  it('prefers the process env, then the .env file, and trims', () => {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'CLAUDE_TOKEN_KONTO2=from-file\r\n');
    expect(resolveToken({ tokenEnv: 'CLAUDE_TOKEN_KONTO2' }, { env: { CLAUDE_TOKEN_KONTO2: ' from-env\r' }, envFile })).toEqual({ usable: true, token: 'from-env' });
    expect(resolveToken({ tokenEnv: 'CLAUDE_TOKEN_KONTO2' }, { env: {}, envFile })).toEqual({ usable: true, token: 'from-file' });
  });

  it('strips only a matching pair of quotes', () => {
    expect(resolveToken({ tokenEnv: 'T' }, { env: { T: '"abc"' }, envFile: null }).token).toBe('abc');
    expect(resolveToken({ tokenEnv: 'T' }, { env: { T: "'abc'" }, envFile: null }).token).toBe('abc');
    expect(resolveToken({ tokenEnv: 'T' }, { env: { T: 'abc"' }, envFile: null }).token).toBe('abc"');
  });

  it('does not take the token kaprek gave the session it runs in for the one of another account', () => {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'CLAUDE_CODE_OAUTH_TOKEN=own-token\n');
    const account = { id: 'demo-a', tokenEnv: 'CLAUDE_CODE_OAUTH_TOKEN' };
    const inside = (id) => ({ CLAUDE_CODE_OAUTH_TOKEN: 'inherited', KAPREK_ACCOUNT: id });
    expect(resolveToken(account, { env: inside('demo-b'), envFile })).toEqual({ usable: true, token: 'own-token' });
    expect(resolveToken(account, { env: inside('demo-b'), envFile: null })).toEqual({ usable: false, token: null });
    expect(resolveToken(account, { env: inside('demo-a'), envFile })).toEqual({ usable: true, token: 'inherited' });
    expect(resolveToken({ id: 'demo-a', tokenEnv: 'T' }, { env: { ...inside('demo-b'), T: 'named' }, envFile: null }).token).toBe('named');
    // The same id in another data directory is another account.
    const from = (dataDir) => ({ ...inside('demo-a'), KAPREK_ACCOUNT_IDENTITY: JSON.stringify({ kind: 'token', dataDir }) });
    expect(resolveToken(account, { env: from(path.join(dir, 'x')), envFile, dataDir: path.join(dir, 'y') })).toEqual({ usable: true, token: 'own-token' });
    expect(resolveToken(account, { env: from(path.join(dir, 'x')), envFile, dataDir: path.join(dir, 'x') })).toEqual({ usable: true, token: 'inherited' });
  });

  it('a named but missing token makes the account unusable', () => {
    expect(resolveToken({ tokenEnv: 'CLAUDE_TOKEN_KONTO3' }, { env: {}, envFile: path.join(dir, 'missing.env') })).toEqual({ usable: false, token: null });
  });
});

describe('accounts bound to an organization', () => {
  it('keeps an org prefix and drops an account whose org is malformed', () => {
    fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: [{ id: 'konto1', tokenEnv: null, org: '0a1b2c3d' }, { id: 'konto2', tokenEnv: null, org: 'not hex!' }] }));
    expect(loadAccounts(dir).accounts).toEqual([
      { id: 'konto1', label: 'konto1', tokenEnv: null, org: '0a1b2c3d' },
    ]);
  });

  it('a /login account bound to another organization is not usable on this machine', () => {
    const opts = { env: {}, envFile: null, loginOrg: '9f8e7d6c-aaaa' };
    expect(resolveCredential({ tokenEnv: null, org: '0a1b2c3d' }, opts)).toEqual({ usable: false, token: null, reason: 'other-login' });
    expect(resolveCredential({ tokenEnv: null, org: '9f8e7d6c' }, opts)).toEqual({ usable: true, token: null, reason: null });
    expect(resolveCredential({ tokenEnv: null }, opts)).toEqual({ usable: true, token: null, reason: null });
    expect(resolveCredential({ tokenEnv: 'T' }, { ...opts, env: { T: 'x' } })).toEqual({ usable: true, token: 'x', reason: null });
    expect(resolveCredential({ tokenEnv: 'T' }, opts)).toEqual({ usable: false, token: null, reason: 'no-token' });
  });
});

describe('council fixes: config edge cases', () => {
  it('an org-bound /login account is not usable when the login org cannot be read', () => {
    expect(resolveCredential({ tokenEnv: null, org: '0a1b2c3d' }, { env: {}, envFile: null, loginOrg: null })).toEqual({ usable: false, token: null, reason: 'other-login' });
  });
  it('strips a UTF-8 BOM from .env', () => {
    expect(parseEnvFile('﻿CLAUDE_TOKEN_KONTO2=abc\n')).toEqual({ CLAUDE_TOKEN_KONTO2: 'abc' });
  });
  it('rejects Windows device names as account ids', () => {
    fs.writeFileSync(accountsPath(dir), JSON.stringify({ accounts: [{ id: 'con', tokenEnv: null }, { id: 'nul' }, { id: 'com1' }, { id: 'konto1' }] }));
    expect(loadAccounts(dir).accounts.map((a) => a.id)).toEqual(['konto1']);
  });
});

describe('an account with both org and token', () => {
  const acc = { tokenEnv: 'CLAUDE_TOKEN_KONTO1', org: '0a1b2c3d' };
  it('uses the /login where its organization is logged in, even without the token', () => {
    expect(resolveCredential(acc, { env: {}, envFile: null, loginOrg: '0a1b2c3d-xxxx' })).toEqual({ usable: true, token: null, reason: null });
  });
  it('uses the token on a machine logged in to another account', () => {
    expect(resolveCredential(acc, { env: { CLAUDE_TOKEN_KONTO1: 't1' }, envFile: null, loginOrg: '9f8e7d6c-xxxx' })).toEqual({ usable: true, token: 't1', reason: null });
    expect(resolveCredential(acc, { env: {}, envFile: null, loginOrg: '9f8e7d6c-xxxx' })).toEqual({ usable: false, token: null, reason: 'no-token' });
  });
});
