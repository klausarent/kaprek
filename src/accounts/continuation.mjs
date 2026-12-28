// Which session a Claude Code command line continues. A session stays on the
// account that started it, so kaprek must know the exact session before it
// picks an account: only `--resume <id>` says so.

// Short flags that continue a session without naming it readably: something
// attached to -c or -r, or either one bundled behind claude's plain switches
// (`-pc` is -p -c, `-pr <id>` is -p -r <id>).
const HIDDEN_RESUME_RE = /^-(?:[rc].|[phv]+[rc])/;
// Claude Code picks the session itself, or fetches it from the cloud
// (`--remote` is the old name of `--cloud`).
const UNNAMED = ['--continue', '-c', '--fork-session', '--from-pr', '--teleport', '--cloud', '--remote'];
// `claude attach <id>` and `claude respawn <id>` go on with a background
// session. Its short id is not the session id the account is saved under.
const SUBCOMMANDS = ['attach', 'respawn'];

/**
 * @param {string[]} args
 * @returns {{refused: boolean, resumeId?: string, newId?: string}} `refused`:
 *   the arguments continue a session, or may do so, without naming exactly one.
 */
export function readContinuation(args) {
  const values = (names) => args.flatMap((arg, i) => {
    if (!names.includes(arg.split('=')[0])) return [];
    return [arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[i + 1]];
  });
  const resumes = values(['--resume', '-r']);
  const ids = values(['--session-id']);
  const refused =
    args.some((a) => HIDDEN_RESUME_RE.test(a) || UNNAMED.includes(a.split('=')[0]) || SUBCOMMANDS.includes(a)) ||
    resumes.length + ids.length > 1 ||
    [...resumes, ...ids].some((id) => !id || id.startsWith('-'));
  return refused ? { refused } : { refused, resumeId: resumes[0], newId: ids[0] };
}

const FLAGS = ['--resume', '-r', '--session-id', ...UNNAMED];
const FLAG = `(?:${FLAGS.join('|')})`;
const FLAG_IN_TEXT_RE = new RegExp(`^${FLAG}\\s|\\s${FLAG}(?:[\\s=]|$)`);

/** Whether one argument holds a continuation flag among other words. */
export function mentionsContinuation(arg) {
  return FLAG_IN_TEXT_RE.test(arg);
}

/**
 * The same for an argument of a .cmd shim. cmd.exe gets one line, so the
 * quotes go and every word arrives as an argument of its own.
 */
function shimContinuation(arg) {
  const words = arg.replaceAll('"', '').trim().split(/\s+/);
  // One plain word stays as it is, and readContinuation reads it.
  if (words.length === 1 && words[0] === arg) return false;
  return words.some((w, i) => HIDDEN_RESUME_RE.test(w) || FLAGS.includes(w.split('=')[0]) ||
    // Further back in a prompt these are ordinary words.
    (SUBCOMMANDS.includes(w) && (i === 0 || words[0].startsWith('-'))));
}

/**
 * Whether these arguments may continue a session, or run something of their
 * own, once cmd.exe has read them as the line of a .cmd or .bat shim.
 */
export function unclearToShim(args) {
  return args.some((arg) => shimContinuation(arg) || /[&|<>^%!\r\n]/.test(arg));
}
