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

  it('of a script starts node, with the switches of its first line', () => {
    const script = target('cli.js');
    expect(resolveShim(write('claude.cmd', nodeShim))).toEqual({ command: process.execPath, argsPrefix: [script] });
    const switches = [...HEAD, ...NODE, `${START} --no-warnings --enable-source-maps "%dp0%\\node_modules\\demo\\cli.js" %*`];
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
    const start = spawnParams(resolveCommand(command), args);
    const r = spawnSync(start.command, start.args, { shell: start.shell, windowsHide: true, encoding: 'utf8', env: { ...process.env, DEMO_OUT: out } });
    return { shell: start.shell, stderr: r.stderr, argv: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
  };

  it('through an npm shim every argument arrives as it is, % and line breaks too', () => {
    target('cli.js', SCRIPT);
    const args = [...hostile(), '100 %PATH%', '%', 'one\r\ntwo'];
    expect(run(write('claude.cmd', nodeShim), args)).toMatchObject({ shell: false, argv: args });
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

  it('a turn runs from such a folder', async () => {
    const say = (o) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(o)}\n`)});`;
    target('cli.js', `process.stdin.once('data', () => {${say({ type: 'system', subtype: 'init', session_id: 'demo', tools: [] })}${say({ type: 'result', subtype: 'success', is_error: false, session_id: 'demo', result: 'ok' })}process.stdin.destroy();});`);
    const before = process.env.KAPREK_CLAUDE_PATH;
    try {
      for (const lines of [nodeShim, [`@"${process.execPath}" "%~dp0node_modules\\demo\\cli.js" %*`]]) {
        process.env.KAPREK_CLAUDE_PATH = write('claude.cmd', lines);
        expect(await startTurn({ cwd: base, prompt: 'demo' })).toMatchObject({ sessionId: 'demo', error: null });
      }
    } finally {
      if (before === undefined) delete process.env.KAPREK_CLAUDE_PATH;
      else process.env.KAPREK_CLAUDE_PATH = before;
    }
  }, 60_000);
});
