// Tests for the Transkript-Archiv Paket A: preserveTranscript() and the
// search integration (criteria 1-8). Each test uses synthetic data in a temp
// directory. Test secrets are assembled from string concatenation so they
// never appear as a literal in the repo (GitHub push protection).
// Run: npx vitest run src/artifacts
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { preserveTranscript, readRetentionEnabled } from './preserve.mjs';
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

test('criterion 5a: a smaller or older original never replaces the copy', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-5', [SEED_LINE]);

  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const firstCopy = fs.readFileSync(preservedPath('proj-a', 'sess-5'), 'utf8');
  const firstMtime = fs.statSync(preservedPath('proj-a', 'sess-5')).mtimeMs;

  // Truncate the original AND make it older — a rolled-back transcript.
  fs.writeFileSync(sessionFile, JSON.stringify(envelope({ sessionId: 'sess-5', content: 'short' })) + '\n', 'utf8');
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(sessionFile, old, old);

  const r = await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  expect(r.changed).toBe(false);
  expect(fs.readFileSync(preservedPath('proj-a', 'sess-5'), 'utf8')).toBe(firstCopy);
  expect(fs.statSync(preservedPath('proj-a', 'sess-5')).mtimeMs).toBe(firstMtime);
});

test('criterion 5b: a failed copy attempt leaves the previous copy byte-identical', async () => {
  enableRetention();
  const sessionFile = writeProject(rootDir, 'proj-a', 'sess-5b', [SEED_LINE]);

  await preserveTranscript(sessionFile, dataDir, { slug: 'proj-a' });
  const firstCopy = fs.readFileSync(preservedPath('proj-a', 'sess-5b'), 'utf8');

  // Make the original bigger and newer so a rewrite is attempted; the
  // rename then fails because the destination path is a directory. The
  // previous copy must survive byte-identical and no temp file may be left.
  // Use genuinely longer content than the seed (49 chars) so the size comparison
  // actually triggers a rewrite attempt.
  fs.writeFileSync(sessionFile, JSON.stringify(envelope({ sessionId: 'sess-5b', content: 'longer content here now ' + 'x'.repeat(200) })) + '\n', 'utf8');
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
  expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp-'))).toEqual([]);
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