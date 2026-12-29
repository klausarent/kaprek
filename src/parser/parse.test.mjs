// Tests for the streaming digest parser.
// Run: npx vitest run src/parser
import { test, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestSession, redactJson, redactSecrets, registerSecret, clearRegisteredSecrets } from './parse.mjs';

// registerSecret() writes into module-level state, so one test's registered
// value must not survive into the next one's expectations.
afterEach(() => {
  clearRegisteredSecrets();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'mini-session.jsonl');

test('meta.title is the LAST ai-title (not the first)', async () => {
  const digest = await digestSession(FIXTURE);
  expect(digest.meta.title).toBe('Final title: Digest Parser Fixture');
});

test('events are sorted chronologically by timestamp', async () => {
  const digest = await digestSession(FIXTURE);
  const timestamps = digest.events.map((e) => e.ts);
  const sorted = [...timestamps].sort();
  expect(timestamps).toEqual(sorted);
  // Fixture timestamps are intentionally unsorted in the file -> the check is not trivially satisfied
  expect(digest.events.length).toBeGreaterThan(0);
});

test('exactly 1 user event (tool_result and isMeta do not count as user prompt)', async () => {
  const digest = await digestSession(FIXTURE);
  const userEvents = digest.events.filter((e) => e.kind === 'user');
  expect(userEvents.length).toBe(1);
  expect(userEvents[0].text).toBe('Build the digest parser for the session-viewer fixture.');
});

test('tool event: name Bash, resultRef null for a normal result, path for persisted output', async () => {
  const digest = await digestSession(FIXTURE);
  const toolEvents = digest.events.filter((e) => e.kind === 'tool');
  expect(toolEvents.length, 'two Bash tool_use in the fixture').toBe(2);

  const commitTool = toolEvents.find((e) => e.msgId === 'msg_A0000000000000000000001');
  expect(commitTool, 'Bash event for the git commit call is missing').toBeTruthy();
  expect(commitTool.name).toBe('Bash');
  expect(commitTool.resultRef).toBe(null);

  const persistedTool = toolEvents.find((e) => e.msgId === 'msg_C0000000000000000000001');
  expect(persistedTool, 'Bash event for the persisted-output call is missing').toBeTruthy();
  expect(persistedTool.name).toBe('Bash');
  expect(persistedTool.resultRef).toBe(
    'C:\\Users\\testuser\\.claude\\projects\\C--Users-testuser\\mini-session\\tool-results\\toolu_bash0000000000000002.txt',
  );
});

test('thinking is truncated when maxTextLen is small', async () => {
  const digest = await digestSession(FIXTURE, { maxTextLen: 10 });
  const thinkingEvents = digest.events.filter((e) => e.kind === 'thinking');
  expect(thinkingEvents.length).toBe(1);
  expect(thinkingEvents[0].text).toMatch(/^.{10} …\[truncated, \d+ chars\]$/);
});

test('meta.gitCommits counts only real git commit hits in Bash inputs', async () => {
  const digest = await digestSession(FIXTURE);
  expect(digest.meta.gitCommits).toBe(1);
});

test('marker lines without uuid/timestamp and malformed JSON lines do not crash the parser', async () => {
  await digestSession(FIXTURE);
});

test('meta.turns counts message.id groups once (not per content block)', async () => {
  const digest = await digestSession(FIXTURE);
  // msg A (text+thinking+tool_use), msg B (Agent spawn), msg C (Bash) = 3 message.id
  expect(digest.meta.turns).toBe(3);
});

test('subagent event has agentId null (unknown at spawn time)', async () => {
  const digest = await digestSession(FIXTURE);
  const subagentEvents = digest.events.filter((e) => e.kind === 'subagent');
  expect(subagentEvents.length).toBe(1);
  expect(subagentEvents[0].agentId).toBe(null);
  expect(subagentEvents[0].agentType).toBe('fast-worker');
  expect(subagentEvents[0].name).toBe('test123');
});

test('compact event contains preTokens/postTokens', async () => {
  const digest = await digestSession(FIXTURE);
  const compactEvents = digest.events.filter((e) => e.kind === 'compact');
  expect(compactEvents.length).toBe(1);
  expect(compactEvents[0].preTokens).toBe(120000);
  expect(compactEvents[0].postTokens).toBe(8000);
});

test('meta base fields are plausibly populated', async () => {
  const digest = await digestSession(FIXTURE);
  expect(digest.meta.sessionId).toBe('mini-session');
  expect(digest.meta.projectSlug).toBe('fixtures');
  expect(digest.meta.cwd).toBe('C:\\Users\\testuser\\projects\\demo-app');
  expect(digest.meta.models.sort()).toEqual(['claude-opus-5', 'claude-sonnet-5']);
  expect(digest.meta.startedAt).toBe('2026-07-28T09:00:00.000Z');
  // The last line with a timestamp in the fixture is system/local_command #2 (09:03:25) —
  // startedAt/endedAt reflect the ENTIRE time window of the file, not just the kept events.
  expect(digest.meta.endedAt).toBe('2026-07-28T09:03:25.000Z');
  expect(digest.meta.toolCalls, 'Bash x2 + Agent x1').toBe(3);
  expect(digest.meta.hasSubagents).toBe(true);
  expect(digest.meta.rawBytes).toBeGreaterThan(0);
  expect(typeof digest.meta.machine).toBe('string');
});

test('subagents are digested recursively with the same event shape', async () => {
  const digest = await digestSession(FIXTURE);
  expect(digest.subagents.length).toBe(1);
  const sub = digest.subagents[0];
  expect(sub.agentId).toBe('test123');
  expect(sub.meta.agentType).toBe('fast-worker');
  expect(sub.meta.description).toBe('Tests subagent digest');

  const subUserEvents = sub.events.filter((e) => e.kind === 'user');
  expect(subUserEvents.length).toBe(1);
  const subToolEvents = sub.events.filter((e) => e.kind === 'tool');
  expect(subToolEvents.length).toBe(1);
  expect(subToolEvents[0].name).toBe('Grep');

  const subTimestamps = sub.events.map((e) => e.ts);
  expect(subTimestamps).toEqual([...subTimestamps].sort());
});

test('truncation appends the original char count, not the truncated length', async () => {
  const digest = await digestSession(FIXTURE, { maxTextLen: 10, maxToolLen: 10 });
  const commitTool = digest.events.find((e) => e.kind === 'tool' && e.name === 'Bash' && e.resultRef === null);
  expect(commitTool.input).toMatch(/…\[truncated, \d+ chars\]$/);
});

test('interrupted tool_use without tool_result shows up as a tool event with result:null, not dropped', async () => {
  // Own mini fixture: a Bash tool_use that is NEVER followed by a tool_result
  // (simulates a session interrupted mid-tool-call).
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-interrupted-'));
  const tmpPath = path.join(tmpDir, 'interrupted-session.jsonl');
  const lines = [
    {
      parentUuid: null, isSidechain: false,
      promptId: 'p0000000-0000-0000-0000-000000000001', type: 'user',
      message: { role: 'user', content: 'Run a long command.' },
      uuid: 'u0000000-0000-0000-0000-000000000001', timestamp: '2026-07-29T10:00:00.000Z',
      cwd: 'C:\\tmp', sessionId: 'interrupted-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'u0000000-0000-0000-0000-000000000001', isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_X0000000000000000000001', type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_interrupted0000000001', name: 'Bash', input: { command: 'npm run build' } }],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000001', timestamp: '2026-07-29T10:00:05.000Z',
      cwd: 'C:\\tmp', sessionId: 'interrupted-session', version: '2.1.212', gitBranch: 'main',
    },
    // -- file ends abruptly here, no tool_result for toolu_interrupted0000000001 --
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath);
    const toolEvents = digest.events.filter((e) => e.kind === 'tool');
    expect(toolEvents.length, 'the open tool_use must still show up as an event').toBe(1);
    expect(toolEvents[0].name).toBe('Bash');
    expect(toolEvents[0].msgId).toBe('msg_X0000000000000000000001');
    expect(toolEvents[0].result).toBe(null);
    expect(toolEvents[0].resultRef).toBe(null);
    // meta.toolCalls (counts tool_use blocks) and the number of visible tool
    // events must now match, because nothing is dropped anymore.
    expect(digest.meta.toolCalls).toBe(1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('meta.gitCommits counts ONLY in Bash input.command, not in other input fields (e.g. description)', async () => {
  // Own mini fixture: a Bash tool_use whose `description` mentions "git commit"
  // but whose `command` does NOT contain it -> must not count.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-gitcommits-'));
  const tmpPath = path.join(tmpDir, 'gitcommits-session.jsonl');
  const lines = [
    {
      parentUuid: null, isSidechain: false,
      promptId: 'p0000000-0000-0000-0000-000000000003', type: 'user',
      message: { role: 'user', content: 'Please explain git commit, but do not run anything.' },
      uuid: 'u0000000-0000-0000-0000-000000000004', timestamp: '2026-07-29T12:00:00.000Z',
      cwd: 'C:\\tmp', sessionId: 'gitcommits-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'u0000000-0000-0000-0000-000000000004', isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_G0000000000000000000001', type: 'message', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'toolu_gitcommits0000000001', name: 'Bash',
          input: { command: 'npm run build', description: 'Do not run git commit, just build' },
        }],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000004', timestamp: '2026-07-29T12:00:05.000Z',
      cwd: 'C:\\tmp', sessionId: 'gitcommits-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'a0000000-0000-0000-0000-000000000004', isSidechain: false, type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_gitcommits0000000001', content: 'build ok' }],
      },
      uuid: 'u0000000-0000-0000-0000-000000000005', timestamp: '2026-07-29T12:00:06.000Z',
      cwd: 'C:\\tmp', sessionId: 'gitcommits-session', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath);
    expect(digest.meta.gitCommits, 'git commit only in description must not count').toBe(0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// redactSecrets (SECURITY) — digests are persisted, secrets from tool
// inputs/results must never show up there in plaintext.
// ---------------------------------------------------------------------------

test('redactSecrets: Anthropic/OpenAI/Stripe sk-... is redacted', () => {
  const text = 'Key: sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 in tool input';
  expect(redactSecrets(text)).toBe('Key: [REDACTED] in tool input');
});

test('redactSecrets: Stripe sk_test_/sk_live_ is redacted', () => {
  expect(redactSecrets('STRIPE_KEY sk_test_4eC39HqLyjWDarjtT1zdp7dc used')).toBe(
    'STRIPE_KEY [REDACTED] used',
  );
  expect(redactSecrets('sk_live_51AbCdEfGhIjKlMnOpQrSt')).toBe('[REDACTED]');
});

test('redactSecrets: Cloudflare cfXXX_... is redacted', () => {
  expect(redactSecrets('Token: cfat_AbCdEfGhIjKlMnOpQrStUvWxYz0123456')).toBe('Token: [REDACTED]');
});

test('redactSecrets: Google OAuth client secret GOCSPX-... is redacted', () => {
  expect(redactSecrets('client_secret=GOCSPX-AbCdEfGhIjKlMnOpQrStUvWx')).toBe('client_secret=[REDACTED]');
});

test('redactSecrets: Google refresh token 1//... is redacted', () => {
  expect(redactSecrets('refresh_token: 1//09FakeRefreshTokenAbCdEfGhIjKl')).toBe('refresh_token: [REDACTED]');
});

test('redactSecrets: Resend re_... is redacted', () => {
  expect(redactSecrets('RESEND_API_KEY re_AbCdEfGhIjKlMnOpQrStUvWxYz set')).toBe(
    'RESEND_API_KEY [REDACTED] set',
  );
});

test('redactSecrets: GitHub ghp_... and github_pat_... are redacted', () => {
  expect(redactSecrets('ghp_' + 'AbCdEfGh1234567890ABCDEFGHijkl')).toBe('[REDACTED]');
  expect(redactSecrets('github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz')).toBe('[REDACTED]');
});

test('redactSecrets: Bearer <token> becomes "Bearer [REDACTED]"', () => {
  expect(redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')).toBe(
    'Authorization: Bearer [REDACTED]',
  );
});

test('redactSecrets: KEY=VALUE/KEY: VALUE lines keep the key name, value is redacted', () => {
  expect(redactSecrets('MC_API_TOKEN=supergeheimerwert123')).toBe('MC_API_TOKEN=[REDACTED]');
  expect(redactSecrets('VAULT_TOKEN: "secretvalue12345"')).toBe('VAULT_TOKEN: "[REDACTED]"');
  expect(redactSecrets('DB_PASSWORD=hunter2secret')).toBe('DB_PASSWORD=[REDACTED]');
});

// The README promises TOKEN=, SECRET=, API_KEY= and PASSWORD= by name. Values
// are made up and carry no known key format, so only the name can catch them.
const VALUE = 'zq81' + 'Kw07xT';

test.each(['TOKEN', 'SECRET', 'API_KEY', 'PASSWORD', 'APIKEY', 'PASSWD', 'MY_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'DB_PASSWORD_2', 'X-API-KEY'])(
  'redactSecrets: %s is redacted in every spelling of an assignment',
  (name) => {
    const cases = [
      (v) => `${name}=${v}`,
      (v) => `export ${name}=${v} && run`,
      (v) => `${name}="${v}"`,
      (v) => `${name}='${v}' next`,
      (v) => `${name} = "${v}";`,
      (v) => `${name}: ${v}`,
      (v) => `${name}:${v}`,
      (v) => `${name}: "${v}"`,
      (v) => `${name}:\n${v}`,
      (v) => `const ${name} =\n  '${v}';`,
      (v) => `**${name}:** ${v}`,
      (v) => `env["${name}"] = "${v}"`,
      (v) => `echo '${name}='${v}`,
      (v) => `${name} ?= ${v}`,
      (v) => `${name} ||= '${v}'`,
      (v) => `${name} ??= '${v}'`,
      (v) => `${name} += "${v}"`,
      (v) => `const ${name}: string = "${v}";`,
      (v) => `${name}: str = "${v}"`,
      (v) => `${name}: |\n  ${v}\nport: 1`,
      (v) => `${name}: >-\r\n  ${v}`,
      (v) => `- name: ${name}\n  value: ${v}`,
      (v) => `{"name": "${name}", "value": "${v}"}`,
      (v) => JSON.stringify({ body: `- name: ${name}\n  value: "${v}"\n${name}: |\n  ${v}` }),
      (v) => `${name}:\u00a0${v}`,
      (v) => `{"${name}":"${v}","port":1}`,
      (v) => `{ "${name}" : "${v}" }`,
      (v) => JSON.stringify({ command: `export ${name}=${v}`, cwd: 'x' }),
      (v) => JSON.stringify({ command: `${name}="${v}" run`, cwd: 'x' }),
      (v) => JSON.stringify({ body: JSON.stringify({ [name]: v, port: 1 }) }),
    ];
    for (const build of cases) expect(redactSecrets(build(VALUE))).toBe(build('[REDACTED]'));
  },
);

test('redactSecrets: a quoted value goes completely, blanks and escaped quotes included', () => {
  expect(redactSecrets('PASSWORD="two words 1" ls')).toBe('PASSWORD="[REDACTED]" ls');
  expect(redactSecrets('PASSWORD="ab\\"cd efg" ls')).toBe('PASSWORD="[REDACTED]" ls');
  const nested = JSON.stringify({ body: JSON.stringify({ PASSWORD: 'ab"cd\\efg\\', port: 1 }) });
  expect(JSON.parse(JSON.parse(redactSecrets(nested)).body)).toEqual({ PASSWORD: '[REDACTED]', port: 1 });
  expect(redactSecrets('PASSWORD="ab"cdefg12 ls')).toBe('PASSWORD=[REDACTED] ls');
  expect(redactSecrets('PASSWORD="never12closed ls')).toBe('PASSWORD="[REDACTED] ls');
});

// Reported against 0.12.0: a quote within the first six characters ended the
// value, was then "too short", and the whole password stayed readable.
test.each([
  'ki$R":k%qiYgWZZ*',
  'ryK5t",@Y+q*.H{1',
  'a"b,cdefgh1234',
  "ab',cd;efgh1234",
  '"rJ<#ORN1q<Dz#~+',
  '"a",b1cdefgh234',
  '`]`FgQA7~y#Zle9x',
  "'x':b1cdefgh234",
])('redactSecrets: a password holding a quote goes completely: %s', (password) => {
  for (const name of ['TOKEN', 'DB_PASSWORD']) {
    for (const build of [(v) => `${name}=${v}`, (v) => `export ${name}=${v} && run`, (v) => `${name}: ${v}`]) {
      const out = redactSecrets(build(password));
      // An opening quote may stay in front of the marker.
      expect(out.replace(/["'`]\[REDACTED\]/, '[REDACTED]')).toBe(build('[REDACTED]'));
      const inJson = redactSecrets(JSON.stringify({ c: build(password), p: 1 }));
      expect(JSON.parse(inJson)).toEqual({ c: out, p: 1 });
    }
  }
});

test('redactSecrets: random passwords leave nothing readable and JSON stays JSON', () => {
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * n);
  };
  let readable = 0;
  for (let i = 0; i < 20_000; i++) {
    let password = '';
    for (let k = 0; k < 16; k++) password += String.fromCharCode(33 + random(94));
    if (!redactSecrets(`DB_PASSWORD=${password}`).includes('[REDACTED]')) readable += 1;
    const line = JSON.stringify({ c: `export TOKEN=${password}`, body: JSON.stringify({ c: `PASSWORD: ${password}\nport: 1` }), p: 1 });
    const out = JSON.parse(redactSecrets(line));
    expect(out.p, line).toBe(1);
    expect(Object.keys(JSON.parse(out.body)), line).toEqual(['c']);
  }
  // `$ABC` or `"a","…` can come up by chance and is then left alone.
  expect(readable).toBeLessThanOrEqual(2);
});

test.each([
  ['PASSWORD: Sommerferien # prod', 'PASSWORD: [REDACTED] # prod'],
  ['PASSWORD: Sommerferien', 'PASSWORD: [REDACTED]'],
  ['PASSWORD: Xk(9sd82mKqLp', 'PASSWORD: [REDACTED]'],
  ['PASSWORD: LeeK9Ww(NyXKUYdd # prod', 'PASSWORD: [REDACTED] # prod'],
  ['PASSWORD: sommer.ferien', 'PASSWORD: [REDACTED]'],
  ['API_KEY = abcdefghijklmnop  # test', 'API_KEY = [REDACTED]  # test'],
  ['PASSWORD=<abcd1234>', 'PASSWORD=[REDACTED]'],
  ['PASSWORD=<=djS=?gpOJ-CFd>', 'PASSWORD=[REDACTED]'],
  // The quote around the assignment is open, so the one inside looks like its end.
  ['export "DB_PASSWORD=ab",x9Kq2$mLp"', 'export "DB_PASSWORD=[REDACTED]"'],
  ['PASSWORD=$(KUZ9^M7s9BC[k)', 'PASSWORD=[REDACTED]'],
])('redactSecrets: looks like code or prose, is a password: %s', (text, expected) => {
  expect(redactSecrets(text)).toBe(expected);
});

// The README names these under Privacy. A change here is a change there.
test.each([
  'password=zq81Kw07xT',
  'DB_PASS=zq81Kw07xT',
  'PASSWORD=ab12c',
  'PASSWORD: geheim!',
  'PASSWORD: Sommerferien und dann mehr',
  'PASSWORD: Sommerferien vorbei.',
  'PASSWORD=$ECRETWORD',
  'PASSWORD="k";"EgGXng*"Py',
  'PASSWORD="$(abc1234)"',
  'PASSWORD = config.sommerferien',
  'PASSWORD = readFrom(sommer)',
  'ENV TOKEN zq81Kw07xT',
  '<TOKEN>zq81Kw07xT</TOKEN>',
  '"TOKEN": ["zq81Kw07xT"]',
  '"TOKEN": {"value": "zq81Kw07xT"}',
])('redactSecrets: known gap, named in the README: %s', (text) => {
  expect(redactSecrets(text)).toBe(text);
});

test('redactSecrets: an unquoted value ends at the first blank', () => {
  expect(redactSecrets('PASSWORD=zq81Kw07xT rest of it')).toBe('PASSWORD=[REDACTED] rest of it');
  expect(redactSecrets('TOKEN: |\n  zq81Kw07xT\n  second12line')).toBe('TOKEN: |\n  [REDACTED]\n  second12line');
});

test('redactSecrets: a short password is redacted, a number under a JSON name stays valid JSON', () => {
  expect(redactSecrets('PASSWORD=hunter2')).toBe('PASSWORD=[REDACTED]');
  expect(redactSecrets('PASSWORD: hunter2')).toBe('PASSWORD: [REDACTED]');
  expect(redactSecrets('{"SECRET": 1234567890, "port": 1}')).toBe('{"SECRET": "[REDACTED]", "port": 1}');
});

test.each([
  'max_tokens: 4096',
  'MAX_TOKENS: 4096',
  'MAX_TOKENS=200000000',
  '{"max_tokens":128000,"MAX_TOKENS":128000}',
  'tokenizer="cl100k_base_large"',
  'TOKENIZER=cl100k_base_large',
  'total_tokens: 12345678',
  '{"total_tokens":12345678,"input_tokens":87654321}',
  'token = readToken(file)',
  'const TOKEN = readToken(file);',
  'const TOKEN = config.token;',
  'const TOKEN = tokens.current;',
  'TOKEN = os.getenv("X")',
  'const TOKEN = "a".repeat(64);',
  'const TOKEN: string = readToken(file, "x");',
  'TOKEN: string;',
  'if (TOKEN === undefined) return;',
  'TOKEN::parseSomething',
  'SECRET: Zugangsdaten liegen im Tresor.',
  'Das TOKEN ist abgelaufen, das PASSWORD auch.',
  'SECRETARY=Hildegard',
  'PASSWORDLESS=activated',
  'TOKEN=$MY_TOKEN',
  'TOKEN="${MY_TOKEN}"',
  'TOKEN: ${{ secrets.MY_TOKEN }}',
  'API_KEY=<your-key-here>',
  'API_KEY=<Dein Schlüssel>',
  'API_KEY = process.env.API_KEY;',
  'TOKEN=$(cat /run/secrets/token)',
  'TOKEN=\nNEXT_LINE=something',
  'names such as `TOKEN=`/`API_KEY=`-style assignments and `others`',
])('redactSecrets: no secret, stays as it is: %s', (text) => {
  expect(redactSecrets(text)).toBe(text);
});

test('redactSecrets: a line of 3 MB is no way to stall it', () => {
  const size = 3 * 1024 * 1024;
  const units = ['x', ' ', '"', '\\', 'TOKEN', 'TOKEN ', 'TOKEN=', 'TOKEN="', 'TOKEN=\\"', 'TOKEN=$(', 'TOKEN=<', 'TOKEN"=[', 'TOKEN"=1,', 'TOKEN:"$(x', 'TOKEN: f(', 'TOKEN = f(a ', 'TOKEN="a",', 'TOKEN: ab ab ', 'const TOKEN: str = ', '"TOKEN","value":'];
  for (const unit of units) {
    for (const start of ['', 'TOKENS', 'TOKEN=', 'TOKEN: "']) {
      const line = start + unit.repeat(Math.ceil(size / unit.length));
      const before = performance.now();
      redactSecrets(line);
      // Measured: under 0.3 s. Quadratic behaviour would take minutes.
      expect(performance.now() - before, JSON.stringify(start + unit)).toBeLessThan(5000);
    }
  }
}, 120_000);

test('redactJson: strings, keys and values under a secret name; the shape stays', () => {
  const input = { command: `export MY_TOKEN=${VALUE}`, env: { API_KEY: VALUE, MAX_TOKENS: 200000000, PORT: 8080 }, list: [`PASSWORD=${VALUE}`, null, true] };
  expect(redactJson(input)).toEqual({
    command: 'export MY_TOKEN=[REDACTED]',
    env: { API_KEY: '[REDACTED]', MAX_TOKENS: 200000000, PORT: 8080 },
    list: ['PASSWORD=[REDACTED]', null, true],
  });
  expect(redactJson([{ name: 'API_KEY', value: VALUE }, { Name: 'PORT', Value: VALUE }])).toEqual([{ name: 'API_KEY', value: '[REDACTED]' }, { Name: 'PORT', Value: VALUE }]);
  expect(redactJson(null)).toBe(null);
});

test('redactSecrets: umlaut text stays unchanged', () => {
  const text = 'Änderungen für das Projekt: ä ö ü ß Straße, Größe, Prüfung.';
  expect(redactSecrets(text)).toBe(text);
});

test('redactSecrets: short/harmless strings are NOT redacted', () => {
  expect(redactSecrets('sk-kurz')).toBe('sk-kurz');
  expect(redactSecrets('PORT=8080')).toBe('PORT=8080');
  expect(redactSecrets('ID=12345678')).toBe('ID=12345678');
  expect(redactSecrets('re_kurz')).toBe('re_kurz');
  expect(redactSecrets('normal text without secrets')).toBe('normal text without secrets');
});

test('registerSecret: a registered literal is redacted even though no pattern would match it', () => {
  // The shape a 64-hex instance token has (see src/server/token.mjs) is
  // indistinguishable from a sha256 hash, so it is registered, not matched.
  const tokenShaped = 'a1b2c3d4'.repeat(8);
  expect(redactSecrets(`token ${tokenShaped} here`)).toContain(tokenShaped);

  registerSecret(tokenShaped);
  expect(redactSecrets(`token ${tokenShaped} here`)).toBe('token [REDACTED] here');
  // Every occurrence, not just the first.
  expect(redactSecrets(`${tokenShaped}/${tokenShaped}`)).toBe('[REDACTED]/[REDACTED]');
});

test('registerSecret: a value too short to replace safely is ignored', () => {
  registerSecret('abc');
  expect(redactSecrets('abc and abcdef')).toBe('abc and abcdef');
});

test('clearRegisteredSecrets: a cleared value is no longer redacted', () => {
  const value = 'b'.repeat(32);
  registerSecret(value);
  expect(redactSecrets(value)).toBe('[REDACTED]');
  clearRegisteredSecrets();
  expect(redactSecrets(value)).toBe(value);
});

test('redactSecrets: non-strings/empty string stay unchanged (no crash)', () => {
  expect(redactSecrets(null)).toBe(null);
  expect(redactSecrets(undefined)).toBe(undefined);
  expect(redactSecrets('')).toBe('');
  expect(redactSecrets(42)).toBe(42);
});

test('integration: digestSession redacts a secret in a tool_result before truncation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-secret-'));
  const tmpPath = path.join(tmpDir, 'secret-session.jsonl');
  const fakeToken = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789FakeToken';
  const lines = [
    {
      parentUuid: null, isSidechain: false,
      promptId: 'p0000000-0000-0000-0000-000000000002', type: 'user',
      message: { role: 'user', content: 'Please read the secret from the .env file.' },
      uuid: 'u0000000-0000-0000-0000-000000000002', timestamp: '2026-07-29T11:00:00.000Z',
      cwd: 'C:\\tmp', sessionId: 'secret-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'u0000000-0000-0000-0000-000000000002', isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_S0000000000000000000001', type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_secret0000000000001', name: 'Bash', input: { command: 'cat .env' } }],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000002', timestamp: '2026-07-29T11:00:05.000Z',
      cwd: 'C:\\tmp', sessionId: 'secret-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'a0000000-0000-0000-0000-000000000002', isSidechain: false, type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_secret0000000000001',
            content: `ANTHROPIC_API_KEY=${fakeToken}`,
          },
        ],
      },
      uuid: 'u0000000-0000-0000-0000-000000000003', timestamp: '2026-07-29T11:00:06.000Z',
      cwd: 'C:\\tmp', sessionId: 'secret-session', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath);
    const toolEvent = digest.events.find((e) => e.kind === 'tool');
    expect(toolEvent, 'tool event is missing').toBeTruthy();
    expect(toolEvent.result.includes('[REDACTED]'), 'digest must contain [REDACTED]').toBe(true);
    expect(toolEvent.result.includes(fakeToken), 'digest must NOT contain the real token').toBe(false);
    expect(
      toolEvent.result.includes('AbCdEfGhIjKlMnOpQrStUvWxYz'),
      'also no substrings of the token',
    ).toBe(false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: an ai-title marker carrying a secret is redacted in digest.meta.title', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-title-secret-'));
  const tmpPath = path.join(tmpDir, 'title-secret-session.jsonl');
  const fakeToken = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789FakeToken';
  const lines = [{ type: 'ai-title', aiTitle: `Fix ${fakeToken}`, sessionId: 'title-secret-session' }];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath);
    expect(digest.meta.title).toContain('[REDACTED]');
    expect(digest.meta.title).not.toContain(fakeToken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: digestSession({ redact: false }) leaves a secret in the ai-title in plaintext (opt-out)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-title-secret-noredact-'));
  const tmpPath = path.join(tmpDir, 'title-secret-session.jsonl');
  const fakeToken = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789FakeToken';
  const lines = [{ type: 'ai-title', aiTitle: `Fix ${fakeToken}`, sessionId: 'title-secret-session' }];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath, { redact: false });
    expect(digest.meta.title).toContain(fakeToken);
    expect(digest.meta.title).not.toContain('[REDACTED]');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: a subagent name/description carrying a secret is redacted in the event AND in subagents[].meta', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-subagent-secret-'));
  const tmpPath = path.join(tmpDir, 'subagent-secret-session.jsonl');
  const fakeToken = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789FakeToken';
  const lines = [
    {
      parentUuid: null, isSidechain: false,
      promptId: 'p0000000-0000-0000-0000-000000000010', type: 'user',
      message: { role: 'user', content: 'Spawn a subagent.' },
      uuid: 'u0000000-0000-0000-0000-000000000010', timestamp: '2026-07-29T13:00:00.000Z',
      cwd: 'C:\\tmp', sessionId: 'subagent-secret-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'u0000000-0000-0000-0000-000000000010', isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_SA000000000000000000001', type: 'message', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'toolu_agent_secret0000001', name: 'Agent',
          input: { name: `agent-${fakeToken}`, subagent_type: 'fast-worker', description: `Uses key ${fakeToken}`, prompt: 'do it' },
        }],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000010', timestamp: '2026-07-29T13:00:05.000Z',
      cwd: 'C:\\tmp', sessionId: 'subagent-secret-session', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  const subagentsDir = path.join(tmpDir, 'subagent-secret-session', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  fs.writeFileSync(path.join(subagentsDir, `agent-${fakeToken}.jsonl`), '', 'utf8');
  fs.writeFileSync(
    path.join(subagentsDir, `agent-${fakeToken}.meta.json`),
    JSON.stringify({ agentType: 'fast-worker', description: `Uses key ${fakeToken}`, name: `agent-${fakeToken}` }),
    'utf8',
  );

  try {
    const digest = await digestSession(tmpPath);
    const subagentEvent = digest.events.find((e) => e.kind === 'subagent');
    expect(subagentEvent, 'subagent event is missing').toBeTruthy();
    expect(subagentEvent.name).toContain('[REDACTED]');
    expect(subagentEvent.name).not.toContain(fakeToken);
    expect(subagentEvent.description).toContain('[REDACTED]');
    expect(subagentEvent.description).not.toContain(fakeToken);

    expect(digest.subagents.length).toBe(1);
    const subMeta = digest.subagents[0].meta;
    expect(subMeta.name).toContain('[REDACTED]');
    expect(subMeta.name).not.toContain(fakeToken);
    expect(subMeta.description).toContain('[REDACTED]');
    expect(subMeta.description).not.toContain(fakeToken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: digestSession({ redact: false }) leaves subagent name/description in plaintext (opt-out)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-subagent-secret-noredact-'));
  const tmpPath = path.join(tmpDir, 'subagent-secret-session.jsonl');
  const fakeToken = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789FakeToken';
  const lines = [
    {
      parentUuid: null, isSidechain: false,
      promptId: 'p0000000-0000-0000-0000-000000000011', type: 'user',
      message: { role: 'user', content: 'Spawn a subagent.' },
      uuid: 'u0000000-0000-0000-0000-000000000011', timestamp: '2026-07-29T14:00:00.000Z',
      cwd: 'C:\\tmp', sessionId: 'subagent-secret-session-2', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'u0000000-0000-0000-0000-000000000011', isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_SA000000000000000000002', type: 'message', role: 'assistant',
        content: [{
          type: 'tool_use', id: 'toolu_agent_secret0000002', name: 'Agent',
          input: { name: `agent-${fakeToken}`, subagent_type: 'fast-worker', description: `Uses key ${fakeToken}`, prompt: 'do it' },
        }],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000011', timestamp: '2026-07-29T14:00:05.000Z',
      cwd: 'C:\\tmp', sessionId: 'subagent-secret-session-2', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath, { redact: false });
    const subagentEvent = digest.events.find((e) => e.kind === 'subagent');
    expect(subagentEvent.name).toContain(fakeToken);
    expect(subagentEvent.description).toContain(fakeToken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: digestSession({ redact: false }) leaves a secret in plaintext (opt-out)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-no-redact-'));
  const tmpPath = path.join(tmpDir, 'secret-session.jsonl');
  const fakeToken = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789FakeToken';
  const lines = [
    {
      parentUuid: null, isSidechain: false,
      promptId: 'p0000000-0000-0000-0000-000000000003', type: 'user',
      message: { role: 'user', content: 'Please read the secret from the .env file.' },
      uuid: 'u0000000-0000-0000-0000-000000000004', timestamp: '2026-07-29T12:00:00.000Z',
      cwd: 'C:\\tmp', sessionId: 'secret-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'u0000000-0000-0000-0000-000000000004', isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_S0000000000000000000002', type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_secret0000000000002', name: 'Bash', input: { command: 'cat .env' } }],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000004', timestamp: '2026-07-29T12:00:05.000Z',
      cwd: 'C:\\tmp', sessionId: 'secret-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'a0000000-0000-0000-0000-000000000004', isSidechain: false, type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_secret0000000000002',
            content: `ANTHROPIC_API_KEY=${fakeToken}`,
          },
        ],
      },
      uuid: 'u0000000-0000-0000-0000-000000000005', timestamp: '2026-07-29T12:00:06.000Z',
      cwd: 'C:\\tmp', sessionId: 'secret-session', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath, { redact: false });
    const toolEvent = digest.events.find((e) => e.kind === 'tool');
    expect(toolEvent, 'tool event is missing').toBeTruthy();
    expect(toolEvent.result.includes(fakeToken), 'redact:false must leave the real token in plaintext').toBe(true);
    expect(toolEvent.result.includes('[REDACTED]'), 'redact:false must NOT redact').toBe(false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a single user line with SEVERAL tool_result blocks yields one tool event each (parallel calls)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-parser-parallel-'));
  const tmpPath = path.join(tmpDir, 'parallel-session.jsonl');
  const lines = [
    {
      parentUuid: null, isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-sonnet-5', id: 'msg_P0000000000000000000001', type: 'message', role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_par_a', name: 'Read', input: { file_path: 'C:\tmp\a.txt' } },
          { type: 'tool_use', id: 'toolu_par_b', name: 'Grep', input: { pattern: 'foo' } },
        ],
        stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000010', timestamp: '2026-07-29T11:00:00.000Z',
      cwd: 'C:\tmp', sessionId: 'parallel-session', version: '2.1.212', gitBranch: 'main',
    },
    {
      parentUuid: 'a0000000-0000-0000-0000-000000000010', isSidechain: false, type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_par_a', content: 'contents of a' },
          { type: 'tool_result', tool_use_id: 'toolu_par_b', content: 'grep match foo' },
        ],
      },
      uuid: 'u0000000-0000-0000-0000-000000000010', timestamp: '2026-07-29T11:00:02.000Z',
      cwd: 'C:\tmp', sessionId: 'parallel-session', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  try {
    const digest = await digestSession(tmpPath);
    const toolEvents = digest.events.filter((e) => e.kind === 'tool');
    expect(toolEvents.length, 'both parallel results must become events').toBe(2);
    const names = toolEvents.map((e) => e.name).sort();
    expect(names).toEqual(['Grep', 'Read']);
    expect(toolEvents.find((e) => e.name === 'Read').result).toBe('contents of a');
    expect(toolEvents.find((e) => e.name === 'Grep').result).toBe('grep match foo');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('empty thinking blocks (signature-only) produce NO event', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-empty-thinking-'));
  const tmpPath = path.join(tmpDir, 'empty-thinking.jsonl');
  const lines = [
    {
      parentUuid: null, isSidechain: false, type: 'assistant',
      message: {
        model: 'claude-fable-5', id: 'msg_T0000000000000000000001', type: 'message', role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'AAAA' },
          { type: 'thinking', thinking: 'real thought survives', signature: 'BBBB' },
          { type: 'text', text: 'answer' },
        ],
        stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
      },
      uuid: 'a0000000-0000-0000-0000-000000000021', timestamp: '2026-07-29T12:00:00.000Z',
      cwd: 'C:\tmp', sessionId: 'empty-thinking', version: '2.1.212', gitBranch: 'main',
    },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  try {
    const digest = await digestSession(tmpPath);
    const thinking = digest.events.filter((e) => e.kind === 'thinking');
    expect(thinking.length).toBe(1);
    expect(thinking[0].text).toBe('real thought survives');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('title falls back to the last-prompt user message when no ai-title exists, capped at 100 chars', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-title-fallback-'));
  const tmpPath = path.join(tmpDir, 'no-ai-title.jsonl');
  const longPrompt = 'Please analyse the chronicle data and build the digest report. '.repeat(4);
  const lines = [
    {
      parentUuid: null, isSidechain: false, type: 'user',
      message: { role: 'user', content: longPrompt },
      uuid: 'user-prompt-uuid-1', timestamp: '2026-07-29T12:00:00.000Z',
      cwd: 'C:\tmp', sessionId: 'no-ai-title', version: '2.1.212', gitBranch: 'main',
    },
    { type: 'last-prompt', leafUuid: 'user-prompt-uuid-1', sessionId: 'no-ai-title' },
  ];
  fs.writeFileSync(tmpPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  try {
    const digest = await digestSession(tmpPath);
    expect(digest.meta.title).not.toBe(null);
    expect(digest.meta.title.startsWith('Please analyse the chronicle')).toBe(true);
    expect(digest.meta.title.length).toBeLessThanOrEqual(101);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('redactSecrets: the shapes both peer reviews flagged', () => {
  // Slack, npm, AWS, JWT, PEM, and credentials in a URL — each specific
  // enough not to match ordinary prose or code, since redaction here is
  // persisted, not warned.
  expect(redactSecrets(`slack ${'xox' + 'b'}-1234567890-0987654321-abcdefghijklmnop here`)).toContain('[REDACTED]');
  expect(redactSecrets('npm_' + 'a'.repeat(36))).toContain('[REDACTED]');
  expect(redactSecrets('key AKIAIOSFODNN7EXAMPLE end')).toContain('[REDACTED]');
  expect(redactSecrets('token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij here')).toContain('[REDACTED]');
  expect(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----')).not.toContain('MIIabc');
});

test('redactSecrets: URL credentials lose the password, keep the username', () => {
  // Which account a transcript talked about is what makes it readable later;
  // the password is the secret half.
  const out = redactSecrets('clone from https://klaus:hunter2@git.example.com/repo');
  expect(out).toContain('klaus');
  expect(out).not.toContain('hunter2');
  expect(out).toContain('[REDACTED]');
});

test('redactSecrets: ordinary text and hashes are left alone', () => {
  // A false positive here permanently mangles a transcript, so the patterns
  // must not fire on prose, commit hashes, or content digests.
  const safe = 'The commit a1b2c3d4e5f6a7b8c9d0 fixed the AKIALOOKSLIKE parser and the keyword handling.';
  expect(redactSecrets(safe)).toBe(safe);
  expect(redactSecrets('Visit https://example.com/path and read the docs.')).toContain('example.com');
});
