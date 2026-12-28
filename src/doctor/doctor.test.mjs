// doctor tests — one ok and one broken case per check, plus the fixture
// byte-equality guarantee (doctor without --fix mutates NOTHING), the
// limited --fix surface (exactly two effects), and the --json structure.
//
// The legacy fixtures (src/testdata/legacy-datadir/) are COPIED into a
// tmpdir per test, exactly like legacy-datadir.test.mjs does it — the
// committed fixtures are never opened by any store.
import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDoctor } from './doctor.mjs';
import {
  checkTranscriptDrift,
  checkHooks,
  checkSearchIndex,
  checkPolicy,
  checkPresets,
  checkLedger,
  checkContextState,
  checkGrants,
  checkTriggersDegraded,
  checkProxyRoute,
  DRIFT_SAMPLE_SIZE,
} from './checks.mjs';
import { parseDoctorArgs, printDoctorReport, runDoctorCommand } from '../cli/doctor.mjs';
import { install as installHook } from '../cli/hooks.mjs';
import { getPackageName } from '../lib/appdir.mjs';
import { appendSessionEvent } from '../ledger/sessions.mjs';
import { writeContextState, STATE_MAX_AGE_MS } from '../policy/prompt-context-state.mjs';
import { openSearchDb, SCHEMA_VERSION } from '../search/index.mjs';
import { openTriggers } from '../triggers/registry.mjs';
import { appendRun } from '../orchestrator/runs.mjs';
import { writePid } from '../proxy/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, '..', 'testdata', 'legacy-datadir');

const TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const tmpDirs = [];
afterAll(() => {
  // Windows can hold a just-closed sqlite handle (AV scan, WAL teardown) for
  // a moment after close(), and depending on the Node version that shows up
  // as EBUSY, EPERM or ENOTEMPTY — all three get a short retry (rmSync's own
  // maxRetries does not wait on Node 24, hence the loop). A dir still EBUSY
  // after that is the OS temp cleaner's job, never a test failure: every
  // assertion above ran against the copies, not these directories. EPERM or
  // ENOTEMPTY that outlasts the retries is NOT swallowed: on Windows that is
  // what a handle a test forgot to close looks like, and it must stay loud.
  for (const dir of tmpDirs) {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (!TRANSIENT_RM_CODES.has(err.code)) throw err;
        if (attempt >= 4) {
          if (err.code === 'EBUSY') break; // give up quietly; temp cleaner wins
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
    }
  }
});

/** A fresh tmpdir, registered for cleanup. */
function tmpdir(prefix = 'kaprek-doctor-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Copies the legacy fixture into a fresh tmpdir (never opens the original). */
function copyFixture() {
  const dir = tmpdir();
  fs.cpSync(FIXTURE_DIR, dir, { recursive: true });
  return dir;
}

/** Byte-for-byte comparison of a tmpdir copy against the committed fixture. `except` holds top-level names (or `name/` prefixes) to skip. */
function changedFiles(copyDir, except = []) {
  const skipped = (relPath) => except.some((e) => relPath === e || relPath.startsWith(`${e}/`) || (e.endsWith('.db') && relPath.startsWith(e)));
  const changed = [];
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(FIXTURE_DIR, rel))) {
      const relPath = rel ? path.join(rel, name) : name;
      if (skipped(relPath)) continue;
      const fixturePath = path.join(FIXTURE_DIR, relPath);
      const copyPath = path.join(copyDir, relPath);
      if (fs.statSync(fixturePath).isDirectory()) {
        walk(relPath);
        continue;
      }
      let copyBuf = null;
      try {
        copyBuf = fs.readFileSync(copyPath);
      } catch {
        changed.push(`${relPath} (missing in copy)`);
        continue;
      }
      if (!copyBuf.equals(fs.readFileSync(fixturePath))) changed.push(relPath);
    }
  };
  walk('');
  // Files that exist ONLY in the copy (the --fix surface must not add any).
  const walkCopy = (rel) => {
    for (const name of fs.readdirSync(path.join(copyDir, rel))) {
      const relPath = rel ? path.join(rel, name) : name;
      if (skipped(relPath)) continue;
      const copyPath = path.join(copyDir, relPath);
      const fixturePath = path.join(FIXTURE_DIR, relPath);
      if (!fs.existsSync(fixturePath)) {
        changed.push(`${relPath} (extra in copy)`);
        continue;
      }
      if (fs.statSync(copyPath).isDirectory()) walkCopy(relPath);
    }
  };
  walkCopy('');
  return changed;
}

function byId(report, id) {
  return report.checks.find((c) => c.id === id);
}

const ALL_CHECK_IDS = ['transcript-drift', 'hooks', 'search-index', 'policy', 'presets', 'ledger', 'context-state', 'grants', 'triggers-degraded', 'proxy-route'];

const HOOK_EVENTS = ['Stop', 'SessionStart', 'SessionEnd', 'UserPromptSubmit'];

function hookFixture(events, { missingScript = false, managed = true } = {}) {
  const dir = tmpdir();
  const script = path.join(dir, 'synthetic-hook.mjs');
  if (!missingScript) fs.writeFileSync(script, '// synthetic hook\n', 'utf8');
  const settingsPath = path.join(dir, 'synthetic-settings.json');
  const command = `node "${script}"${managed ? ` --managed-by=${getPackageName()}` : ''}`;
  fs.writeFileSync(settingsPath, `${JSON.stringify({ hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: 'command', command }] }]])) }, null, 2)}\n`, 'utf8');
  return { dataDir: dir, settingsPath, script };
}

/** Writes a session jsonl with `okLines` well-formed lines and `broken` junk lines. Returns the scan root. */
function writeScanRoot({ okLines = 10, broken = 0, unknownType = 0 } = {}) {
  const rootDir = tmpdir();
  const project = path.join(rootDir, 'proj');
  fs.mkdirSync(project, { recursive: true });
  const lines = [];
  for (let i = 0; i < okLines; i += 1) {
    lines.push(JSON.stringify({ type: 'user', uuid: `u${i}`, timestamp: '2026-08-24T08:00:00.000Z', message: { content: `hello ${i}` } }));
  }
  for (let i = 0; i < broken; i += 1) lines.push('{not json');
  for (let i = 0; i < unknownType; i += 1) lines.push(JSON.stringify({ type: 'brand-new-marker', uuid: `x${i}`, timestamp: '2026-08-24T08:00:00.000Z' }));
  fs.writeFileSync(path.join(project, 'session-1.jsonl'), `${lines.join('\n')}\n`, 'utf8');
  return rootDir;
}

describe('doctor checks', () => {
  it('transcript-drift: clean transcripts are ok', async () => {
    const result = await checkTranscriptDrift({ rootDir: writeScanRoot({ okLines: 20 }) });
    expect(result.status).toBe('ok');
  });

  it('transcript-drift: no transcripts at all is ok, not a fault', async () => {
    const result = await checkTranscriptDrift({ rootDir: tmpdir() });
    expect(result.status).toBe('ok');
  });

  it('transcript-drift: 1%+ unusable lines warn (threshold)', async () => {
    // exactly 1 of 100 = 1.0% -> warn, not fail
    const result = await checkTranscriptDrift({ rootDir: writeScanRoot({ okLines: 97, broken: 2, unknownType: 1 }) });
    expect(result.status).toBe('warn');
  });

  it('transcript-drift: the session markers newer Claude Code versions write are known, not drift', async () => {
    const rootDir = writeScanRoot({ okLines: 4 });
    const markers = [
      { type: 'atis-latch', sessionId: 's1', atis: true },
      { type: 'custom-title', sessionId: 's1', customTitle: 'x' },
      { type: 'agent-name', sessionId: 's1', agentName: 'x' },
      { type: 'cost-state', sessionId: 's1', totalCostUSD: 0 },
    ];
    fs.appendFileSync(path.join(rootDir, 'proj', 'session-1.jsonl'), `${markers.map((m) => JSON.stringify(m)).join('\n')}\n`, 'utf8');
    const result = await checkTranscriptDrift({ rootDir });
    expect(result.status).toBe('ok');
    expect(result.message).toContain('0 of 8 sampled lines unusable');
  });

  it('transcript-drift: 10%+ unusable lines fail (threshold)', async () => {
    const result = await checkTranscriptDrift({ rootDir: writeScanRoot({ okLines: 80, broken: 20 }) });
    expect(result.status).toBe('fail');
  });

  it('transcript-drift: samples only the newest transcripts', async () => {
    const rootDir = tmpdir();
    const project = path.join(rootDir, 'proj');
    fs.mkdirSync(project, { recursive: true });
    for (let i = 0; i < DRIFT_SAMPLE_SIZE + 3; i += 1) {
      const file = path.join(project, `s${i}.jsonl`);
      fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u', timestamp: '2026-08-24T08:00:00.000Z', message: { content: 'x' } })}\n`, 'utf8');
      const t = Date.now() - (DRIFT_SAMPLE_SIZE + 3 - i) * 1000;
      fs.utimesSync(file, new Date(t), new Date(t));
    }
    const result = await checkTranscriptDrift({ rootDir });
    expect(result.message).toContain(`across ${DRIFT_SAMPLE_SIZE} transcript`);
  });

  it('hooks: all four entries intact is ok', () => {
    const dataDir = tmpdir();
    const settingsPath = path.join(tmpdir(), 'settings.json');
    const script = path.join(tmpdir(), 'hook-stop.mjs');
    fs.writeFileSync(script, '// fake hook\n', 'utf8');
    installHook({ settingsPath, hookScriptPath: script, sessionStartScriptPath: script, sessionEndScriptPath: script, userPromptScriptPath: script });
    const before = fs.readFileSync(settingsPath);
    const result = checkHooks({ dataDir, settingsPath });
    expect(result.status).toBe('ok');
    expect(fs.readFileSync(settingsPath)).toEqual(before);
  });

  it.each(HOOK_EVENTS)('hooks: missing %s warns and names that event', (missing) => {
    const fixture = hookFixture(HOOK_EVENTS.filter((event) => event !== missing));
    const before = fs.readFileSync(fixture.settingsPath);
    const result = checkHooks(fixture);
    expect(result.status).toBe('warn');
    expect(result.message).toContain(`${missing} is not installed`);
    expect(result.message).toContain('kaprek hooks install');
    expect(result.detail).toContain(`${missing}: not installed`);
    expect(fs.readFileSync(fixture.settingsPath)).toEqual(before);
  });

  it.each(['SessionStart', 'SessionEnd', 'UserPromptSubmit'])('hooks: only %s warns about all three missing events', (installed) => {
    const fixture = hookFixture([installed]);
    const before = fs.readFileSync(fixture.settingsPath);
    const result = checkHooks(fixture);
    expect(result.status).toBe('warn');
    for (const event of HOOK_EVENTS.filter((event) => event !== installed)) {
      expect(result.message).toContain(`${event} is not installed`);
      expect(result.detail).toContain(`${event}: not installed`);
    }
    expect(result.message).not.toContain(`${installed} is not installed`);
    expect(fs.readFileSync(fixture.settingsPath)).toEqual(before);
  });

  it.each([false, true])('hooks: missing Stop and a broken path remain diagnosed without repair (fix=%s)', async (fix) => {
    const fixture = hookFixture(['SessionStart'], { missingScript: true });
    const before = fs.readFileSync(fixture.settingsPath);
    const report = await runDoctor({ ...fixture, rootDir: tmpdir(), fix });
    const result = byId(report, 'hooks');
    expect(result.status).toBe('warn');
    for (const event of ['Stop', 'SessionEnd', 'UserPromptSubmit']) {
      expect(result.message).toContain(`${event} is not installed`);
    }
    expect(result.message).toContain(`SessionStart points at a missing script file (${fixture.script})`);
    expect(result.message).toContain('kaprek hooks install');
    expect(fs.readFileSync(fixture.settingsPath)).toEqual(before);
    expect(fs.existsSync(fixture.script)).toBe(false);
  });

  it.each([
    { events: [], managed: true },
    { events: HOOK_EVENTS, managed: false },
  ])('hooks: no managed entries is ok ($managed, $events)', ({ events, managed }) => {
    const fixture = hookFixture(events, { managed });
    const before = fs.readFileSync(fixture.settingsPath);
    const result = checkHooks(fixture);
    expect(result.status).toBe('ok');
    expect(result.message).toContain('No kaprek hooks installed');
    expect(fs.readFileSync(fixture.settingsPath)).toEqual(before);
  });

  it('hooks: a missing script file at the recorded path warns', () => {
    const dataDir = tmpdir();
    const settingsPath = path.join(tmpdir(), 'settings.json');
    const missing = path.join(tmpdir(), 'gone', 'hook-stop.mjs');
    const command = `node "${missing}" --managed-by=${getPackageName()}`;
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }), 'utf8');
    const result = checkHooks({ dataDir, settingsPath });
    expect(result.status).toBe('warn');
    expect(result.message).toMatch(/missing script file/);
  });

  it('hooks: not installed is ok, and a malformed command warns', () => {
    const dataDir = tmpdir();
    const settingsPath = path.join(tmpdir(), 'no-settings.json');
    const absent = checkHooks({ dataDir, settingsPath });
    expect(absent.status).toBe('ok');
    expect(absent.message).toContain('No kaprek hooks installed');
    expect(fs.existsSync(settingsPath)).toBe(false);

    const malformedPath = path.join(tmpdir(), 'settings-malformed.json');
    fs.writeFileSync(malformedPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `garbled --managed-by=${getPackageName()}` }] }] } }), 'utf8');
    const malformed = checkHooks({ dataDir, settingsPath: malformedPath });
    expect(malformed.status).toBe('warn');
    expect(malformed.message).toMatch(/not well-formed/);
  });

  it.each([false, true])('hooks: synthetic invalid settings JSON warns that hooks cannot be verified, without repair (fix=%s)', async (fix) => {
    const dir = tmpdir();
    const settingsPath = path.join(dir, 'synthetic-settings.json');
    fs.writeFileSync(settingsPath, '{ "hooks": { "Stop": [ synthetic-broken', 'utf8');
    const before = fs.readFileSync(settingsPath);
    const direct = checkHooks({ dataDir: dir, settingsPath });
    expect(direct.id).toBe('hooks');
    expect(direct.status).toBe('warn');
    expect(direct.message).toMatch(/cannot be verified/);
    expect(direct.message).not.toContain('synthetic-broken');
    expect(direct.message).not.toContain('No kaprek hooks installed');
    const report = await runDoctor({ dataDir: dir, rootDir: tmpdir(), settingsPath, fix });
    const result = byId(report, 'hooks');
    expect(result).toEqual(direct);
    expect(Object.keys(result).every((k) => ['id', 'status', 'message', 'detail'].includes(k))).toBe(true);
    expect(fs.readFileSync(settingsPath)).toEqual(before);
    expect(fs.readdirSync(dir)).toEqual(['synthetic-settings.json']);
  });

  it('hooks: a synthetic EACCES on the settings file warns without claiming a JSON syntax error', () => {
    const dir = tmpdir();
    const settingsPath = path.join(dir, 'synthetic-settings.json');
    fs.writeFileSync(settingsPath, '{}', 'utf8');
    const original = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (p === settingsPath) throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
      return original.call(fs, p, ...rest);
    });
    try {
      const result = checkHooks({ dataDir: dir, settingsPath });
      expect(result.id).toBe('hooks');
      expect(result.status).toBe('warn');
      expect(result.message).toMatch(/cannot be verified/);
      expect(result.message).not.toMatch(/not valid JSON|invalid JSON|syntax/i);
      expect(result.message).not.toContain('synthetic EACCES');
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['empty', ''],
    ['empty object', '{}'],
  ])('hooks: an %s settings file stays ok with no hooks', (_label, content) => {
    const dir = tmpdir();
    const settingsPath = path.join(dir, 'synthetic-settings.json');
    fs.writeFileSync(settingsPath, content, 'utf8');
    const before = fs.readFileSync(settingsPath);
    const result = checkHooks({ dataDir: dir, settingsPath });
    expect(result.status).toBe('ok');
    expect(result.message).toContain('No kaprek hooks installed');
    expect(fs.readFileSync(settingsPath)).toEqual(before);
  });

  it('hooks: invalid settings JSON keeps the doctor --json envelope and exit code 0', async () => {
    const home = tmpdir();
    const claudeDir = path.join(home, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{ synthetic-broken', 'utf8');
    const before = fs.readFileSync(settingsPath);
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
    const printed = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line) => { printed.push(String(line)); });
    try {
      const dataDir = tmpdir();
      const code = await runDoctorCommand(['--json', '--data-dir', dataDir, '--dir', tmpdir()], { dataDir });
      expect(code).toBe(0);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
      homeSpy.mockRestore();
    }
    const json = JSON.parse(printed.find((line) => line.trimStart().startsWith('{')));
    expect(Object.keys(json).sort()).toEqual(['checks', 'fix', 'summary']);
    const hooks = json.checks.find((c) => c.id === 'hooks');
    expect(hooks.status).toBe('warn');
    expect(Object.keys(hooks).every((k) => ['id', 'status', 'message', 'detail'].includes(k))).toBe(true);
    expect(JSON.stringify(json)).not.toContain('synthetic-broken');
    expect(fs.readFileSync(settingsPath)).toEqual(before);
  });

  it('search-index: missing index, current schema and older schema are ok; a newer schema warns', async () => {
    const probe = await openSearchDb({ dataDir: tmpdir() });
    if (probe.unavailable) return; // node:sqlite/FTS5 missing in this runtime — nothing to assert
    probe.db.close();

    expect((await checkSearchIndex({ dataDir: tmpdir() })).status).toBe('ok'); // no index yet

    const current = tmpdir();
    const opened = await openSearchDb({ dataDir: current });
    opened.db.close();
    const currentCheck = await checkSearchIndex({ dataDir: current });
    expect(currentCheck.status).toBe('ok');

    const older = tmpdir();
    const openedOlder = await openSearchDb({ dataDir: older });
    openedOlder.db.exec('PRAGMA user_version = 1');
    openedOlder.db.close();
    // openSearchDb dropped it back to current on open — rebuild the old version directly:
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(older, 'search.db'));
    db.exec('PRAGMA user_version = 1');
    db.close();
    const olderCheck = await checkSearchIndex({ dataDir: older });
    expect(olderCheck.status).toBe('ok');
    expect(olderCheck.message).toMatch(/older schema/);

    const newer = tmpdir();
    const dbNew = new DatabaseSync(path.join(newer, 'search.db'));
    dbNew.exec('PRAGMA user_version = 99');
    dbNew.close();
    const newerCheck = await checkSearchIndex({ dataDir: newer });
    expect(newerCheck.status).toBe('warn');
    expect(newerCheck.message).toMatch(/newer kaprek/);
    expect(SCHEMA_VERSION).toBe(2);
  });

  it('policy: default is ok; fail-closed fallback warns with the reason; the ask ceiling is said out loud; invalid JSON warns as fallback', () => {
    expect(checkPolicy({ dataDir: tmpdir() }).status).toBe('ok');

    const failClosed = tmpdir();
    fs.writeFileSync(path.join(failClosed, 'policy.json'), JSON.stringify({ mode: 'observe', brandNewField: true }), 'utf8');
    const failClosedCheck = checkPolicy({ dataDir: failClosed });
    expect(failClosedCheck.status).toBe('warn');
    expect(failClosedCheck.message).toMatch(/FAIL-CLOSED/);
    expect(failClosedCheck.message).toMatch(/brandNewField/);

    const ask = tmpdir();
    fs.writeFileSync(path.join(ask, 'policy.json'), JSON.stringify({ posture: 'ask' }), 'utf8');
    const askCheck = checkPolicy({ dataDir: ask });
    expect(askCheck.status).toBe('ok');
    expect(askCheck.message).toMatch(/'ask'/);

    const invalid = tmpdir();
    fs.writeFileSync(path.join(invalid, 'policy.json'), '{nope', 'utf8');
    const invalidCheck = checkPolicy({ dataDir: invalid });
    expect(invalidCheck.status).toBe('warn');
    expect(invalidCheck.message).toMatch(/fell back/);
  });

  it('presets: valid files count as ok, a broken one is named', () => {
    // The fixture copy carries presets/broken.json and presets/nightly-refactor.json.
    const withBroken = copyFixture();
    const brokenCheck = checkPresets({ dataDir: withBroken });
    expect(brokenCheck.status).toBe('warn');
    expect(brokenCheck.message).toContain('broken.json');

    const okDir = tmpdir();
    fs.mkdirSync(path.join(okDir, 'presets'), { recursive: true });
    fs.writeFileSync(path.join(okDir, 'presets', 'good.json'), JSON.stringify({ id: 'good', title: 'Good' }), 'utf8');
    const okCheck = checkPresets({ dataDir: okDir });
    expect(okCheck.status).toBe('ok');
  });

  it('ledger: consistent entries are ok; an orphaned end and a circular (double) end warn', () => {
    const okDir = tmpdir();
    appendSessionEvent(okDir, { type: 'start', sessionId: 's1' });
    appendSessionEvent(okDir, { type: 'stop', sessionId: 's1' });
    expect(checkLedger({ dataDir: okDir }).status).toBe('ok');

    const orphan = tmpdir();
    appendSessionEvent(orphan, { type: 'end', sessionId: 'ghost' });
    const orphanCheck = checkLedger({ dataDir: orphan });
    expect(orphanCheck.status).toBe('warn');
    expect(orphanCheck.message).toMatch(/inconsistent/);

    const circular = tmpdir();
    appendSessionEvent(circular, { type: 'start', sessionId: 's2' });
    appendSessionEvent(circular, { type: 'end', sessionId: 's2' });
    appendSessionEvent(circular, { type: 'end', sessionId: 's2' });
    const circularCheck = checkLedger({ dataDir: circular });
    expect(circularCheck.status).toBe('warn');
    expect(circularCheck.detail.join('\n')).toMatch(/2 end events/);
  });

  it('context-state: fresh files are ok; stale (past the 7-day sweep age) and malformed files warn', () => {
    const okDir = tmpdir();
    writeContextState(okDir, 'live-session', 'C:\\tmp');
    expect(checkContextState({ dataDir: okDir }).status).toBe('ok');

    const staleDir = tmpdir();
    writeContextState(staleDir, 'stale-session', 'C:\\tmp');
    fs.mkdirSync(path.join(staleDir, 'context'), { recursive: true });
    const staleFile = path.join(staleDir, 'context', 'old-session.json');
    fs.writeFileSync(staleFile, JSON.stringify({ cwd: 'C:\\old' }), 'utf8');
    const old = Date.now() - STATE_MAX_AGE_MS - 60_000;
    fs.utimesSync(staleFile, new Date(old), new Date(old));
    fs.writeFileSync(path.join(staleDir, 'context', 'garbled.json'), '{nope', 'utf8');
    const staleCheck = checkContextState({ dataDir: staleDir });
    expect(staleCheck.status).toBe('warn');
    expect(staleCheck.message).toMatch(/7 days/);
    expect(staleCheck.message).toMatch(/malformed/);
  });

  it('grants: no grants is ok; a grant idle for 30+ days warns as a cleanup candidate WITHOUT expiry', () => {
    const none = checkGrants({ dataDir: tmpdir() });
    expect(none.status).toBe('ok');

    const dir = tmpdir();
    const hash = 'a'.repeat(64);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    const line = (id, ts, lastUsed) => `${JSON.stringify({ schemaVersion: 1, id, ts, type: 'grant.minted', data: { id, scope: 'mission:m1', toolName: 'Bash', inputHash: hash, postureAtGrant: 'auto', hardDenialsHash: 'h', createdAt: ts } })}\n${lastUsed ? JSON.stringify({ schemaVersion: 1, id: `${id}-use`, ts: lastUsed, type: 'grant.used', data: { id } }) : ''}\n`;
    fs.writeFileSync(path.join(dir, 'grants.jsonl'), `${line('grant-old', old, null)}${line('grant-fresh', fresh, fresh)}`, 'utf8');
    const result = checkGrants({ dataDir: dir });
    expect(result.status).toBe('warn');
    expect(result.message).toMatch(/2 active grant/);
    expect(result.message).toMatch(/never expire/);
    expect(result.detail.join('\n')).toMatch(/grant-old/);
    expect(result.detail.join('\n')).not.toMatch(/grant-fresh/);
  });

  it('triggers-degraded: no triggers is ok; condition-error streaks are listed; a streak past the threshold warns degraded', async () => {
    const empty = await checkTriggersDegraded({ dataDir: tmpdir() });
    expect(empty.status).toBe('ok');

    const dir = tmpdir();
    openTriggers(dir, { log: () => {} }).upsert({
      id: 'hb-deg',
      type: 'heartbeat',
      config: { intervalMinutes: 5 },
      promptTemplate: 'check',
      appScope: [],
      enabled: true,
      condition: { kind: 'file-exists', path: path.join(dir, 'checklist.md') },
    });
    const noStreak = await checkTriggersDegraded({ dataDir: dir });
    expect(noStreak.status).toBe('ok');

    for (let i = 0; i < 5; i += 1) appendRun(dir, { triggerId: 'hb-deg', skipped: 'condition-error', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    const degraded = await checkTriggersDegraded({ dataDir: dir });
    expect(degraded.status).toBe('warn');
    expect(degraded.message).toMatch(/DEGRADED/);
    expect(degraded.detail.join('\n')).toMatch(/hb-deg/);
  });
});

describe('proxy-route', () => {
  // Only temp dirs and a test settings file — never the real ~/.claude, never a real proxy.
  const installed = () => ({ supported: true, installed: true });
  const notInstalled = () => ({ supported: true, installed: false });
  function routedSettings(url) {
    const settingsPath = path.join(tmpdir(), 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: url, OTHER_SETTING: 'never-printed' } }), 'utf8');
    return settingsPath;
  }

  it('no ANTHROPIC_BASE_URL in settings or env: ok, nothing to check', () => {
    const result = checkProxyRoute({ dataDir: tmpdir(), settingsPath: path.join(tmpdir(), 'settings.json'), env: {}, autostartStatus: installed });
    expect(result.status).toBe('ok');
    expect(result.message).toMatch(/nothing to check/);
  });

  it('routed to 127.0.0.1:4911 in the settings, no pid file: fail, names kaprek proxy and ANTHROPIC_BASE_URL', () => {
    const settingsPath = routedSettings('http://127.0.0.1:4911');
    const result = checkProxyRoute({ dataDir: tmpdir(), settingsPath, env: {}, autostartStatus: installed });
    expect(result.status).toBe('fail');
    expect(result.message).toMatch(/kaprek proxy/);
    expect(result.message).toMatch(/ANTHROPIC_BASE_URL/);
    expect(result.detail.join('\n')).toContain(settingsPath);
    expect(result.detail.join('\n')).toContain('http://127.0.0.1:4911');
    expect(JSON.stringify(result)).not.toMatch(/OTHER_SETTING|never-printed/);
  });

  it('routed, proxy alive on the same port, autostart installed: ok', () => {
    const settingsPath = routedSettings('http://127.0.0.1:4911');
    const dataDir = tmpdir();
    writePid(dataDir, { pid: process.pid, port: 4911 });
    const result = checkProxyRoute({ dataDir, settingsPath, env: {}, autostartStatus: installed });
    expect(result.status).toBe('ok');
    expect(result.message).toMatch(/port 4911, and it is running/);
  });

  it('routed in the settings, proxy alive, autostart missing: warn with the install command', () => {
    const settingsPath = routedSettings('http://127.0.0.1:4911');
    const dataDir = tmpdir();
    writePid(dataDir, { pid: process.pid, port: 4911 });
    const result = checkProxyRoute({ dataDir, settingsPath, env: {}, autostartStatus: notInstalled });
    expect(result.status).toBe('warn');
    expect(result.message).toMatch(/kaprek proxy autostart install/);
  });

  it('proxy alive on 4912, route points at 4911: fail naming both ports', () => {
    const settingsPath = routedSettings('http://127.0.0.1:4911');
    const dataDir = tmpdir();
    writePid(dataDir, { pid: process.pid, port: 4912 });
    const result = checkProxyRoute({ dataDir, settingsPath, env: {}, autostartStatus: installed });
    expect(result.status).toBe('fail');
    expect(result.message).toMatch(/4911/);
    expect(result.message).toMatch(/4912/);
  });

  it('a non-local gateway is none of its business: ok, nothing to check', () => {
    const settingsPath = routedSettings('https://gateway.example.com');
    const result = checkProxyRoute({ dataDir: tmpdir(), settingsPath, env: {}, autostartStatus: installed });
    expect(result.status).toBe('ok');
    expect(result.message).toMatch(/nothing to check/);
  });

  it('settings file is broken JSON and env has no variable: ok, never throws', () => {
    const settingsPath = path.join(tmpdir(), 'settings.json');
    fs.writeFileSync(settingsPath, '{ not json', 'utf8');
    const result = checkProxyRoute({ dataDir: tmpdir(), settingsPath, env: {}, autostartStatus: installed });
    expect(result.status).toBe('ok');
    expect(result.message).toMatch(/nothing to check/);
  });

  it('falls back to the process environment when the settings have no route', () => {
    const result = checkProxyRoute({ dataDir: tmpdir(), settingsPath: path.join(tmpdir(), 'settings.json'), env: { ANTHROPIC_BASE_URL: 'http://localhost:4911' }, autostartStatus: notInstalled });
    expect(result.status).toBe('fail');
    expect(result.detail.join('\n')).toMatch(/process environment/);
  });

  it('routed over https: fail, and the address it gives is the one the proxy listens on', () => {
    const at = (url, dataDir) => checkProxyRoute({ dataDir, settingsPath: routedSettings(url), env: {}, autostartStatus: installed });
    const running = tmpdir();
    writePid(running, { pid: process.pid, port: 4911 });
    for (const url of ['https://127.0.0.1:9443', 'https://127.0.0.1']) {
      const result = at(url, running);
      expect(result.status).toBe('fail');
      expect(result.message).toMatch(/Use http:\/\/127\.0\.0\.1:4911\./);
    }
    const stopped = at('https://127.0.0.1:9443', tmpdir());
    expect(stopped.status).toBe('fail');
    expect(stopped.message).toMatch(/not running/);
    expect(stopped.message).not.toMatch(/Use http:/);
  });

  it('runDoctor includes proxy-route and counts it in summary.total', async () => {
    const report = await runDoctor({ dataDir: tmpdir(), rootDir: tmpdir(), settingsPath: path.join(tmpdir(), 'settings.json'), env: {}, autostartStatus: installed });
    const proxy = report.checks.find((c) => c.id === 'proxy-route');
    expect(proxy).toMatchObject({ id: 'proxy-route', status: 'ok' });
    expect(report.summary.total).toBe(ALL_CHECK_IDS.length);
    expect(ALL_CHECK_IDS.length).toBe(10);
  });
});

describe('doctor report, fix surface and json', () => {
  it('without --fix the doctor runs all checks and mutates NOTHING — the fixture copy stays byte-identical', async () => {
    const dataDir = copyFixture();
    const before = changedFiles(dataDir, ['search.db']); // baseline sanity: copy is identical
    expect(before).toEqual([]);
    const report = await runDoctor({ dataDir, rootDir: tmpdir(), settingsPath: path.join(tmpdir(), 'settings.json') });
    expect(report.checks.map((c) => c.id).sort()).toEqual([...ALL_CHECK_IDS].sort());
    expect(report.checks.every((c) => ['ok', 'warn', 'fail'].includes(c.status))).toBe(true);
    expect(report.summary.total).toBe(ALL_CHECK_IDS.length);
    expect(report.fix.applied).toEqual([]);
    expect(report.fix.skipped).toEqual([]);
    expect(changedFiles(dataDir)).toEqual([]);
  });

  it('--fix does exactly two things: sweeps stale context state and triggers the index rebuild — presets, grants, ledger, policy untouched', async () => {
    const dataDir = copyFixture();
    // Make the fixture's context state file a real --fix target (mtime set on the copy, never in the repo).
    const stale = path.join(dataDir, 'context', 'stale-session.json');
    const old = Date.now() - STATE_MAX_AGE_MS - 60_000;
    fs.utimesSync(stale, new Date(old), new Date(old));

    const rootDir = tmpdir();
    const report = await runDoctor({ dataDir, rootDir, settingsPath: path.join(tmpdir(), 'settings.json'), fix: true });
    expect(fs.existsSync(stale)).toBe(false);
    const joined = report.fix.applied.join('\n');
    expect(joined).toMatch(/context state file/);
    expect(joined).toMatch(/index rebuild/);
    // Only at an equal or lower schema version — the fixture index is older, so the rebuild ran.
    expect(report.fix.skipped).toEqual([]);
    // Nothing else changed: presets, ledger, policy.json, grants, memory, approvals stay byte-identical,
    // and no extra files appeared — only the two fix surfaces (context/, search.db*) may differ.
    expect(changedFiles(dataDir, ['context', 'search.db'])).toEqual([]);
  });

  it('--fix never rebuilds a NEWER search index, and without a fix target it changes nothing', async () => {
    const probe = await openSearchDb({ dataDir: tmpdir() });
    if (probe.unavailable) return;
    probe.db.close(); // an open handle keeps Windows from deleting the tmpdir (EPERM in afterAll)
    const dataDir = tmpdir();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'search.db'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    const before = fs.readFileSync(path.join(dataDir, 'search.db'));
    const report = await runDoctor({ dataDir, rootDir: tmpdir(), settingsPath: path.join(tmpdir(), 'settings.json'), fix: true });
    expect(report.fix.skipped.join('\n')).toMatch(/NEWER/);
    expect(report.fix.applied.join('\n')).toMatch(/context state file/); // sweep ran (no targets: a no-op line)
    expect(fs.readFileSync(path.join(dataDir, 'search.db'))).toEqual(before);
  });

  it('--json: the report is one parseable document with checks + fix + summary', async () => {
    const dataDir = copyFixture();
    const report = await runDoctor({ dataDir, rootDir: tmpdir(), settingsPath: path.join(tmpdir(), 'settings.json') });
    const json = JSON.parse(JSON.stringify(report));
    expect(json.checks).toHaveLength(ALL_CHECK_IDS.length);
    for (const c of json.checks) {
      expect(typeof c.id).toBe('string');
      expect(['ok', 'warn', 'fail']).toContain(c.status);
      expect(typeof c.message).toBe('string');
    }
    expect(json.summary).toEqual({ total: 10, ok: json.summary.ok, warn: json.summary.warn, fail: json.summary.fail });
    expect(printDoctorReport(report, { json: true })).toBe(0);
  });

  it('CLI arg parsing: --fix/--json/--dir/--data-dir parse; unknown flags throw; the command always exits 0', async () => {
    const opts = parseDoctorArgs(['--fix', '--json', '--dir', 'X:\\scan', '--data-dir', 'X:\\data']);
    expect(opts).toMatchObject({ fix: true, json: true, dir: 'X:\\scan', dataDir: 'X:\\data' });
    expect(() => parseDoctorArgs(['--lan'])).toThrow(/Unknown argument/);

    // The CLI has no settings-path flag: isolate its default lookup too.
    const home = vi.spyOn(os, 'homedir').mockReturnValue(tmpdir());
    try {
      const dataDir = copyFixture();
      const code = await runDoctorCommand(['--json', '--data-dir', dataDir, '--dir', tmpdir()], { dataDir });
      expect(code).toBe(0);
      const codeFix = await runDoctorCommand(['--data-dir', dataDir, '--dir', tmpdir()], { dataDir });
      expect(codeFix).toBe(0);
    } finally {
      home.mockRestore();
    }
  });
});
