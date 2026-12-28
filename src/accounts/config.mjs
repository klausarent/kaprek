// Which Claude accounts kaprek may start sessions on.
//
// <dataDir>/accounts.json names them; it holds no secrets. An account is
// either the /login credential of the Claude config dir (tokenEnv: null) or
// a long-lived token from `claude setup-token`, read at launch time from the
// named environment variable or from ~/.env. The token is handed to Claude
// Code as CLAUDE_CODE_OAUTH_TOKEN and never logged, stored or forwarded by
// kaprek itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PROBE_MODEL } from '../harness/probe-account.mjs';

export const DEFAULT_THRESHOLDS = { fiveHour: 90, sevenDay: 95, full: 99 };
// A reading older than this is re-measured by `kaprek accounts pick --probe`.
export const DEFAULT_STALE_MINUTES = 30;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const ORG_RE = /^[0-9a-f][0-9a-f-]{3,35}$/;
// Windows device names: quota/<id>.json must be a creatable file.
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
// Tight pattern: the value ends up as a CLI argument under cmd.exe on
// Windows (useShell in probe-account.mjs). No spaces, no quotes, no shell
// metacharacters; aliases, full model ids and context suffixes in brackets
// are allowed.
const PROBE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

export function accountsPath(dataDir) {
  return path.join(dataDir, 'accounts.json');
}

function percent(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100 ? value : fallback;
}

function minutes(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 1440 ? value : fallback;
}

function probeModel(value) {
  return typeof value === 'string' && PROBE_MODEL_RE.test(value) ? value : DEFAULT_PROBE_MODEL;
}

/**
 * What accounts.json names and may be used. `dropped` lists the entries left
 * out: `position` in the file (from 1), `id` when it is a valid one, `reason`
 * ('id' | 'reserved' | 'duplicate' | 'tokenEnv' | 'org'). Never the value that
 * was wrong: it may be a token pasted into the wrong place.
 */
export function loadAccounts(dataDir) {
  const fallback = { thresholds: { ...DEFAULT_THRESHOLDS }, staleMinutes: DEFAULT_STALE_MINUTES, probeModel: DEFAULT_PROBE_MODEL, accounts: [{ id: 'konto1', label: 'Konto 1', tokenEnv: null }], configured: false };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(accountsPath(dataDir), 'utf8'));
  } catch {
    return { ...fallback, stripEnv: [], dropped: [] };
  }
  // Every syntactically valid tokenEnv in the file, including those of
  // dropped or duplicate entries: a session on one account must never inherit
  // another account's token, even one this loader refused to use.
  const stripEnv = [...new Set((Array.isArray(raw?.accounts) ? raw.accounts : [])
    .map((a) => a?.tokenEnv)
    .filter((name) => typeof name === 'string' && ENV_NAME_RE.test(name)))];
  const seen = new Set();
  const accounts = [];
  const dropped = [];
  for (const [i, a] of (Array.isArray(raw?.accounts) ? raw.accounts : []).entries()) {
    const drop = (reason) => dropped.push({ position: i + 1, id: reason === 'id' ? null : a.id, reason });
    if (!a || typeof a.id !== 'string' || !ID_RE.test(a.id)) { drop('id'); continue; }
    if (RESERVED_RE.test(a.id)) { drop('reserved'); continue; }
    if (seen.has(a.id)) { drop('duplicate'); continue; }
    const tokenEnv = a.tokenEnv === null || a.tokenEnv === undefined ? null : a.tokenEnv;
    if (tokenEnv !== null && (typeof tokenEnv !== 'string' || !ENV_NAME_RE.test(tokenEnv))) { drop('tokenEnv'); continue; }
    const entry = { id: a.id, label: typeof a.label === 'string' && a.label.trim() ? a.label.trim() : a.id, tokenEnv };
    // org: the organization id (or a prefix of it) this account is. Needed for
    // /login accounts when the data dir is shared between machines that are
    // logged in to different accounts.
    // A configured but malformed org drops the account: silently unbinding it
    // would let it run under whatever login the machine has.
    if (a.org !== null && a.org !== undefined) {
      if (typeof a.org !== 'string' || !ORG_RE.test(a.org.toLowerCase())) { drop('org'); continue; }
      entry.org = a.org.toLowerCase();
    }
    seen.add(a.id);
    accounts.push(entry);
  }
  if (accounts.length === 0) return { ...fallback, stripEnv, dropped };
  const t = raw?.thresholds ?? {};
  return {
    thresholds: {
      fiveHour: percent(t.fiveHour, DEFAULT_THRESHOLDS.fiveHour),
      sevenDay: percent(t.sevenDay, DEFAULT_THRESHOLDS.sevenDay),
      full: percent(t.full, DEFAULT_THRESHOLDS.full),
    },
    staleMinutes: minutes(raw?.staleMinutes, DEFAULT_STALE_MINUTES),
    probeModel: probeModel(raw?.probeModel),
    accounts,
    configured: true,
    stripEnv,
    dropped,
  };
}

/** KEY=VALUE lines of a dotenv file. Comments, `export ` prefixes, CRLF and surrounding quotes are dropped. */
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}

export function defaultEnvFile(home = os.homedir()) {
  return path.join(home, '.env');
}

/**
 * Whether CLAUDE_CODE_OAUTH_TOKEN in `env` is what kaprek gave a session of
 * another account. The same id is another account in another data directory,
 * and once accounts.json names another organization for it.
 */
function isOthersToken(env, account, dataDir) {
  if (!env.KAPREK_ACCOUNT) return false;
  if (env.KAPREK_ACCOUNT !== account.id) return true;
  let from = null;
  try {
    from = JSON.parse(env.KAPREK_ACCOUNT_IDENTITY);
  } catch {
    // Started without accounts.json, or by an older kaprek.
  }
  if (dataDir && from?.dataDir && path.relative(from.dataDir, path.resolve(dataDir)) !== '') return true;
  return Boolean(from?.org && account.org) && !from.org.startsWith(account.org) && !account.org.startsWith(from.org);
}

/**
 * The credential for one account. `token: null, usable: true` is the /login
 * credential; a named variable that is empty everywhere makes it unusable.
 */
export function resolveToken(account, { env = process.env, envFile = defaultEnvFile(), dataDir = null } = {}) {
  if (!account?.tokenEnv) return { usable: true, token: null };
  const clean = (v) => {
    if (typeof v !== 'string') return '';
    const s = v.replace(/[\r\n]/g, '').trim();
    // Only a matching pair of quotes is quoting; a lone one belongs to the value.
    return s.length >= 2 && /^(["']).*\1$/.test(s) ? s.slice(1, -1) : s;
  };
  // Inside a session kaprek started, this variable holds the token of that
  // session's account, whichever account names the variable.
  let token = account.tokenEnv === 'CLAUDE_CODE_OAUTH_TOKEN' && isOthersToken(env, account, dataDir) ? '' : clean(env[account.tokenEnv]);
  if (!token && envFile) {
    try {
      token = clean(parseEnvFile(fs.readFileSync(envFile, 'utf8'))[account.tokenEnv]);
    } catch {
      token = '';
    }
  }
  return token ? { usable: true, token } : { usable: false, token: null };
}

/** Where Claude Code keeps .claude.json: in CLAUDE_CONFIG_DIR when set, else the home dir. */
export function defaultClaudeJsonPath({ env = process.env, homedir = os.homedir() } = {}) {
  const dir = typeof env.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  return dir ? path.join(path.resolve(dir), '.claude.json') : path.join(homedir, '.claude.json');
}

/** The organization the /login credential of this machine belongs to, or null. */
export function loginOrgFrom(claudeJsonPath = defaultClaudeJsonPath()) {
  try {
    const org = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'))?.oauthAccount?.organizationUuid;
    return typeof org === 'string' && org ? org.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Can this machine start a session on `account`? A token account needs its
 * token; a /login account bound to an organization only counts where that
 * organization is the one logged in.
 */
export function resolveCredential(account, { env = process.env, envFile = defaultEnvFile(), loginOrg = loginOrgFrom(), dataDir = null } = {}) {
  if (!account?.tokenEnv) {
    // Fail closed: an org-bound account is only usable where that org is known to be logged in.
    if (account?.org && !(loginOrg && loginOrg.toLowerCase().startsWith(account.org))) return { usable: false, token: null, reason: 'other-login' };
    return { usable: true, token: null, reason: null };
  }
  // Token account bound to an organization: on the machine logged in to that
  // organization the /login is used (claude.ai connectors and all), the token
  // only elsewhere.
  if (account.org && loginOrg && loginOrg.toLowerCase().startsWith(account.org)) return { usable: true, token: null, reason: null };
  const t = resolveToken(account, { env, envFile, dataDir });
  return t.usable ? { ...t, reason: null } : { ...t, reason: 'no-token' };
}
