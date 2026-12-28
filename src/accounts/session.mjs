// The environment a Claude Code session starts with, for the account
// pickAccount chose. Claude Code itself does the authenticating:
// CLAUDE_CODE_OAUTH_TOKEN for a `claude setup-token` account, nothing (and
// no inherited token) for the /login account. The tag lets the proxy file the
// windows under the right account; the base URL points at the proxy only
// when one is running and nobody set a base URL on purpose.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { accountsPath, loadAccounts, resolveCredential, defaultEnvFile, loginOrgFrom } from './config.mjs';
import { pickAccount } from './pick.mjs';
import { probeAccount } from '../harness/probe-account.mjs';
import { API_CREDENTIALS, withoutVars } from '../harness/turn-env.mjs';
import { readQuotas, writeQuota, readPid, isAlive, proxyDir } from '../proxy/store.mjs';

const TAG = 'x-kaprek-account';
// Kind and organization of the sign-in a session started with, never a token.
// The SessionStart hook reads it to note a session Claude Code opened itself.
const IDENTITY_VAR = 'KAPREK_ACCOUNT_IDENTITY';
// Paperclip starts dozens of runs at once through `kaprek accounts exec
// --probe`: one of them probes, the others wait for its readings instead of
// probing the same accounts again. A lock older than this is a crashed prober.
export const PROBE_LOCK_STALE_MS = 3 * 60_000;
const PROBE_LOCK_WAIT_MS = 90_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Take <proxyDir>/probe.lock; returns a release function, or null after waitMs. */
export function acquireProbeLock(dataDir, { waitMs = PROBE_LOCK_WAIT_MS, now = Date.now, sleep = sleepSync } = {}) {
  const dir = proxyDir(dataDir);
  const file = path.join(dir, 'probe.lock');
  const until = now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() }));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(file);
        } catch {
          // already gone: a waiter took it over as stale
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
    }
    try {
      if (now() - fs.statSync(file).mtimeMs > PROBE_LOCK_STALE_MS) {
        fs.unlinkSync(file);
        continue;
      }
    } catch {
      continue;
    }
    if (now() >= until) return null;
    sleep(250);
  }
}

export function sessionEnv({ base = process.env, account, token, proxyPort, strip = [], identity = null, platform = process.platform }) {
  // An API key or bearer token outranks every subscription credential in
  // Claude Code, and the other accounts' tokens have no business in this
  // session: none of them reach the child.
  const env = withoutVars(base, [...API_CREDENTIALS, 'CLAUDE_CODE_OAUTH_TOKEN', IDENTITY_VAR, ...strip], platform);
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  const others = String(env.ANTHROPIC_CUSTOM_HEADERS ?? '')
    .split('\n')
    .filter((line) => line.trim() && !line.toLowerCase().startsWith(`${TAG}:`));
  env.ANTHROPIC_CUSTOM_HEADERS = [...others, `${TAG}: ${account.id}`].join('\n');
  if (proxyPort && !env.ANTHROPIC_BASE_URL) env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${proxyPort}`;
  env.KAPREK_ACCOUNT = account.id;
  if (identity) env[IDENTITY_VAR] = JSON.stringify(identity);
  return env;
}

function credentials(accounts, { env, envFile, loginOrg, dataDir }) {
  const tokens = new Map();
  const usable = new Set();
  const unusable = [];
  const reasons = new Map();
  for (const a of accounts) {
    const t = resolveCredential(a, { env, envFile, loginOrg, dataDir });
    if (t.usable) {
      usable.add(a.id);
      tokens.set(a.id, t.token);
    } else {
      unusable.push(a.id);
      reasons.set(a.id, t.reason);
    }
  }
  return { tokens, usable, unusable, reasons };
}

/**
 * Probe every usable account whose reading is missing or older than
 * staleMinutes, and file what came back. An account known to be full until
 * a reset still ahead is left alone: there is nothing new to learn.
 * Returns [{id, result: 'ok' | 'auth-error' | 'none'}].
 */
export function refreshStale({ dataDir, env = process.env, envFile = defaultEnvFile(), now = Date.now(), loginOrg = loginOrgFrom(), probeFn = probeAccount, lock = acquireProbeLock } = {}) {
  const { accounts, thresholds, staleMinutes, probeModel, stripEnv = [] } = loadAccounts(dataDir);
  const { tokens, usable } = credentials(accounts, { env, envFile, loginOrg, dataDir });
  const strip = [...new Set([...stripEnv, ...accounts.map((a) => a.tokenEnv).filter(Boolean)])];
  const staleRows = () =>
    pickAccount({ accounts, usable, quotas: readQuotas(dataDir), thresholds, now, staleMs: staleMinutes * 60_000 }).rows.filter((r) => r.stale && !r.full);
  if (!staleRows().length) return [];
  const release = lock(dataDir);
  // Waited too long for another prober: pick from what is there.
  if (!release) return [];
  const probed = [];
  try {
    // Read again under the lock: whoever held it may have measured already.
    for (const row of staleRows()) {
      const id = row.account.id;
      const snap = probeFn({ env: sessionEnv({ base: env, account: row.account, token: tokens.get(id), proxyPort: null, strip }), model: probeModel });
      if (snap) {
        try {
          writeQuota(dataDir, snap, undefined, id);
        } catch {
          // an unwritable data dir only costs the fresh reading
        }
      }
      probed.push({ id, result: !snap ? 'none' : snap.authError ? 'auth-error' : 'ok' });
    }
  } finally {
    release();
  }
  return probed;
}

// A session's account is immutable. Hashing the ID keeps arbitrary CLI IDs
// out of filesystem paths; only the ID and account name are stored, never credentials.
function bindingPath(dataDir, sessionId) {
  const key = createHash('sha256').update(sessionId).digest('hex');
  return path.join(dataDir, 'account-sessions', `${key}.json`);
}

function sessionBinding(dataDir, sessionId) {
  try {
    const file = bindingPath(dataDir, sessionId);
    let text = fs.readFileSync(file, 'utf8');
    // The turn and the SessionStart hook note the same session at once: an
    // empty file was created a moment ago and is being written.
    for (let i = 0; !text && i < 20; i++) {
      sleepSync(10);
      text = fs.readFileSync(file, 'utf8');
    }
    const saved = JSON.parse(text);
    if (saved.sessionId === sessionId && typeof saved.accountId === 'string' && saved.accountId) return saved;
  } catch {
    // Missing or damaged bindings must never lead to another account.
  }
  throw new Error('Claude session account mapping missing; automatic continuation refused');
}

export function sessionAccount(dataDir, sessionId) {
  return sessionBinding(dataDir, sessionId).accountId;
}

/** The sign-in a session was noted with. Throws like sessionAccount when there is no note. */
export function sessionIdentity(dataDir, sessionId) {
  return sessionBinding(dataDir, sessionId).identity;
}

/** Whether kaprek has noted an account for this session, readable or not. */
export function hasSessionBinding(dataDir, sessionId) {
  return fs.existsSync(bindingPath(dataDir, sessionId));
}

// An account with `org` and `tokenEnv` runs on the /login where that
// organization is logged in and on its token everywhere else. Both are the
// same account, so a session may move between them. What it must not do is
// follow the machine's /login to another organization.
export function sameIdentity(saved, current) {
  const logins = [saved, current].filter((i) => i?.kind === 'login');
  if (logins.some((i) => !i.org)) return false;
  if (logins.length === 2) return saved.org === current.org;
  // A token names its organization only by the prefix in accounts.json.
  const token = saved?.kind === 'login' ? current : saved;
  if (logins.length === 1) return Boolean(token?.org) && logins[0].org.startsWith(token.org);
  if (!saved?.org) return true;
  // The organization was dropped from accounts.json: the token there now may
  // be another subscription's.
  if (!current?.org) return false;
  return saved.org.startsWith(current.org) || current.org.startsWith(saved.org);
}

/** Notes the account of a session. True when this call wrote the note, false when the same one was there. */
export function bindSessionAccount(dataDir, sessionId, accountId, identity) {
  if (identity?.kind === 'login' && !identity.org) throw new Error('Claude login identity unknown; session binding refused');
  const file = bindingPath(dataDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify({ sessionId, accountId, identity }), { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (sessionAccount(dataDir, sessionId) !== accountId) throw new Error('Claude session account cannot change');
    if (!sameIdentity(sessionBinding(dataDir, sessionId).identity, identity)) throw new Error('Claude login identity cannot change');
    return false;
  }
}

/** Takes back the note this process wrote for a session that then never started. */
export function dropSessionBinding(dataDir, sessionId) {
  fs.rmSync(bindingPath(dataDir, sessionId), { force: true });
}

/**
 * Note the account of a session Claude Code opened itself. After /clear and
 * /branch the same process goes on under a new session ID, so the new session
 * is on the account the process was started with. `env` is the environment of
 * the SessionStart hook, which Claude Code hands down. It also says in which
 * data directory the session was noted: `accounts exec --data-dir` names one
 * the hook does not hear of. Without accounts.json, or in a session kaprek did
 * not start, there is nothing to note.
 */
export function bindFollowUpSession(dataDir, sessionId, { env = process.env } = {}) {
  if (!env.KAPREK_ACCOUNT || !env[IDENTITY_VAR]) return false;
  const { kind, org, dataDir: notedIn = dataDir } = JSON.parse(env[IDENTITY_VAR]);
  if (!['login', 'token'].includes(kind) || !fs.existsSync(accountsPath(notedIn))) return false;
  bindSessionAccount(notedIn, sessionId, env.KAPREK_ACCOUNT, { kind, ...(org ? { org } : {}) });
  return true;
}

// Why loadAccounts leaves an entry out. `kaprek accounts` says the same in
// German (src/cli/accounts.mjs). Never the wrong value itself: it may be a
// token pasted into the wrong place.
const LEFT_OUT = {
  id: 'its id is missing or not valid (up to 32 characters of a-z, 0-9, _ and -, the first a letter or a digit)',
  reserved: 'its id is a Windows device name',
  duplicate: 'an entry above already has its id',
  tokenEnv: 'its tokenEnv is not the name of an environment variable (A-Z, 0-9 and _); the token itself does not belong in that file',
  org: 'its org is not the start of an organization id (at least 4 characters of 0-9, a-f and -)',
};
const leftOut = (dropped) => dropped.map((d) => `entry ${d.position} is left out because ${LEFT_OUT[d.reason]}`).join('; ');

/** Why the account of a noted session is not among the accounts of accounts.json. */
function whyMissing(accountId, dropped) {
  const own = dropped.filter((d) => d.id === accountId);
  if (own.length) return `accounts.json names it, but ${leftOut(own)}`;
  // With a mistyped id, its entry stands there under another name.
  const other = dropped.filter((d) => d.reason === 'id' || d.reason === 'duplicate');
  return other.length ? `accounts.json does not name it, but ${leftOut(other)}` : 'it is no longer in accounts.json';
}

/**
 * Load accounts, check credentials, read the windows (fresh ones with `probe`), pick, and build the env.
 * `identity` is null without accounts.json (`configured` false): there is one
 * account, the /login, and callers note nothing about the session. `accountId`
 * is the account of the session asked for, also while that account is full.
 */
export function chooseSession({ dataDir, env = process.env, envFile = defaultEnvFile(), now = Date.now(), loginOrg = loginOrgFrom(), probe = false, probeFn, sessionId } = {}) {
  const { accounts, thresholds, staleMinutes, configured, stripEnv = [], dropped } = loadAccounts(dataDir);
  const single = !configured && !fs.existsSync(accountsPath(dataDir));
  const binding = sessionId && (!single || hasSessionBinding(dataDir, sessionId)) ? sessionBinding(dataDir, sessionId) : null;
  const accountId = binding?.accountId;
  // Without accounts.json, konto1 is the /login. A note naming it was written
  // by a kaprek that noted every session. Any other note needs its account back.
  const onLogin = !binding || (accountId === accounts[0].id && binding.identity?.kind === 'login');
  if (!configured && !(single && onLogin)) throw new Error(`Claude account configuration unavailable${dropped.length ? `: ${leftOut(dropped)}` : ''}`);
  const candidates = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
  const { tokens, usable, unusable, reasons } = credentials(accounts, { env, envFile, loginOrg, dataDir });
  const identityFor = (account) => tokens.get(account.id)
    ? { kind: 'token', ...(account.org ? { org: account.org } : {}) }
    : { kind: 'login', org: loginOrg?.toLowerCase() || null };
  if (binding && !single) {
    const account = candidates[0];
    const current = account && usable.has(account.id) ? identityFor(account) : null;
    const why = !account ? whyMissing(accountId, dropped)
      : reasons.get(account.id) === 'no-token' ? `its token (${account.tokenEnv}) is missing${account.org ? ' and this machine is not logged in to its organization' : ''}`
      : reasons.has(account.id) ? 'this machine is not logged in to its organization'
      : current.kind === 'login' && !current.org ? 'the organization of the /login on this machine is unknown'
      : sameIdentity(binding.identity, current) ? null
      : !binding.identity?.org ? 'the session was saved without its organization'
      : !current.org ? 'accounts.json names no organization for it, and the session was saved with one'
      : 'the organization behind it is not the one the session started on';
    if (why) throw new Error(`the session belongs to account ${accountId}, whose identity cannot be confirmed: ${why}`);
  }
  // Validate the binding before a probe can start any process.
  const probed = probe ? refreshStale({ dataDir, env, envFile, now, loginOrg, ...(probeFn ? { probeFn } : {}) }) : [];
  const pick = pickAccount({ accounts: candidates, usable, quotas: readQuotas(dataDir), thresholds, now, staleMs: staleMinutes * 60_000 });
  const pid = readPid(dataDir);
  const proxyPort = pid && isAlive(pid.pid) ? pid.port : null;
  const strip = [...new Set([...stripEnv, ...accounts.map((a) => a.tokenEnv).filter(Boolean)])];
  const identity = pick.account && !single ? identityFor(pick.account) : null;
  const sessionEnvironment = pick.account ? sessionEnv({ base: env, account: pick.account, token: tokens.get(pick.account.id), proxyPort, strip, identity: identity && { ...identity, dataDir: path.resolve(dataDir) } }) : null;
  return { pick, env: sessionEnvironment, identity, configured, accountId: sessionId ? candidates[0].id : null, unusable, proxyPort, probed };
}
