import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCommand, resolveShim, spawnParams } from './cmd-shim.mjs';
import { startTurn } from './claude-code.mjs';

const windows = process.platform === 'win32';
let base;
let dir;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaprek-shim-'));
  // Every character of this name means something to cmd.exe.
  dir = path.join(base, 'mein ordner & co (1) ^2');
  fs.mkdirSync(path.join(dir, 'node_modules', 'demo'), { recursive: true });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

// What npm's cmd-shim writes, line by line.
const HEAD = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0'];
const NODE = ['', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', ''];
const START = 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"';
const exeShim = [...HEAD, '"%dp0%\\node_modules\\demo\\claude.exe"   %*'];
const nodeShim = [...HEAD, ...NODE, `${START}  "%dp0%\\node_modules\\demo\\cli.js" %*`];
// The same from npm 12 on (cmd-shim 9): PATHEXT is set in the last line.
const NODE_12 = NODE.filter((l) => !l.includes('PATHEXT'));
const START_12 = 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"';
const nodeShim12 = [...HEAD, ...NODE_12, `${START_12}  "%dp0%\\node_modules\\demo\\cli.js" %*`];

function write(name, lines) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.join('\r\n')}\r\n`);
  return file;
}
const target = (name, content = '') => {
  const file = path.join(dir, 'node_modules', 'demo', name);
  fs.writeFileSync(file, content);
  return file;
};

// path.join keeps the shim's backslashes on POSIX.
describe.skipIf(!windows)('resolveShim: an npm shim', () => {
  it('names the program it starts', () => {
    const exe = target('claude.exe');
    expect(resolveCommand(write('claude.cmd', exeShim))).toEqual({ command: exe, argsPrefix: [], useShell: false });
  });

  it.each([['before npm 12', nodeShim, [...NODE, START]], ['of npm 12', nodeShim12, [...NODE_12, START_12]]])('of a script starts node, with the switches of its first line, %s', (_, shim, lines) => {
    const script = target('cli.js');
    expect(resolveShim(write('claude.cmd', shim))).toEqual({ command: process.execPath, argsPrefix: [script] });
    const switches = [...HEAD, ...lines.slice(0, -1), `${lines.at(-1)} --no-warnings --enable-source-maps "%dp0%\\node_modules\\demo\\cli.js" %*`];
    expect(resolveShim(write('claude.cmd', switches)).argsPrefix).toEqual(['--no-warnings', '--enable-source-maps', script]);
  });

  it.each([
    ['whose program is missing', exeShim],
    ['with a line of its own', ['@SET NODE_OPTIONS=--demo', ...nodeShim]],
    ['of another make', ['@node "%~dp0node_modules\\demo\\cli.js" %*']],
    ['that is empty', []],
  ])('is not taken for one %s', (_, lines) => {
    target('cli.js');
    const file = write('claude.cmd', lines);
    expect(resolveCommand(file)).toEqual({ command: file, argsPrefix: [], useShell: true });
  });
});

describe('spawnParams', () => {
  const wrapper = (command) => ({ command, argsPrefix: [], useShell: true });

  it('leaves everything alone where no shell is involved', () => {
    const args = ['-p', 'a & b | c %PATH% ^ "d"\n', ''];
    expect(spawnParams({ command: 'claude', argsPrefix: ['x.js'], useShell: false }, args)).toEqual({ command: 'claude', args: ['x.js', ...args], shell: false });
  });

  it('quotes for cmd.exe', () => {
    const { command, args, shell } = spawnParams(wrapper('C:\\my tools\\claude.cmd'), ['-p', '--model', 'a & b', 'x"y', 'C:\\a b\\', '']);
    expect({ command, args, shell }).toEqual({ command: '"C:\\my tools\\claude.cmd"', args: ['-p', '--model', '"a & b"', '"x""y"', '"C:\\a b\\\\"', '""'], shell: true });
  });

  it.each(['100 %PATH%', '50 %', 'one\ntwo', 'one\rtwo', 'nul\0'])('refuses what quotes cannot hold back: %j', (arg) => {
    expect(() => spawnParams(wrapper('C:\\x\\claude.cmd'), [arg])).toThrow(/cannot pass on/);
  });

  it.each(['C:\\%TEMP%\\claude.cmd', 'C:\\x" & demo & "\\claude.cmd'])('refuses a path cmd.exe would read differently: %s', (command) => {
    expect(() => spawnParams(wrapper(command), [])).toThrow(/cannot start a path/);
  });
});

// Real processes, in a folder with a blank and an & in its name.
describe.skipIf(!windows)('started for real', () => {
  const SCRIPT = "require('fs').writeFileSync(process.env.DEMO_OUT, JSON.stringify(process.argv.slice(2)));";
  const canary = () => path.join(base, 'canary.txt');
  const hostile = () => {
    const run = `echo x>"${canary()}"`;
    const plain = `echo x>${canary()}`;
    return [
      `a & ${run}`, `a && ${plain}`, `a | ${plain}`, `a || ${plain}`, `a" & ${run} & "`, `" & ${plain}`, `"" & ${plain}`, `\\" & ${plain}`, `\\\\" & ${plain} & \\"`,
      `^" & ${plain}`, `^& ${plain}`, `a) & ${plain}`, `(a`, '^', '^^', '"', '""', '\\', 'C:\\a b\\', '\\\\"', '!PATH!', '<nul', '>nul', '', ' ', '\t', 'Müller & Söhne', '{"a":"b c"}', '--continue', '*', '?',
    ];
  };
  const run = (command, args) => {
    const out = path.join(base, 'argv.json');
    fs.rmSync(out, { force: true });
    const cli = path.join(base, 'cli.js');
    fs.writeFileSync(cli, SCRIPT);
    const start = spawnParams(resolveCommand(command), args);
    const r = spawnSync(start.command, start.args, { shell: start.shell, windowsHide: true, encoding: 'utf8', env: { ...process.env, DEMO_OUT: out, DEMO_CLI: cli } });
    return { shell: start.shell, stderr: r.stderr, argv: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
  };

  it('through an npm shim every argument arrives as it is, % and line breaks too', () => {
    target('cli.js', SCRIPT);
    const args = [...hostile(), '100 %PATH%', '%', 'one\r\ntwo'];
    for (const shim of [nodeShim, nodeShim12]) expect(run(write('claude.cmd', shim), args)).toMatchObject({ shell: false, argv: args });
    expect(fs.existsSync(canary())).toBe(false);
  });

  it('through another wrapper every argument arrives as it is, and none runs a command', () => {
    target('cli.js', SCRIPT);
    const file = write('claude.cmd', [`@"${process.execPath}" "%~dp0node_modules\\demo\\cli.js" %*`]);
    expect(run(file, hostile())).toMatchObject({ shell: true, argv: hostile() });
    // One by one: what follows must not repair what one argument broke.
    for (const arg of hostile()) expect(run(file, [arg]), arg).toMatchObject({ argv: [arg] });
    expect(fs.existsSync(canary())).toBe(false);
  }, 60_000);

  // [lines of the wrapper, arguments it would change]. SCRIPT is found by its
  // variable: `call` doubles the ^ of the folder's name as well.
  const start = `"${process.execPath}" "%DEMO_CLI%"`;
  it.each([
    ['call', [`@call ${start} %*`], ['a^b', '^" & x']],
    ['call and a variable', ['@set ARGS=%*', `@call ${start} %ARGS%`], ['a^b']],
    ['delayed expansion', ['@echo off', 'setlocal EnableDelayedExpansion', `${start} %*`], ['!DEMO_OUT!', 'a!']],
    ['"%1"', ['@echo off', 'if "%1"=="-x" exit /b 1', `${start} %*`], ['a b', 'a & echo x>canary.txt', 'x"y']],
    ['"%*"', ['@echo off', 'set "ARGS=%*"', `${start} %ARGS%`], ['a b', 'a & echo x>canary.txt']],
    ['a bare %~1', ['@echo off', 'set FIRST=%~1', `${start} %*`], ['a & echo x>canary.txt']],
    ['nothing of the kind', ['@echo off', 'rem call "%1"', 'if "%~1"=="-x" exit /b 1', `${start} %*`], []],
  ])('a wrapper with %s: an argument arrives as it is or is refused', (_, lines, refused) => {
    const file = write('claude.cmd', lines);
    for (const arg of refused) expect(() => run(file, [arg]), arg).toThrow(/cannot pass on an argument unchanged/);
    for (const arg of [...hostile(), 'a^b', '-p']) {
      let got;
      try {
        got = run(file, [arg]);
      } catch (err) {
        expect(err.message, arg).toMatch(/KAPREK_CLAUDE_PATH/);
        continue;
      }
      expect(got, arg).toMatchObject({ argv: [arg] });
    }
    expect(run(file, ['-p', '--model', 'demo'])).toMatchObject({ argv: ['-p', '--model', 'demo'] });
    expect(fs.existsSync(canary())).toBe(false);
  }, 120_000);

  it('"%1" only concerns the first argument', () => {
    const lines = ['@echo off', 'if "%1"=="-x" exit /b 1', `${start} %*`];
    expect(run(write('claude.cmd', lines), ['-p', 'a & b'])).toMatchObject({ argv: ['-p', 'a & b'] });
    expect(() => run(write('claude.cmd', [...lines, 'shift']), ['-p', 'a & b'])).toThrow(/unchanged/);
  });

  it('a turn runs from such a folder', async () => {
    const say = (o) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(o)}\n`)});`;
    target('cli.js', `process.stdin.once('data', () => {${say({ type: 'system', subtype: 'init', session_id: 'demo', tools: [] })}${say({ type: 'result', subtype: 'success', is_error: false, session_id: 'demo', result: 'ok' })}process.stdin.destroy();});`);
    const before = process.env.KAPREK_CLAUDE_PATH;
    try {
      for (const lines of [nodeShim, nodeShim12, [`@"${process.execPath}" "%~dp0node_modules\\demo\\cli.js" %*`]]) {
        process.env.KAPREK_CLAUDE_PATH = write('claude.cmd', lines);
        expect(await startTurn({ cwd: base, prompt: 'demo' })).toMatchObject({ sessionId: 'demo', error: null });
      }
    } finally {
      if (before === undefined) delete process.env.KAPREK_CLAUDE_PATH;
      else process.env.KAPREK_CLAUDE_PATH = before;
    }
  }, 60_000);
});
