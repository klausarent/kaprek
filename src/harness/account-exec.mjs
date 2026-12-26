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
// stream); stderr is inherited, and kaprek's own notes go there. While
// relaying, every stdout line that carries one of claude-agent-acp's markers
// is read:
//   _claude/rateLimit                  the account's windows → quota file
//   jetbrains.air.sessionFailure       category 'limit' without actions
//                                      (quota_exhausted) → filed 'rejected',
//                                      so the next run (and Paperclip's own
//                                      retry) picks another account;
//                                      category 'access' → filed auth-error.
import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { chooseSession, bindSessionAccount } from '../accounts/session.mjs';
import { defaultEnvFile, loginOrgFrom } from '../accounts/config.mjs';
import { readQuotas, writeQuota, isAlive } from '../proxy/store.mjs';
import { snapshotFromRateLimit } from './probe-account.mjs';

const RATE_KEY = '_claude/rateLimit';
const FAILURE_KEY = 'sessionFailure';
// A run streams a rate-limit reading with every model answer; the file needs one now and then.
const WRITE_EVERY_MS = 15_000;
const PARENT_CHECK_MS = 5_000;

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
} = {}) {
  // Opaque shell programs cannot be checked for a continuation safely.
  const executable = command.split(/[\\/]/).at(-1).replace(/\.exe$/i, '').toLowerCase();
  const shellShim = /\.(cmd|bat)$/i.test(command);
  if (['cmd', 'powershell', 'pwsh', 'sh', 'bash', 'dash', 'zsh', 'fish', 'wsl'].includes(executable) ||
      (executable === 'node' && args.some((a) => /^-[^-]*[ep]/.test(a) || /^--(?:eval|print|import|require|loader|experimental-loader)(=|$)/.test(a))) ||
      args.some((a) => /(?:^|\s)(?:--resume|--continue|--session-id|--fork-session|-[rc])\s/.test(a)) ||
      (shellShim && args.some((a) => /[&|<>^%!\r\n]/.test(a)))) {
    log('kaprek: undurchsichtiger Shell-Aufruf verweigert; Agent direkt mit getrennten Argumenten starten');
    return 5;
  }
  // Inspect explicit flags even when a node launcher precedes them.
  const values = (names) => args.flatMap((arg, i) => names.includes(arg.split('=')[0]) ? [arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[i + 1]] : []);
  const resumes = values(['--resume', '-r']);
  const ids = values(['--session-id']);
  if (args.some((a) => /^-[rc].+/.test(a) || ['--continue', '-c', '--fork-session'].includes(a.split('=')[0])) ||
      resumes.length > 1 || ids.length > 1 || (resumes.length && ids.length) ||
      [...resumes, ...ids].some((id) => !id || id.startsWith('-'))) {
    log('kaprek: Fortsetzung ohne eindeutige Konto-Zuordnung verweigert');
    return 5;
  }
  const session = choose({ dataDir, env, envFile, loginOrg, probe, probeFn, now: now(), log, sessionId: resumes[0] });
  const pick = session?.pick;
  const accountId = session?.env ? pick.account.id : null;
  if (accountId) {
    const load = pick.load ?? {};
    log(`kaprek: ${pick.account.id} (${pick.account.label}) · 5h ${pct(load.fiveHour)} · 7d ${pct(load.sevenDay)}${pick.overThreshold ? ' · über der Schwelle, alle anderen voller' : ''}${session.probed?.length ? ` · gemessen: ${session.probed.map((p) => `${p.id} ${p.result}`).join(', ')}` : ''}`);
  } else if (session) {
    log(pick?.exhausted ? `kaprek: alle Konten voll (frühestens frei ${pick.retryAt ?? 'unbekannt'}), Start verweigert` : 'kaprek: kein Konto nutzbar, Start verweigert');
  }
  if (!session?.env) return pick?.exhausted ? 4 : 5;
  try {
    if (ids[0]) bindSessionAccount(dataDir, ids[0], accountId, session.identity);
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
    const newRequests = new Set();
    const decoder = new StringDecoder('utf8');
    let input = '';
    const refuse = (err) => {
      refused = true;
      log(`kaprek: Session-Zuordnung gescheitert (${err.message}), Fortsetzung verweigert`);
      forward('SIGTERM');
      done(5);
    };
    const relayInput = (line) => {
      if (settled) return;
      try {
        let msg;
        try { msg = JSON.parse(line); } catch { /* Non-ACP command input. */ }
        if (msg?.method?.startsWith('session/')) {
          if (msg.method === 'session/new') {
            if (session.identity?.kind === 'login' && !session.identity.org) throw new Error('Claude login identity unknown');
            newRequests.add(msg.id);
          } else {
            const sessionId = msg.params?.sessionId;
            if (typeof sessionId !== 'string' || !sessionId) throw new Error('Claude session ID missing');
            // No fresh account selection for a load. The child cannot change
            // credentials; a session belonging to another account is refused.
            const bound = chooseSession({ dataDir, env, envFile, loginOrg, now: now(), sessionId });
            if (!bound.env || bound.pick.account.id !== accountId) throw new Error('Claude session account unavailable or different');
          }
        }
        if (!child.stdin.write(line)) stdin.pause?.();
      } catch (err) {
        refuse(err);
      }
    };
    const onInput = (chunk) => {
      input += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let end;
      while (!settled && (end = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, end + 1);
        input = input.slice(end + 1);
        relayInput(line);
      }
      if (input.length > 8 * 1024 * 1024) refuse(new Error('ACP input line too large'));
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
        input += decoder.end();
        if (input) relayInput(input);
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
    try {
      // .cmd/.bat shims only start through cmd.exe on Windows.
      child = spawnFn(command, args, { env: childEnv, stdio: ['pipe', 'pipe', 'inherit'], shell: /\.(cmd|bat)$/i.test(command), windowsHide: true });
    } catch (err) {
      log(`kaprek: ${command} ließ sich nicht starten: ${err.message}`);
      done(1);
      return;
    }
    for (const s of signals) process.on(s, forward);
    child.on('error', (err) => {
      log(`kaprek: ${command} ließ sich nicht starten: ${err.message}`);
      done(1);
    });
    // 'close', not 'exit': only then has the last stdout chunk been relayed.
    child.on('close', (code, signal) => done(refused ? 5 : code ?? (signal ? 1 : 0)));

    child.stdin?.on('error', () => {});
    // Our reader is gone: the agent has nobody left to talk to.
    stdout.on?.('error', () => forward('SIGTERM'));
    child.stdin?.on('drain', () => { if (!settled) stdin.resume?.(); });
    stdin.on('data', onInput);
    stdin.on('end', onEnd);

    let rest = '';
    const outputDecoder = new StringDecoder('utf8');
    const inspectOutput = (line) => {
      if (settled) return;
      try {
        let msg;
        try { msg = JSON.parse(line); } catch { /* Non-ACP output. */ }
        if (msg && newRequests.has(msg.id) && !msg.method) {
          newRequests.delete(msg.id);
          if (!msg.error) {
            if (typeof msg.result?.sessionId !== 'string' || !msg.result.sessionId) throw new Error('ACP new session ID missing');
            bindSessionAccount(dataDir, msg.result.sessionId, accountId, session.identity);
          }
        }
        for (const e of scanLine(line)) recorder?.event(e);
      } catch (err) { refuse(err); }
    };
    const onDrain = () => { if (!settled) child.stdout.resume(); };
    stdout.on?.('drain', onDrain);
    child.stdout.on('data', (chunk) => {
      rest += outputDecoder.write(chunk);
      let end;
      while (!settled && (end = rest.indexOf('\n')) >= 0) {
        const line = rest.slice(0, end + 1);
        rest = rest.slice(end + 1);
        inspectOutput(line);
      }
      if (rest.length > 8 * 1024 * 1024) refuse(new Error('ACP output line too large'));
      // Inspect a completed ACP response before forwarding its final bytes,
      // while keeping partial output (terminal prompts included) immediate.
      if (!settled && !stdout.write(chunk)) child.stdout.pause();
    });
    child.stdout.on('end', () => {
      rest += outputDecoder.end();
      if (rest) inspectOutput(rest);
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
