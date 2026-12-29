// Starting a CLI whose command is a .cmd or .bat file.
//
// Windows runs those only through cmd.exe, and node's `shell: true` hands
// cmd.exe the command and its arguments joined with blanks, nothing quoted: a
// folder with a blank in its name does not start, and an `&` in a prompt runs
// what follows it. Two ways around that, in this order:
//
// 1. An npm install leaves a small claude.cmd that names the program behind
//    it. resolveShim() reads that name, and the program starts without cmd.exe:
//    every argument arrives as it is.
// 2. Any other wrapper goes through cmd.exe with everything quoted, and what
//    quotes cannot hold back is refused. So is what the wrapper's own lines
//    would change, see unsafeIn().
//
// No child_process here: the callers in this directory spawn.
import fs from 'node:fs';
import path from 'node:path';

const BATCH_RE = /\.(cmd|bat)$/i;

// What npm's cmd-shim writes around the line that starts the program. A file
// with any other line does something of its own, and is run as it is.
const SHIM_LINES = new Set([
  '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start', 'setlocal', 'call :find_dp0',
  'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ') else (', 'set "_prog=node"', 'set pathext=%pathext:;.js;=;%', ')',
]);
const EXE_LINE_RE = /^"%dp0%\\([^"%]+\.exe)"\s+%\*$/i;
// npm 12 moved the PATHEXT line in here.
const NODE_LINE_RE = /^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & (?:set pathext=%pathext:;\.js;=;% & )?"%_prog%"((?: --?[\w=.-]+)*)\s+"%dp0%\\([^"%]+\.[cm]?js)"\s+%\*$/i;

/** The program an npm shim starts, as {command, argsPrefix}, or null when the file is not one or its program is missing. */
export function resolveShim(file) {
  if (!path.isAbsolute(file)) return null;
  const dir = path.dirname(file);
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const start = lines.pop() ?? '';
    if (!lines.every((l) => SHIM_LINES.has(l.toLowerCase()))) return null;
    const exe = EXE_LINE_RE.exec(start);
    const script = NODE_LINE_RE.exec(start);
    const target = path.join(dir, exe?.[1] ?? script?.[2] ?? '');
    if ((!exe && !script) || !fs.statSync(target).isFile()) return null;
    if (exe) return { command: target, argsPrefix: [] };
    const ownNode = path.join(dir, 'node.exe');
    return {
      command: fs.existsSync(ownNode) ? ownNode : process.execPath,
      argsPrefix: [...script[1].split(' ').filter(Boolean), target],
    };
  } catch {
    return null;
  }
}

/** How to start `command`: {command, argsPrefix, useShell}. useShell only for a wrapper resolveShim() cannot see through. */
export function resolveCommand(command) {
  if (!BATCH_RE.test(command)) return { command, argsPrefix: [], useShell: false };
  const target = resolveShim(command);
  return target ? { ...target, useShell: false } : { command, argsPrefix: [], useShell: true };
}

const PLAIN_WORD_RE = /^[\w.:\\/@+~-]*$/;

/**
 * What the wrapper `file` would do to its arguments: a function that gives the
 * reason why argument `i` (counted from 0) cannot go through it, or undefined.
 *
 * Its lines are read, not run. A .cmd file it starts in turn is not looked at.
 */
function unsafeIn(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return () => undefined; // cmd.exe says so when it starts
  }
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*(?:@?\s*rem\b|::)/i.test(l)).map((l) => l.replace(/%%/g, ''));
  // set ARGS=%* hands them on under another name.
  const names = new Map();
  for (const l of lines) {
    const set = /\bset\s+"?(\w+)=[^%]*(%(?:\*|(?:~[a-z$:]*)?[1-9]))/i.exec(l);
    if (set) names.set(set[1].toLowerCase(), set[2]);
  }
  const delayed = /\benabledelayedexpansion\b|\/v(?::on)?\b/i.test(text);
  const bare = new Set(); // the arguments that lose their quotes: '*' or a number
  let called = false;
  for (const l of lines) {
    const line = l.replace(/%(\w+)%/g, (all, name) => names.get(name.toLowerCase()) ?? all);
    for (const m of line.matchAll(/%(?:\*|(~[a-z$:]*)?([1-9]))/gi)) {
      if (/\bcall\b/i.test(line.slice(0, m.index))) called = true;
      const inQuotes = line.slice(0, m.index).split('"').length % 2 === 0;
      // "%1" puts quotes around quotes, a bare %~1 takes them away.
      if (inQuotes !== Boolean(m[1])) bare.add(/\bshift\b/i.test(text) ? '*' : (m[2] ?? '*'));
    }
  }
  return (arg, i) => {
    if (!PLAIN_WORD_RE.test(arg) && (bare.has('*') || bare.has(String(i + 1)))) return 'it takes the quotes off this argument';
    if (called && arg.includes('^')) return 'its `call` doubles every ^';
    if (delayed && (arg.includes('!') || (arg.includes('^') && text.includes('!')))) return 'its delayed expansion reads ! and ^';
    return undefined;
  };
}

/**
 * One word of a cmd.exe line, safe to read twice: by cmd.exe, and by the
 * wrapper it starts, which passes its arguments on as %*. In quotes
 * & | < > ^ ( ) are ordinary characters. A quote is doubled, so cmd.exe is
 * never outside of quotes while the word lasts, and the program at the end
 * reads the pair as one quote. A backslash before a quote is doubled for that
 * program. Quotes do not hold back % (variables) and a line break (ends the
 * line).
 */
function quoteForCmd(word) {
  if (word && PLAIN_WORD_RE.test(word)) return word;
  if (/[%\r\n\0]/.test(word)) {
    throw new Error('cmd.exe cannot pass on an argument with % or a line break safely; point kaprek at the program itself instead of a .cmd file (KAPREK_CLAUDE_PATH)');
  }
  return `"${word.replace(/(\\*)("|$)/g, (_, slashes, quote) => slashes + slashes + quote + quote)}"`;
}

/** {command, args, shell} for spawn(), from a {command, argsPrefix, useShell}. Throws when cmd.exe is needed and an argument cannot go through it. */
export function spawnParams({ command, argsPrefix = [], useShell }, args) {
  if (!useShell) return { command, args: [...argsPrefix, ...args], shell: false };
  if (/["%\r\n\0]/.test(command)) throw new Error(`cmd.exe cannot start a path with %, a quote or a line break: ${command}`);
  const unsafe = unsafeIn(command);
  args.forEach((arg, i) => {
    const reason = unsafe(arg, i);
    if (reason) throw new Error(`${command} cannot pass on an argument unchanged (${reason}); point kaprek at the program itself instead of a .cmd file (KAPREK_CLAUDE_PATH)`);
  });
  return { command: quoteForCmd(command), args: args.map(quoteForCmd), shell: true };
}
