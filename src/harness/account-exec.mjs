// `kaprek accounts exec [--probe] -- <command> [args…]` — run an agent process
// (Paperclip's claude-agent-acp, 25.10.2026) on the Claude account with the
// most room left, and file what the run learns about that account.
//
// The pick and the environment come from chooseSession (src/accounts/session.mjs):
// CLAUDE_CODE_OAUTH_TOKEN for a token account, the /login for the login
// account. If kaprek cannot pick, it refuses to start: inherited credentials
// must never turn a failed selection into a different account.
//
// stdin and stdout are relayed byte for byte (they carry the ACP JSON-RPC
// stream); stderr is inherited, and kaprek's own notes go there. Requests
// that open a session (session/load, session/resume, session/fork) or address
// one this child has not opened are checked against the session's saved
// account; a refused request gets a JSON-RPC error answer on stdout, and the
// agent with its other sessions keeps running. Answers to session/new and
// session/fork bind the new session ID to the account. While relaying, every
// stdout line that carries one of claude-agent-acp's markers is read:
//   _claude/rateLimit                  the account's windows → quota file
//   jetbrains.air.sessionFailure       category 'limit' without actions
//                                      (quota_exhausted) → filed 'rejected',
//                                      so the next run (and Paperclip's own
//                                      retry) picks another account;
//                                      category 'access' → filed auth-error.
import fs from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { chooseSession, bindSessionAccount, dropSessionBinding, sameIdentity, sessionIdentity } from '../accounts/session.mjs';
import { readContinuation, mentionsContinuation, unclearToShim } from '../accounts/continuation.mjs';
import { accountsPath, defaultEnvFile, loginOrgFrom } from '../accounts/config.mjs';
import { readQuotas, writeQuota, isAlive } from '../proxy/store.mjs';
import { snapshotFromRateLimit } from './probe-account.mjs';
import { resolveCommand, spawnParams } from './cmd-shim.mjs';

const RATE_KEY = '_claude/rateLimit';
const FAILURE_KEY = 'sessionFailure';
// A run streams a rate-limit reading with every model answer; the file needs one now and then.
const WRITE_EVERY_MS = 15_000;
const PARENT_CHECK_MS = 5_000;
// Lines up to this size are parsed whole; longer ones are judged by their head.
const LINE_LIMIT = 16 * 1024 * 1024;
// Requests that open an existing session in the child: always checked.
const OPENS = new Set(['session/load', 'session/resume', 'session/fork']);
// Requests for which claude-agent-acp starts Claude Code with the options
// the client put into params._meta.claudeCode.options.
const STARTS = new Set(['session/new', ...OPENS]);
const UNKNOWN = Symbol('unknown');

/**
 * Reads the top-level `id`, `method`, `params` and `params.sessionId` from
 * the visible start of a JSON object that is too long to buffer. A field
 * counts only when its whole value is visible; a repeated field marks the
 * line `duplicate`. `paramsComplete`: params was read to its end.
 */
export function scanHead(text) {
  const fields = new Map();
  const out = { fields, duplicate: false, paramsComplete: false };
  const n = text.length;
  let i = 0;
  const ws = () => { while (i < n && ' \t\r\n'.includes(text[i])) i++; };
  const stringEnd = (from) => {
    let j = from + 1;
    while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    return j < n ? j + 1 : -1;
  };
  const set = (key, value) => {
    if (fields.has(key)) out.duplicate = true;
    fields.set(key, value);
  };
  const skipContainer = () => {
    let depth = 0;
    while (i < n) {
      const c = text[i];
      if (c === '"') {
        const e = stringEnd(i);
        if (e < 0) return false;
        i = e;
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if ((c === '}' || c === ']') && --depth === 0) { i++; return true; }
      i++;
    }
    return false;
  };
  const object = (prefix) => {
    i++; // '{'
    for (;;) {
      ws();
      if (i >= n) return false;
      if (text[i] === '}') { i++; return true; }
      if (text[i] !== '"') return false;
      const ke = stringEnd(i);
      if (ke < 0) return false;
      const key = prefix + JSON.parse(text.slice(i, ke));
      i = ke;
      ws();
      if (text[i] !== ':') return false;
      i++;
      ws();
      if (i >= n) return false;
      const c = text[i];
      if (c === '"') {
        const e = stringEnd(i);
        if (e < 0) return false;
        set(key, JSON.parse(text.slice(i, e)));
        i = e;
      } else if (c === '{' && key === 'params') {
        set(key, 'object');
        if (!object('params.')) return false;
        out.paramsComplete = true;
      } else if (c === '{' || c === '[') {
        if (!skipContainer()) return false;
        set(key, UNKNOWN);
      } else {
        const m = /^(?:-?\d[\d.eE+-]*|true|false|null)/.exec(text.slice(i, i + 64));
        if (!m || i + m[0].length >= n) return false;
        set(key, JSON.parse(m[0]));
        i += m[0].length;
      }
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return true; }
      return false;
    }
  };
  try {
    ws();
    if (text[i] === '{') object('');
  } catch {
    // An unreadable key or value ends the head.
  }
  return out;
}

function findKey(obj, key, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const v of Object.values(obj)) {
    const hit = findKey(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * What one stdout line says about the account: [] for almost every line.
 * Only lines carrying a marker are parsed, so the relay stays cheap for the
 * large tool results that pass through.
 */
export function scanLine(line) {
  const hasRate = line.includes(RATE_KEY);
  const hasFailure = line.includes(FAILURE_KEY);
  if (!hasRate && !hasFailure) return [];
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return [];
  }
  const events = [];
  const info = hasRate ? findKey(msg, RATE_KEY) : undefined;
  if (info && typeof info === 'object') events.push({ type: 'rate', info });
  const failure = hasFailure ? findKey(findKey(msg, 'air'), FAILURE_KEY) : undefined;
  if (failure && typeof failure === 'object' && failure.severity === 'error') {
    const actions = Array.isArray(failure.actions) ? failure.actions : [];
    // limit + no actions = quota_exhausted; budget/context limits offer a new session, a 429 a retry.
    if (failure.category === 'limit' && actions.length === 0) events.push({ type: 'limit', title: String(failure.title ?? '') });
    if (failure.category === 'access') events.push({ type: 'auth', title: String(failure.title ?? '') });
  }
  return events;
}

/** Files readings for one account; rate readings at most every WRITE_EVERY_MS, verdicts at once. */
export function quotaRecorder({ dataDir, accountId, now = Date.now, write = writeQuota, read = readQuotas }) {
  let pending = null;
  let lastWrite = -Infinity;
  let lastWindows = null;
  let verdict = false;
  const file = (snap) => {
    try {
      write(dataDir, snap, undefined, accountId);
    } catch {
      // an unwritable data dir only costs the reading
    }
  };
  const flush = () => {
    if (pending && !verdict) file(pending);
    if (pending) lastWrite = now();
    pending = null;
  };
  return {
    event(e) {
      const seenAt = new Date(now()).toISOString();
      if (e.type === 'rate') {
        const snap = snapshotFromRateLimit(e.info, { seenAt, source: 'exec' });
        if (!snap) return;
        lastWindows = snap.windows;
        if (snap.status === 'rejected') {
          file(snap);
          verdict = true;
          pending = null;
          return;
        }
        // A model answer after a verdict: the account works again.
        verdict = false;
        pending = snap;
        if (now() - lastWrite >= WRITE_EVERY_MS) flush();
        return;
      }
      if (e.type === 'limit') {
        let windows = lastWindows;
        if (!windows) {
          try {
            windows = read(dataDir).get(accountId)?.windows ?? {};
          } catch {
            windows = {};
          }
        }
        file({ seenAt, status: 'rejected', windows, source: 'exec' });
        verdict = true;
        pending = null;
        return;
      }
      if (e.type === 'auth') {
        file({ seenAt, status: 'auth-error', authError: true, windows: {}, source: 'exec' });
        verdict = true;
        pending = null;
      }
    },
    flush,
  };
}

function pct(v) {
  return v === null || v === undefined ? '–' : `${v} %`;
}

function choose({ dataDir, env, envFile, loginOrg, probe, probeFn, now, log, sessionId }) {
  try {
    return chooseSession({ dataDir, env, envFile, now, loginOrg, probe, sessionId, ...(probeFn ? { probeFn } : {}) });
  } catch (err) {
    log(`kaprek: Kontowahl gescheitert (${err.message}), Start verweigert`);
    return null;
  }
}

/**
 * Whether a line JSON.parse cannot read still looks like a request for a
 * session. Some readers forgive what JSON does not: control characters in
 * front, a comma too many, a carriage return as the end of a line. Text for
 * another command (a prompt on stdin) passes: it may quote such a request, but
 * does not start with one.
 */
function looksLikeSessionRequest(text) {
  return text.split(/[\r\u2028\u2029]/).some((part) => /^[\s\p{Cc}\p{Cf}]*[{[]/u.test(part)
    && /"method"\s*:\s*"session\//.test(part.replace(/\\(?:u([0-9a-f]{4})|\/)/gi, (_, hex) => (hex ? String.fromCharCode(Number.parseInt(hex, 16)) : '/'))));
}

const SHELLS = new Set(['cmd', 'powershell', 'pwsh', 'sh', 'bash', 'dash', 'zsh', 'fish', 'wsl']);
// Started without a shell, these get every argument as it is: words inside a
// prompt cannot become flags.
const DIRECT = new Set(['claude', 'claude-agent-acp', 'node']);

/** node's own switches: those before the script. All of `args` when it is not clear where the script stands. */
function nodeSwitches(args) {
  const script = args.findIndex((a) => !a.startsWith('-'));
  const before = args.slice(0, script);
  // Any other switch may take the next argument as its value.
  return script >= 0 && before.every((a) => a.includes('=') || a.startsWith('--no-') || a === '--enable-source-maps') ? before : args;
}

/** Whether kaprek cannot see from the arguments what this command will run. */
function isOpaque(command, args) {
  const name = command.split(/[\\/]/).at(-1).replace(/\.exe$/i, '').toLowerCase();
  if (SHELLS.has(name)) return true;
  if (name === 'node' && nodeSwitches(args).some((a) => /^-[^-]*[ep]/.test(a) || /^--(?:eval|print|import|require|loader|experimental-loader)(=|$)/.test(a))) return true;
  if (/\.(cmd|bat)$/i.test(command)) return unclearToShim(args);
  return !DIRECT.has(name) && args.some(mentionsContinuation);
}

export async function execWithAccount(command, args, {
  dataDir,
  env = process.env,
  envFile = defaultEnvFile(),
  loginOrg = loginOrgFrom(),
  probe = false,
  probeFn,
  now = Date.now,
  spawnFn = nodeSpawn,
  stdin = process.stdin,
  stdout = process.stdout,
  log = (l) => process.stderr.write(`${l}\n`),
  parentPid = process.ppid,
  alive = isAlive,
  parentCheckMs = PARENT_CHECK_MS,
  lineLimit = LINE_LIMIT,
} = {}) {
  // Without accounts.json there is only the /login: no session can end up on
  // another account, so nothing is refused for being unreadable or unnamed.
  const apart = () => fs.existsSync(accountsPath(dataDir));
  // Opaque shell programs cannot be checked for a continuation safely.
  if (apart() && isOpaque(command, args)) {
    log('kaprek: undurchsichtiger Shell-Aufruf verweigert; Agent direkt mit getrennten Argumenten starten');
    return 5;
  }
  // Inspect explicit flags even when a node launcher precedes them.
  const { refused: unclear, resumeId, newId } = readContinuation(args);
  if (unclear && apart()) {
    log('kaprek: Fortsetzung ohne eindeutige Konto-Zuordnung verweigert');
    return 5;
  }
  const session = choose({ dataDir, env, envFile, loginOrg, probe, probeFn, now: now(), log, sessionId: resumeId });
  const pick = session?.pick;
  const accountId = session?.env ? pick.account.id : null;
  if (accountId) {
    const load = pick.load ?? {};
    log(`kaprek: ${pick.account.id} (${pick.account.label}) · 5h ${pct(load.fiveHour)} · 7d ${pct(load.sevenDay)}${pick.overThreshold ? ' · über der Schwelle, alle anderen voller' : ''}${session.probed?.length ? ` · gemessen: ${session.probed.map((p) => `${p.id} ${p.result}`).join(', ')}` : ''}`);
  } else if (session) {
    log(pick?.exhausted ? `kaprek: alle Konten voll (frühestens frei ${pick.retryAt ?? 'unbekannt'}), Start verweigert` : 'kaprek: kein Konto nutzbar, Start verweigert');
  }
  if (!session?.env) return pick?.exhausted ? 4 : 5;
  let ownNote = false; // written by this call, not found
  try {
    if (newId && session.identity) ownNote = bindSessionAccount(dataDir, newId, accountId, session.identity);
  } catch (err) {
    log(`kaprek: Session-Zuordnung gescheitert (${err.message}), Start verweigert`);
    return 5;
  }
  const childEnv = session.env;
  const recorder = accountId ? quotaRecorder({ dataDir, accountId, now }) : null;

  return await new Promise((resolve) => {
    let child;
    let settled = false;
    let timer = null;
    let refused = false;
    // accounts.json may come or go while the agent runs: either way there are
    // accounts to keep apart.
    const strict = () => Boolean(session.identity) || apart();
    // Requests whose answer carries a new session ID (session/new, session/fork).
    const newRequests = new Set();
    // Sessions this child already runs on our account: no further lookup.
    const opened = new Set();
    const decoder = new StringDecoder('utf8');
    let input = '';
    let inputMode = 'line'; // 'line' | 'stream' (forward to newline) | 'drop' (discard to newline)
    // Output only: a broken binding cannot be undone once the child answered.
    const refuse = (err) => {
      refused = true;
      log(`kaprek: Session-Zuordnung gescheitert (${err.message}), Agent beendet`);
      forward('SIGTERM');
      done(5);
    };
    // Our own answers wait until the child's output stands at a line start.
    let outAtLineStart = true;
    const ownLines = [];
    const flushOwn = () => {
      while (outAtLineStart && ownLines.length) stdout.write(ownLines.shift());
    };
    const reject = (ids, err) => {
      log(`kaprek: ACP-Anfrage abgelehnt (${err.message})`);
      const answer = (id) => ({ jsonrpc: '2.0', id, error: { code: -32603, message: `kaprek: ${err.message}` } });
      ownLines.push(`${JSON.stringify(ids.length === 1 ? answer(ids[0]) : ids.map(answer))}\n`);
      flushOwn();
    };
    const toChild = (text) => {
      if (!child.stdin.write(text)) stdin.pause?.();
    };
    // No fresh account selection for a continuation. The child cannot change
    // credentials; a session belonging to another account is refused.
    const requireOwn = (sessionId) => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('Claude session ID missing or unreadable');
      const bound = chooseSession({ dataDir, env, envFile, loginOrg, now: now(), sessionId });
      if (bound.configured !== session.configured) throw new Error('accounts.json came or went since this agent started, start the agent again');
      if (bound.accountId !== accountId) throw new Error(`the session belongs to Claude account ${bound.accountId}, this agent runs on ${accountId}`);
      if (!bound.env) {
        const account = session.configured ? `Claude account ${accountId}` : 'the Claude account of the /login';
        const { exhausted, retryAt } = bound.pick;
        // Its credential is there (chooseSession checks that first), so without
        // `exhausted` the last answer to it was a sign-in error.
        throw new Error(exhausted ? `${account} is full${retryAt ? ` until ${retryAt}` : ''}` : `the last sign-in of ${account} was refused, \`kaprek accounts\` shows it`);
      }
      // The same account id may stand for another subscription by now. The note
      // is compared directly too: a prefix in accounts.json can match both.
      if (bound.identity && !(sameIdentity(session.identity, bound.identity) && sameIdentity(sessionIdentity(dataDir, sessionId), session.identity))) throw new Error('Claude account changed since this agent started');
      opened.add(sessionId);
    };
    // Throws when this request must not reach the child. `sessionId` and
    // `meta` (params._meta) are undefined when the request has none, UNKNOWN
    // when they could not be read. True: the answer names a new session.
    const check = (method, sessionId, meta) => {
      if (typeof method !== 'string' || !method.startsWith('session/')) return false;
      if (STARTS.has(method)) {
        if (meta === UNKNOWN) throw new Error('ACP session options too large to check');
        // `resume` here turns even a session/new into a continuation.
        const options = meta?.claudeCode?.options;
        const flags = Object.keys(options?.extraArgs ?? {}).map((name) => `--${name}`);
        // The Agent SDK puts `executableArgs` in front of its own arguments,
        // so a native claude reads them as switches.
        const own = [options?.executableArgs ?? []].flat().map(String);
        const named = readContinuation([...flags, ...own]);
        // An id inside the option name (`"resume=<id>"`) names a session past
        // `options.resume`, the one place checked below.
        if (strict() && (options?.continue || named.refused || named.resumeId || named.newId)) throw new Error('Claude session to continue is not named');
        // Up to claude-agent-acp 0.59 (Agent SDK 0.3.207) a value reached Claude
        // Code as an argument of its own: `"verbose": "--resume=<id>"` was a
        // switch. Later versions write `--verbose=--resume=<id>`, one argument.
        // A dash and a blank ("- a list item") never made a switch.
        if (strict() && Object.values(options?.extraArgs ?? {}).some((value) => /^-\S/.test(String(value)))) throw new Error('an extra argument has a switch as its value');
        if (options?.resume != null) requireOwn(options.resume);
      }
      if (method === 'session/new') {
        if (session.identity?.kind === 'login' && !session.identity.org) throw new Error('Claude login identity unknown');
        return true;
      }
      if (sessionId === undefined) {
        // session/list and other requests without a session.
        if (OPENS.has(method)) throw new Error('Claude session ID missing');
        return false;
      }
      if (!OPENS.has(method) && opened.has(sessionId)) return false;
      requireOwn(sessionId);
      return method === 'session/fork';
    };
    const relayInput = (line) => {
      if (settled) return;
      let msg;
      // The ACP SDK trims a line before it reads it, which takes off a no-break
      // space or a byte order mark. JSON.parse alone stumbles over both, and the
      // agent would run a request nobody checked.
      try { msg = JSON.parse(line.trim()); } catch { /* Non-ACP command input. */ }
      const batch = Array.isArray(msg) ? msg : [msg];
      try {
        if (msg === undefined && strict() && looksLikeSessionRequest(line)) throw new Error('ACP session request unreadable');
        const news = batch.filter((m) => m && typeof m === 'object' && check(m.method, m.params?.sessionId, m.params?._meta));
        // Only now: a batch is refused as a whole.
        for (const m of news) newRequests.add(m.id);
      } catch (err) {
        reject(batch.map((m) => m?.id ?? null), err);
        return;
      }
      toChild(line);
    };
    // A line beyond lineLimit (a pasted screenshot, say) is judged by its head
    // and then streamed; it is refused only when the head cannot settle it.
    const oversizedInput = () => {
      const head = input.trimStart();
      let id = null;
      try {
        if (!strict()) {
          // What cannot be read passes; a session named in it is looked up
          // like in a short request.
          const { fields } = scanHead(head);
          const named = fields.get('params.sessionId');
          if (fields.has('id')) id = fields.get('id');
          if (typeof named === 'string') check(fields.get('method'), named);
        } else if (!head.startsWith('{')) {
          if (head.startsWith('[')) throw new Error('ACP batch too large to check');
          // Nothing but blanks so far: a request may still follow.
          if (!head) throw new Error('ACP request too large to check');
          if (looksLikeSessionRequest(head)) throw new Error('ACP session request unreadable');
        } else {
          const f = scanHead(head);
          if (f.duplicate) throw new Error('ACP request ambiguous');
          if (f.fields.has('id')) id = f.fields.get('id');
          if (!f.fields.has('method')) throw new Error('ACP request too large to check');
          const method = f.fields.get('method');
          const param = (name) => f.fields.has(`params.${name}`) ? f.fields.get(`params.${name}`) : f.paramsComplete ? undefined : UNKNOWN;
          if (check(method, param('sessionId'), param('_meta'))) {
            // Without its id the answer cannot be recognized and noted.
            if (!f.fields.has('id')) throw new Error('ACP request too large to check');
            newRequests.add(id);
          }
        }
      } catch (err) {
        reject([id], err);
        inputMode = 'drop';
        input = '';
        return;
      }
      toChild(input);
      inputMode = 'stream';
      input = '';
    };
    const onInput = (chunk) => {
      let text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      while (!settled && text) {
        const end = text.indexOf('\n');
        if (inputMode !== 'line') {
          const part = end < 0 ? text : text.slice(0, end + 1);
          if (inputMode === 'stream') toChild(part);
          text = end < 0 ? '' : text.slice(end + 1);
          if (end >= 0) inputMode = 'line';
          continue;
        }
        if (end < 0) {
          input += text;
          if (input.length > lineLimit) oversizedInput();
          return;
        }
        const line = input + text.slice(0, end + 1);
        input = '';
        text = text.slice(end + 1);
        relayInput(line);
      }
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'];
    const forward = (sig) => {
      try {
        child?.kill(sig);
      } catch {
        // already gone
      }
    };
    const onEnd = () => {
      try {
        const tail = decoder.end();
        if (inputMode === 'stream') toChild(tail);
        else if (inputMode === 'line' && input + tail) relayInput(input + tail);
        child?.stdin?.end();
      } catch {
        // already closed
      }
    };
    const done = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      for (const s of signals) process.off(s, forward);
      stdin.off?.('end', onEnd);
      stdin.off?.('data', onInput);
      stdin.pause?.();
      // process.stdin as a pipe would keep the event loop (and this process) alive.
      stdin.unref?.();
      recorder?.flush();
      resolve(code);
    };
    const notStarted = (err) => {
      log(`kaprek: ${command} ließ sich nicht starten: ${err.message}`);
      // Without a session behind it, the note would claim the ID for this
      // account. An error after the start (a failed kill) leaves it.
      if (ownNote && !child?.pid) dropSessionBinding(dataDir, newId);
      done(1);
    };
    try {
      const start = spawnParams(resolveCommand(command), args);
      child = spawnFn(start.command, start.args, { env: childEnv, stdio: ['pipe', 'pipe', 'inherit'], shell: start.shell, windowsHide: true });
    } catch (err) {
      notStarted(err);
      return;
    }
    for (const s of signals) process.on(s, forward);
    child.on('error', notStarted);
    // 'close', not 'exit': only then has the last stdout chunk been relayed.
    child.on('close', (code, signal) => done(refused ? 5 : code ?? (signal ? 1 : 0)));

    child.stdin?.on('error', () => {});
    // Our reader is gone: the agent has nobody left to talk to.
    stdout.on?.('error', () => forward('SIGTERM'));
    child.stdin?.on('drain', () => { if (!settled) stdin.resume?.(); });
    stdin.on('data', onInput);
    stdin.on('end', onEnd);

    let rest = '';
    let skipOutput = false; // an oversized line nobody waits for: forward without reading
    const outputDecoder = new StringDecoder('utf8');
    const inspectOutput = (line) => {
      if (settled) return;
      try {
        let msg;
        try { msg = JSON.parse(line); } catch { /* Non-ACP output. */ }
        for (const m of Array.isArray(msg) ? msg : [msg]) {
          if (!m || m.method || !newRequests.delete(m.id) || m.error) continue;
          if (!session.identity && !m.result?.sessionId) continue; // nothing to note
          if (typeof m.result?.sessionId !== 'string' || !m.result.sessionId) throw new Error('ACP new session ID missing');
          if (session.identity) bindSessionAccount(dataDir, m.result.sessionId, accountId, session.identity);
          opened.add(m.result.sessionId);
        }
        for (const e of scanLine(line)) recorder?.event(e);
      } catch (err) { refuse(err); }
    };
    const oversizedOutput = () => {
      const f = rest.trimStart().startsWith('{') ? scanHead(rest) : null;
      const id = f?.fields.get('id');
      // Only the answer to a pending session/new or session/fork must be read whole.
      if (session.identity && newRequests.size && (!f || f.duplicate || (!f.fields.has('method') && (!f.fields.has('id') || newRequests.has(id))))) {
        refuse(new Error('ACP output line too large'));
        return;
      }
      skipOutput = true;
      rest = '';
    };
    const onDrain = () => { if (!settled) child.stdout.resume(); };
    stdout.on?.('drain', onDrain);
    child.stdout.on('data', (chunk) => {
      let text = outputDecoder.write(chunk);
      while (!settled && text) {
        const end = text.indexOf('\n');
        if (skipOutput) {
          text = end < 0 ? '' : text.slice(end + 1);
          if (end >= 0) skipOutput = false;
          continue;
        }
        if (end < 0) {
          rest += text;
          if (rest.length > lineLimit) oversizedOutput();
          break;
        }
        const line = rest + text.slice(0, end + 1);
        rest = '';
        text = text.slice(end + 1);
        inspectOutput(line);
      }
      // Inspect a completed ACP response before forwarding its final bytes,
      // while keeping partial output (terminal prompts included) immediate.
      if (settled || !chunk.length) return;
      const ok = stdout.write(chunk);
      outAtLineStart = (typeof chunk === 'string' ? chunk.at(-1) : String.fromCharCode(chunk[chunk.length - 1])) === '\n';
      flushOwn();
      if (!ok) child.stdout.pause();
    });
    child.stdout.on('end', () => {
      const tail = outputDecoder.end();
      if (!skipOutput && rest + tail) inspectOutput(rest + tail);
      if (!outAtLineStart && ownLines.length) stdout.write('\n');
      outAtLineStart = true;
      flushOwn();
      stdout.off?.('drain', onDrain);
    });

    // Whoever started us died without ending stdin (a hard kill on Windows does
    // not reach grandchildren): take the agent down with us.
    if (parentPid) {
      timer = setInterval(() => {
        if (!alive(parentPid)) forward('SIGTERM');
      }, parentCheckMs);
      timer.unref?.();
    }
  });
}
