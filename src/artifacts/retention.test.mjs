// Tests for the Transkript-Archiv Paket A: preserveTranscript() and the
// search integration (criteria 1-8). Each test uses synthetic data in a temp
// directory. Test secrets are assembled from string concatenation so they
// never appear as a literal in the repo (GitHub push protection).
// Run: npx vitest run src/artifacts
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { preserveTranscript, preserveTranscriptBestEffort, readRetentionEnabled } from './preserve.mjs';
import { buildSearchIndex, searchSessions } from '../search/index.mjs';
import { registerSecret, clearRegisteredSecrets } from '../parser/parse.mjs';

// Assembled so the literal token is not a single token in this file.
const FAKE = 'fake';
const SECRET_PART_A = 'A' + FAKE + 'k3y';
const SECRET_PART_B = 'ZZ' + FAKE + '9z';
const TOKEN = SECRET_PART_A + '-' + SECRET_PART_B; // >16 chars, registered

function writeJsonl(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

function writeProject(rootDir, projectSlug, sessionId, lines) {
  const file = path.join(rootDir, projectSlug, `${sessionId}.jsonl`);
  writeJsonl(file, lines);
  return file;
}

function envelope({ sessionId, cwd = 'C:/Users/testuser/projects/demo-app', timestamp = '2026-12-20T10:00:00.000Z', content, toolUseId }) {
  return {
    parentUuid: toolUseId ? `u-${toolUseId}` : undefined,
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content },
    uuid: `${sessionId}-uuid`,
    timestamp,
    cwd,
    sessionId,
    version: '2.1.212',
    gitBranch: 'main',
  };
}

const SEED_LINE = envelope({ sessionId: 'sess-a', content: 'the original project folder is about to be deleted' });

let rootDir;
let dataDir;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kap211-root-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kap211-data-'));
  clearRegisteredSecrets();
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  clearRegisteredSecrets();
});

function enableRetention() {
  fs.writeFileSync(path.join(dataDir, 'retention.json'), '{"enabled": true}', 'utf8');
}

function preservedPath(projectSlug, sessionId) {
  return path.join(dataDir, 'preserved', projectSlug, `${sessionId}.jsonl`);
}

// --- criterion 6: switch off -------------------------------------------------------

test('criterion 6: switch off — no preserved/ directory is written and reindex behaves as before', async () => {
  writeProject(rootDir, 'proj-a', 'sess-off', [SEED_LINE]);

  // No retention.json → switch off.
  const result = await buildSearchIndex({ rootDir, dataDir });
  expect(fs.existsSync(path.join(dataDir, 'preserved'))).toBe(false);
  expect(result.indexed).toBe(1);

  // Reindex finds and indexes the original normally.
  const hits = await searchSessions({ dataDir, query: 'deleted' });
  expect(hits).toHaveLength(1);
});

test('criterion 6b: unreadable retention.json keeps the feature off', () => {
  fs.writeFileSync(path.join(dataDir, 'retention.json'), '{ not json', 'utf8');
  expect(readRetentionEnabled(dataDir)).toBe(false);
});

test('criterion 6c: missing retention.json keeps the feature off', () => {
  expect(readRetentionEnabled(dataDir)).toBe(false);
});

test('criterion 6d: only "enabled": true switches it on, {"enabled": false} does not', () => {
  for (const content of ['{"enabled": false}', '{"enabled": "true"}', '{"enabled": 1}', '{}', 'null', 'true']) {
    fs.writeFileSync(path.join(dataDir, 'retention.json'), content, 'utf8');
    expect(readRetentionEnabled(dataDir), content).toBe(false);
  }
});

// --- criteria 1-2: searching ------------------------------------------------------

test('criterion 1: original deleted → reindexed search finds the preserved copy, exactly one hit', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-1', [SEED_LINE]);

  await buildSearchIndex({ rootDir, dataDir });
  expect(await searchSessions({ dataDir, query: 'deleted' })).toHaveLength(1);

  // Copy it (as the reindex does), then remove the original and the index.
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(path.join(dataDir, 'search.db'), { force: true });

  // Reindex: only the copy remains.
  const result = await buildSearchIndex({ rootDir, dataDir });
  expect(result.indexed).toBe(1);
  expect(result.skipped).toBe(0);

  const hits = await searchSessions({ dataDir, query: 'deleted' });
  expect(hits).toHaveLength(1);
  expect(hits[0].sessionId).toBe('sess-1');
});

test.each([
  ['the file is gone', (file) => fs.rmSync(file)],
  ['the file says {"enabled": false}', (file) => fs.writeFileSync(file, '{"enabled": false}', 'utf8')],
])('switched off again, %s: a copy left from before stays on disk and is no longer searched', async (_name, switchOff) => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-off-again', [SEED_LINE]);
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  fs.rmSync(sessionFile);
  await buildSearchIndex({ rootDir, dataDir });
  expect(await searchSessions({ dataDir, query: 'deleted' })).toHaveLength(1);

  switchOff(path.join(dataDir, 'retention.json'));
  await buildSearchIndex({ rootDir, dataDir });
  expect(await searchSessions({ dataDir, query: 'deleted' })).toHaveLength(0);
  expect(fs.existsSync(preservedPath('proj-a', 'sess-off-again'))).toBe(true);
});

test('criterion 2: original and copy present → exactly one hit (original wins)', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-2', [SEED_LINE]);

  await buildSearchIndex({ rootDir, dataDir });
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });

  const result = await buildSearchIndex({ rootDir, dataDir });
  // Original unchanged since first build => skipped. Preserved copy is
  // excluded (original wins per sessionId), so no duplicate indexing.
  expect(result.indexed).toBe(0);
  expect(result.skipped).toBe(1);

  const hits = await searchSessions({ dataDir, query: 'deleted' });
  expect(hits).toHaveLength(1);
  expect(hits[0].sessionId).toBe('sess-2');
});

// --- criterion 3: redaction, line stays valid JSON, other field kept -------------

test('criterion 3: NAME_TOKEN=… before another JSON field — line stays valid JSON, field kept, secret missing', async () => {
  enableRetention();
  registerSecret(TOKEN);

  const line1 = envelope({
    sessionId: 'sess-3',
    content: `prefix MYTOKEN=${TOKEN} suffix {"keep":"this value"}`,
  });
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-3', [line1]);

  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });

  const copy = fs.readFileSync(preservedPath('proj-a', 'sess-3'), 'utf8');
  const lines = copy.split('\n').filter((l) => l.trim());
  expect(lines).toHaveLength(1);

  // Line must be valid JSON with the other field intact and the secret gone.
  const parsed = JSON.parse(lines[0]);
  expect(parsed.message.content).toContain('{"keep":"this value"}');
  expect(parsed.message.content).not.toContain(TOKEN);
  expect(parsed.message.content).toContain('MYTOKEN=[REDACTED]');
});

// --- criterion 4: subagents + metadata preserved and redacted --------------------

test('criterion 4: subagent transcripts and agent-*.meta.json are preserved and redacted', async () => {
  enableRetention();
  registerSecret(TOKEN);

  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-4', [SEED_LINE]);
  // A subagent transcript with a secret and a meta.json with a secret in
  // pretty-printed multi-line form (real Claude Code shape).
  const subAgentsDir = path.join(rootDir, 'proj-a', 'sess-4', 'subagents');
  fs.mkdirSync(subAgentsDir, { recursive: true });
  writeJsonl(path.join(subAgentsDir, 'agent-w1.jsonl'), [
    envelope({ sessionId: 'sess-4', content: `secret here MYTOKEN=${TOKEN} end`, toolUseId: 'toolu_sub' }),
  ]);
  fs.writeFileSync(
    path.join(subAgentsDir, 'agent-w1.meta.json'),
    JSON.stringify({ agentType: 'worker', description: `desc MYTOKEN=${TOKEN}`, name: 'w1' }, null, 2),
    'utf8',
  );

  const r = await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  expect(r.changed).toBe(true);
  expect(r.subagents).toHaveLength(2);
  expect(r.subagents.map((s) => s.file).sort()).toEqual(['agent-w1.jsonl', 'agent-w1.meta.json']);

  // The copy mirrors the original layout under <sessionId>/subagents/.
  const copySub = path.join(dataDir, 'preserved', 'proj-a', 'sess-4', 'subagents');
  expect(fs.existsSync(path.join(copySub, 'agent-w1.jsonl'))).toBe(true);
  expect(fs.existsSync(path.join(copySub, 'agent-w1.meta.json'))).toBe(true);

  // The subagent transcript copy: redacted, valid JSON.
  const subCopy = fs.readFileSync(path.join(copySub, 'agent-w1.jsonl'), 'utf8');
  expect(subCopy).not.toContain(TOKEN);
  expect(JSON.parse(subCopy.split('\n')[0]).message.content).toContain('MYTOKEN=[REDACTED]');

  // The meta.json copy: still multi-line JSON (not flattened to JSONL), redacted.
  const metaCopy = fs.readFileSync(path.join(copySub, 'agent-w1.meta.json'), 'utf8');
  expect(metaCopy).not.toContain(TOKEN);
  const meta = JSON.parse(metaCopy);
  expect(meta.description).toContain('MYTOKEN=[REDACTED]');
  expect(meta.name).toBe('w1');
});

// --- criterion 5: no regression + failure leaves old copy healthy -----------------

test('criterion 5a-i: a smaller but newer original never replaces the copy', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-5i', [SEED_LINE]);
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const firstCopy = fs.readFileSync(preservedPath('proj-a', 'sess-5i'), 'utf8');
  const firstMtime = fs.statSync(preservedPath('proj-a', 'sess-5i')).mtimeMs;

  // Write a SHORTER original with a NEWER mtime (e.g., truncated content + future time)
  const shortContent = 'short'; // clearly shorter than seed
  fs.writeFileSync(
    sessionFile,
    JSON.stringify(envelope({ sessionId: 'sess-5i', content: shortContent })) + '\n',
    'utf8',
  );
  const newer = new Date(Date.now() + 60_000);
  fs.utimesSync(sessionFile, newer, newer);

  const r = await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  expect(r.changed).toBe(false);
  expect(fs.readFileSync(preservedPath('proj-a', 'sess-5i'), 'utf8')).toBe(firstCopy);
  expect(fs.statSync(preservedPath('proj-a', 'sess-5i')).mtimeMs).toBe(firstMtime);
});

test('criterion 5a-ii: a same-size but older original never replaces the copy', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-5ii', [SEED_LINE]);
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const firstCopy = fs.readFileSync(preservedPath('proj-a', 'sess-5ii'), 'utf8');
  const firstMtime = fs.statSync(preservedPath('proj-a', 'sess-5ii')).mtimeMs;

  // Write a same-size content with OLDER mtime (identical byte count as seed)
  const seedContent = 'the original project folder is about to be deleted';
  const sameSizeContent =
    'rolled back to an older state, same bytes'.padEnd(seedContent.length, 'x').slice(0, seedContent.length);
  fs.writeFileSync(
    sessionFile,
    JSON.stringify(envelope({ sessionId: 'sess-a', content: sameSizeContent })) + '\n',
    'utf8',
  );
  const older = new Date(Date.now() - 3_600_000); // 1 hour ago
  fs.utimesSync(sessionFile, older, older);

  const r = await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  expect(r.changed).toBe(false);
  expect(fs.readFileSync(preservedPath('proj-a', 'sess-5ii'), 'utf8')).toBe(firstCopy);
  expect(fs.statSync(preservedPath('proj-a', 'sess-5ii')).mtimeMs).toBe(firstMtime);
});
test('criterion 5b: a failed copy attempt leaves the previous copy byte-identical', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-5b', [SEED_LINE]);

  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const firstCopy = fs.readFileSync(preservedPath('proj-a', 'sess-5b'), 'utf8');

  // Make the original bigger and newer so a rewrite is attempted.
  fs.writeFileSync(sessionFile, JSON.stringify(envelope({ sessionId: 'sess-5b', content: 'new longer content here now ' + 'y'.repeat(300) })) + '\n', 'utf8');
  const newMtime = new Date(Date.now() + 60_000);
  fs.utimesSync(sessionFile, newMtime, newMtime);

  const dest = preservedPath('proj-a', 'sess-5b');
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('ENOSPC'); });
  try {
    await expect(preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' })).rejects.toThrow();
  } finally {
    renameSpy.mockRestore();
  }
  expect(fs.readFileSync(preservedPath('proj-a', 'sess-5b'), 'utf8')).toBe(firstCopy);
  const dir = path.dirname(dest);
  expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
});

test('criterion 5b-enospc: an ENOSPC during the write pipeline preserves the previous copy byte-identical', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-5c', [SEED_LINE]);
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const firstCopy = fs.readFileSync(preservedPath('proj-a', 'sess-5c'), 'utf8');

  // Make the original bigger and newer so a rewrite is attempted.
  fs.writeFileSync(sessionFile, JSON.stringify(envelope({ sessionId: 'sess-5c', content: 'new longer content here now ' + 'y'.repeat(300) })) + '\n', 'utf8');
  const newMtime = new Date(Date.now() + 60_000);
  fs.utimesSync(sessionFile, newMtime, newMtime);

  // Replace the write stream in the pipeline with one that fails after the
  // first chunk with ENOSPC — simulating a full disk mid-write.
  const enospcStream = new Writable({
    write(chunk, _enc, cb) {
      cb(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    },
  });
  const originalCreateWriteStream = fs.createWriteStream;
  fs.createWriteStream = () => enospcStream;

  const best = await preserveTranscriptBestEffort(sessionFile, dataDir, { slug: 'proj-a' });
  fs.createWriteStream = originalCreateWriteStream;

  expect(best).toBeNull(); // best-effort swallows it, but the process survives
  expect(fs.readFileSync(preservedPath('proj-a', 'sess-5c'), 'utf8')).toBe(firstCopy);
  // No temp file left behind.
  const dir = path.dirname(preservedPath('proj-a', 'sess-5c'));
  expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
});

// --- criterion 7: second run without changes writes nothing ----------------------

// --- criterion 7: second run without changes writes nothing ----------------------

test('criterion 7: second run without changes writes nothing new', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-7', [SEED_LINE]);

  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const dir = path.dirname(preservedPath('proj-a', 'sess-7'));
  const snapshot = fs.readdirSync(dir).sort().map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs]);

  // Wait a tick so any stray write would show a different mtime.
  await new Promise((r) => setTimeout(r, 50));

  const r = await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  expect(r.changed).toBe(false);
  expect(fs.readdirSync(dir).sort().map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs])).toEqual(snapshot);
  // No temp files left behind.
  expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
});

// --- criterion 8: reindex indexes originals + copies, one hit ---------------------

test('criterion 8: reindex indexes originals + copies without duplicating a session', async () => {
  enableRetention();
  writeProject(rootDir, 'proj-a', 'sess-8', [SEED_LINE]);

  // Simulate the reindex path: preserve, then build the index.
  const sessionFile = path.join(rootDir, 'proj-a', 'sess-8.jsonl');
  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });

  const result = await buildSearchIndex({ rootDir, dataDir });
  expect(result.unavailable).toBeUndefined();
  // Original is indexed. Preserved copy excluded (same sessionId, original wins).
  expect(result.indexed).toBe(1);
  expect(result.skipped).toBe(0);

  const hits = await searchSessions({ dataDir, query: 'deleted' });
  expect(hits).toHaveLength(1);
});