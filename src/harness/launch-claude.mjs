// `kaprek claude [args…]` — start Claude Code on the account with the most
// room left (see src/accounts/pick.mjs), in this terminal.
//
// Claude Code does all the authenticating: kaprek only sets
// CLAUDE_CODE_OAUTH_TOKEN for a `claude setup-token` account (or removes an
// inherited one for the /login account), tags the session for the proxy, and
// hands over the terminal. Ctrl+C belongs to Claude Code while it runs, so
// this process ignores SIGINT until claude exits.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { resolveCli } from './claude-code.mjs';
import { spawnParams } from './cmd-shim.mjs';
import { chooseSession, bindSessionAccount, dropSessionBinding } from '../accounts/session.mjs';
import { readContinuation, unclearToShim } from '../accounts/continuation.mjs';
import { accountsPath, defaultEnvFile, loginOrgFrom } from '../accounts/config.mjs';

function pct(v) {
  return v === null || v === undefined ? '–' : `${v} %`;
}

export async function launchClaude(args, { dataDir, env = process.env, envFile = defaultEnvFile(), loginOrg = loginOrgFrom(), now = Date.now(), spawnFn = nodeSpawn, log = console.error } = {}) {
  // Interactive pickers and --continue choose their target inside Claude.
  // Without its exact ID we cannot establish the original account safely.
  // Without accounts.json there is only the /login: every switch goes through.
  const { refused, resumeId, newId } = readContinuation(args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--')));
  if (refused && fs.existsSync(accountsPath(dataDir))) {
    log('kaprek: Fortsetzung ohne eindeutige Konto-Zuordnung verweigert. `--resume <session-id>` verwenden.');
    return 5;
  }
  const sessionId = resumeId ?? newId ?? randomUUID();
  let session;
  let cli;
  let noted = false;
  let ownNote = false; // written by this call, not found
  try {
    session = chooseSession({ dataDir, env, envFile, loginOrg, now, sessionId: resumeId });
    if (session.env) cli = resolveCli(session.env);
    // A .cmd that is no npm shim may take a prompt apart: `--continue` in it
    // arrives as a switch, and a quote swallows the `--` that ends the switches.
    if (cli?.useShell && session.identity) {
      const all = readContinuation(args);
      if (unclearToShim(args) || all.refused || all.resumeId !== resumeId || all.newId !== newId) {
        log(`kaprek: ${cli.command} läuft über cmd.exe, das den Prompt in Wörter zerlegen kann: Ein Schalter oder Sonderzeichen darin käme als Befehl an, Start verweigert. Den Prompt erst in Claude Code eingeben oder KAPREK_CLAUDE_PATH auf claude.exe setzen.`);
        return 5;
      }
    }
    // No identity without accounts.json: one account, nothing to note.
    if (session.env && session.identity) {
      ownNote = bindSessionAccount(dataDir, sessionId, session.pick.account.id, session.identity);
      noted = true;
    }
  } catch (err) {
    log(`kaprek: Kontowahl oder Session-Zuordnung gescheitert (${err.message}), Start verweigert`);
    return 5;
  }
  if (noted && !resumeId && !newId) args = ['--session-id', sessionId, ...args];
  const { pick } = session;
  if (!session.env) {
    if (pick.exhausted) log(`kaprek: alle Claude-Konten voll. Frühestens frei: ${pick.retryAt ?? 'unbekannt'}`);
    else log('kaprek: kein Claude-Konto nutzbar (Token fehlen?). `kaprek accounts` zeigt Details.');
    return pick.exhausted ? 4 : 5;
  }
  const load = pick.load ?? {};
  log(
    `kaprek: Claude auf ${pick.account.label} (${pick.account.id}) · 5h ${pct(load.fiveHour)} · 7d ${pct(load.sevenDay)}` +
      `${pick.overThreshold ? ' · über der Schwelle, alle anderen voller' : ''}` +
      `${session.proxyPort ? ` · über Proxy :${session.proxyPort}` : ' · ohne Proxy'}`,
  );
  const ignore = () => {};
  process.on('SIGINT', ignore);
  try {
    return await new Promise((resolve) => {
      let child;
      const notStarted = (err) => {
        log(`kaprek: claude ließ sich nicht starten: ${err.message}`);
        // Without a session behind it, the note would claim the ID for this account.
        if (ownNote && !child?.pid) dropSessionBinding(dataDir, sessionId);
        resolve(1);
      };
      try {
        const start = spawnParams(cli, args);
        child = spawnFn(start.command, start.args, { stdio: 'inherit', env: session.env, shell: start.shell });
      } catch (err) {
        notStarted(err);
        return;
      }
      child.on('error', notStarted);
      child.on('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    process.off('SIGINT', ignore);
  }
}
