// Scratchpad artifact preservation.
//
// Claude Code writes work-product files (scripts, data, images) under
// `<os.tmpdir()>/claude/<projectSlug>/<sessionId>/scratchpad/`, alongside the
// transcript it also writes to `~/.claude/projects`. The transcript survives
// (kaprek's whole reason to exist), but the OS temp directory does not — it
// is routinely wiped by the OS or the user, and scratchpad files disappear
// with it while the transcript that references them lives on. sweepArtifacts()
// copies scratchpad contents into <dataDir>/artifacts/<projectSlug>/<sessionId>/
// so they survive temp cleanup too.
//
// Deliberately NOT redacted (see README's Privacy section): these are work
// products (code, data, images), not chat transcripts, and running secret
// redaction over arbitrary binary/script content would corrupt it. This is
// the one place kaprek preserves content verbatim.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import readline from 'node:readline';
import { redactSecrets } from '../parser/parse.mjs';

const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_SESSION_BYTES = 100 * 1024 * 1024;

// Directory names never worth preserving: dependency/build/VCS churn that
// dwarfs any actual work product and is trivially regenerable anyway.
const EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', '__pycache__']);

function artifactsRootDir(dataDir) {
  return path.join(dataDir, 'artifacts');
}

function sessionArtifactsDir(dataDir, projectSlug, sessionId) {
  return path.join(artifactsRootDir(dataDir), projectSlug, sessionId);
}

function manifestPathFor(dataDir, projectSlug, sessionId) {
  return path.join(sessionArtifactsDir(dataDir, projectSlug, sessionId), 'manifest.json');
}

/** Reads a session's manifest, defaulting to an empty one if missing or corrupt. */
function readManifest(manifestPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && Array.isArray(parsed.files)) return parsed;
    // Transcript manifests carry a flat top-level shape (original/subagents),
    // not a `files` array — treat them as having no `files` rather than
    // dropping the whole manifest.
    if (parsed && (parsed.original || parsed.subagents)) return { files: [], ...parsed };
  } catch {
    // Missing or corrupt manifest — treat as "nothing preserved yet" rather
    // than blocking the sweep; it gets rebuilt below.
  }
  return { files: [] };
}

/** Atomic write: temp file in the same directory, then rename() over the target (see hooks.mjs/receipt.mjs for the same pattern). */
function writeManifestAtomic(manifestPath, manifest) {
  const dir = path.dirname(manifestPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.manifest.json.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmpPath, manifestPath);
}

/**
 * True if `relPath` is safe to join onto an artifacts session directory:
 * relative, non-empty, and containing no '.' or '..' segment. This is
 * defense-in-depth on top of walkScratchpad() never following symlinks
 * (below) — the two together mean a relPath can never point outside the
 * scratchpad dir it was derived from, and this function catches it even if
 * that assumption is ever violated.
 */
function isSafeRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (path.isAbsolute(relPath)) return false;
  const segments = relPath.split('/');
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Recursively lists files under `dir` (a scratchpad directory), returning
 * `{ fullPath, relPath, size, mtimeMs }` for each, sorted by relPath for
 * deterministic processing order (matters for the session-byte-budget cap
 * below, and makes manifests diff-stable). Symlinks — both files and
 * directories — are never followed: this is the primary traversal guard,
 * since it is the only way a scratchpad walk could otherwise escape its own
 * directory.
 */
function walkScratchpad(dir, baseDir) {
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      results.push(...walkScratchpad(fullPath, baseDir));
    } else if (entry.isFile()) {
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue; // gone between readdir and stat — skip, don't fail the sweep
      }
      const relPath = path.relative(baseDir, fullPath).split(path.sep).join('/');
      results.push({ fullPath, relPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

function sha256File(fullPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
}

/**
 * Sweeps one session's scratchpad directory into its artifacts dir, updating
 * (and returning) its manifest. Isolated per-session so a single session's
 * unreadable scratchpad or write failure can't abort the whole sweep.
 */
function sweepSession({ scratchpadDir, dataDir, projectSlug, sessionId, maxFileBytes, maxSessionBytes, errors }) {
  const artifactsDir = sessionArtifactsDir(dataDir, projectSlug, sessionId);
  const artifactsDirResolved = path.resolve(artifactsDir);
  const manifestPath = manifestPathFor(dataDir, projectSlug, sessionId);
  const manifest = readManifest(manifestPath);
  const manifestByRelPath = new Map(manifest.files.map((f) => [f.relPath, f]));

  const files = walkScratchpad(scratchpadDir, scratchpadDir);
  const nextFiles = [];
  let copied = 0;
  let skipped = 0;
  // Running total of bytes this session actually occupies under artifactsDir
  // this run — both files copied just now and unchanged files kept from the
  // prior manifest count against it, so the budget reflects real disk usage
  // and stays consistent across repeated sweeps, not just this run's copies.
  let sessionBytesUsed = 0;

  for (const file of files) {
    if (!isSafeRelPath(file.relPath)) {
      errors.push({ projectSlug, sessionId, relPath: file.relPath, error: 'unsafe relPath, skipped' });
      continue;
    }

    const destPath = path.join(artifactsDir, file.relPath);
    const destResolved = path.resolve(destPath);
    if (destResolved !== artifactsDirResolved && !destResolved.startsWith(artifactsDirResolved + path.sep)) {
      errors.push({ projectSlug, sessionId, relPath: file.relPath, error: 'destination escapes artifacts dir, skipped' });
      continue;
    }

    const existing = manifestByRelPath.get(file.relPath);
    if (existing && !existing.skipped && existing.size === file.size && existing.mtimeMs === file.mtimeMs) {
      nextFiles.push(existing);
      sessionBytesUsed += file.size;
      continue;
    }

    if (file.size > maxFileBytes) {
      nextFiles.push({ relPath: file.relPath, size: file.size, skipped: 'too-large' });
      skipped += 1;
      continue;
    }

    if (sessionBytesUsed + file.size > maxSessionBytes) {
      nextFiles.push({ relPath: file.relPath, size: file.size, skipped: 'session-budget' });
      skipped += 1;
      continue;
    }

    try {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const sha256 = sha256File(file.fullPath);
      fs.copyFileSync(file.fullPath, destPath);
      nextFiles.push({
        relPath: file.relPath,
        size: file.size,
        mtimeMs: file.mtimeMs,
        sha256,
        preservedAt: new Date().toISOString(),
      });
      sessionBytesUsed += file.size;
      copied += 1;
    } catch (err) {
      errors.push({ projectSlug, sessionId, relPath: file.relPath, error: err.message });
    }
  }

  // Files no longer present in the scratchpad are dropped from the
  // manifest — it mirrors current scratchpad contents, not history.
  writeManifestAtomic(manifestPath, { files: nextFiles });

  return { copied, skipped };
}

/**
 * Walks every `<tmpRoot>/<projectSlug>/<sessionId>/scratchpad/` directory and
 * preserves its contents under `<dataDir>/artifacts/<projectSlug>/<sessionId>/`,
 * tracked by a per-session manifest.json for idempotent re-runs. Never
 * throws — per-file and per-session failures are collected in `errors`.
 *
 * `tmpRoot` defaults to the real OS temp dir's `claude` subfolder; tests
 * MUST override it to a scratch directory of their own.
 */
export function sweepArtifacts({
  tmpRoot = path.join(os.tmpdir(), 'claude'),
  dataDir,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxSessionBytes = DEFAULT_MAX_SESSION_BYTES,
} = {}) {
  if (!dataDir) throw new Error('sweepArtifacts requires dataDir');

  const result = { sessions: 0, copied: 0, skipped: 0, errors: [] };

  let projectDirs;
  try {
    projectDirs = fs.readdirSync(tmpRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink());
  } catch {
    return result; // no scratchpad root at all yet — nothing to sweep
  }

  for (const projectEntry of projectDirs) {
    const projectSlug = projectEntry.name;
    const projectDir = path.join(tmpRoot, projectSlug);
    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(projectDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink());
    } catch {
      continue;
    }

    for (const sessionEntry of sessionDirs) {
      const sessionId = sessionEntry.name;
      const scratchpadDir = path.join(projectDir, sessionId, 'scratchpad');
      if (!fs.existsSync(scratchpadDir)) continue;

      result.sessions += 1;
      const { copied, skipped } = sweepSession({
        scratchpadDir,
        dataDir,
        projectSlug,
        sessionId,
        maxFileBytes,
        maxSessionBytes,
        errors: result.errors,
      });
      result.copied += copied;
      result.skipped += skipped;
    }
  }

  return result;
}

/** Reads a single session's artifact manifest, defaulting to `{ files: [] }` if none exists. */
export function readArtifactManifest(dataDir, projectSlug, sessionId) {
  return readManifest(manifestPathFor(dataDir, projectSlug, sessionId));
}

/**
 * Preserves a single session's scratchpad (used by the Stop hook, which
 * knows only that one session/project pair and must stay fast/best-effort —
 * see hook-stop.mjs). Thin wrapper so the hook doesn't need its own
 * tmpRoot-walking logic.
 */
export function sweepSessionArtifacts({ tmpRoot = path.join(os.tmpdir(), 'claude'), dataDir, projectSlug, sessionId, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxSessionBytes = DEFAULT_MAX_SESSION_BYTES }) {
  const scratchpadDir = path.join(tmpRoot, projectSlug, sessionId, 'scratchpad');
  const errors = [];
  if (!fs.existsSync(scratchpadDir)) {
    return { copied: 0, skipped: 0, errors };
  }
  const { copied, skipped } = sweepSession({
    scratchpadDir,
    dataDir,
    projectSlug,
    sessionId,
    maxFileBytes,
    maxSessionBytes,
    errors,
  });
  return { copied, skipped, errors };
}

// Exported for direct unit testing of the traversal guard (see
// preserve.test.mjs), without needing to fabricate a real symlink escape on
// every platform kaprek supports.
export { isSafeRelPath };

// ---------------------------------------------------------------------------
// Transcript preservation (KAP-211 Paket A).
//
// Claude Code deletes transcripts after 30 days. When the retention switch
// (<dataDir>/retention.json, {"enabled": true}) is on, preserveTranscript()
// writes a redacted copy of each session's JSONL under
// <dataDir>/preserved/<slug>/<sessionId>.jsonl — plus its subagent
// transcripts and agent-*.meta.json under <sessionId>/subagents/, the same
// layout digestSession() expects under the original project dir — so the
// session stays searchable after the original is gone. Copies are written
// through a temp file that does NOT end in .jsonl (scanProjects() must never
// mistake a temp for a live session) and rename()d atomically.
// ---------------------------------------------------------------------------

/** Reads the retention switch: {"enabled": true} switches on; missing/unreadable file keeps the feature off. */
export function readRetentionEnabled(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'retention.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.enabled === true;
  } catch {
    return false;
  }
}

/** Recursively replaces every string value with its redactSecrets() form. Other types pass through, so the line re-serializes to valid JSON with all fields intact — only secret VALUES are replaced. */
function redactJsonStrings(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJsonStrings);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = redactJsonStrings(value[key]);
    return out;
  }
  return value;
}

/**
 * Copies one transcript file with redaction: JSONL line-by-line (a broken
 * line is dropped and counted, the rest of the file survives), or whole-file
 * JSON for .meta.json (pretty-printed multi-line — treating it as JSONL
 * would drop every line).
 *
 * Idempotence + no-regression guard, in this order:
 *  - a copy whose mtime equals the original's means "same source state" →
 *    null, nothing written (the copy carries the original's mtime, so size
 *    never matches and must not be compared — a second run must write
 *    nothing new, criterion 7);
 *  - an older original never replaces a newer copy (a truncated or
 *    rolled-back transcript must not shrink the archive, criterion 5);
 *  - the copy is written to a temp file that does not end in .jsonl and
 *    renamed over the target, so a failed attempt leaves the previous copy
 *    byte-identical (criterion 5);
 *  - mtime is set on the temp file BEFORE rename, so an interrupted run never
 *    leaves a copy that looks newer than the original (point 6);
 *  - `pipeline` with an async generator handles backpressure and propagates
 *    write errors (ENOSPC etc.) instead of dropping them, so a full disk no
 *    longer kills the process (point 1).
 */
async function preserveOneTranscript(srcPath, destPath, manifestEntry = null) {
  let stat;
  try {
    stat = fs.statSync(srcPath);
  } catch {
    return null; // source vanished between scan and preserve — nothing to copy
  }
 
  // A manifest entry describes the original's state; the copy must exist
  // too, otherwise it is (re)created even if the original is unchanged
  // (point 2: size+mtime comparison; point 3: subagent copies checked
  // independently of the main file).
  let copyExists = true;
  try { fs.statSync(destPath); } catch { copyExists = false; }
  if (manifestEntry) {
    if (copyExists && manifestEntry.size === stat.size && Math.abs(manifestEntry.mtimeMs - stat.mtimeMs) < 2) return null; // both equal: nothing
    if (manifestEntry.size > stat.size || manifestEntry.mtimeMs > stat.mtimeMs + 2) return null; // smaller/older original: keep copy
  } else if (copyExists) {
    // fallback: mtime of copy
    const delta = stat.mtimeMs - fs.statSync(destPath).mtimeMs;
    if (Math.abs(delta) < 2) return null;
    if (delta < 0) return null;
  }
 
  const wholeJson = srcPath.endsWith('.meta.json');
  const tempPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let omittedLines = 0;
    if (wholeJson) {
      const parsed = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
      fs.writeFileSync(tempPath, `${JSON.stringify(redactJsonStrings(parsed), null, 2)}\n`, 'utf8');
    } else {
      const out = fs.createWriteStream(tempPath, { encoding: 'utf8' });
      const state = { omittedLines: 0 };
      async function* lines() {
        const rl = readline.createInterface({
          input: fs.createReadStream(srcPath, { encoding: 'utf8' }),
          crlfDelay: Infinity,
        });
        for await (const line of rl) {
          if (!line.trim()) { state.omittedLines += 1; continue; }
          try {
            yield `${JSON.stringify(redactJsonStrings(JSON.parse(line)))}\n`;
          } catch {
            state.omittedLines += 1; // unparseable line: dropped from the copy, counted in the manifest
          }
        }
      }
      await pipeline(lines(), out);
      omittedLines = state.omittedLines;
    }
    fs.utimesSync(tempPath, stat.atime, stat.mtime); // point 6: mtime before rename
    fs.renameSync(tempPath, destPath);
    return { size: stat.size, mtimeMs: stat.mtimeMs, omittedLines };
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch { /* temp already gone */ }
    throw err;
  }
}

/**
 * Preserves one session's transcript and its subagents, redacted. Returns a
 * per-session result; `changed` is false when everything was already current.
 * Throws on I/O errors — callers that must not fail use
 * preserveTranscriptBestEffort() below.
 */
export async function preserveTranscript(jsonlPath, dataDir, { slug } = {}) {
  if (!slug) throw new Error('preserveTranscript requires a project slug');
  const sessionId = path.basename(jsonlPath, '.jsonl');
  const transcriptDir = path.dirname(jsonlPath);
  const preservedRoot = path.join(dataDir, 'preserved', slug);
  const mainDest = path.join(preservedRoot, `${sessionId}.jsonl`);

  const manifestPath = path.join(preservedRoot, `${sessionId}.manifest.json`);
  const old = readManifest(manifestPath);
  // Transcript manifests carry `original` for the main file; subagents live in
  // `files` as `{ relPath, size, mtimeMs, omittedLines }` (point 4).
  const mainEntry = old.original ?? null;

  const main = await preserveOneTranscript(jsonlPath, mainDest, mainEntry);

  // Subagents checked on every run (point 3), not only when main changed.
  const subagentsDir = path.join(transcriptDir, sessionId, 'subagents');
  let entries = [];
  try {
    entries = fs.readdirSync(subagentsDir);
  } catch {
    // no subagents dir — nothing to preserve
  }
  const subagentResults = [];
  const filesManifest = [];
  if (main) {
    filesManifest.push({ relPath: `${sessionId}.jsonl`, size: main.size, mtimeMs: main.mtimeMs, omittedLines: main.omittedLines });
  } else {
    const mEntry = old.files?.find((f) => f.relPath === `${sessionId}.jsonl`) ?? old.original;
    if (mEntry) filesManifest.push({ relPath: `${sessionId}.jsonl`, ...mEntry });
  }
  for (const fileName of entries) {
    const isTranscript = fileName.endsWith('.jsonl');
    const isMeta = fileName.startsWith('agent-') && fileName.endsWith('.meta.json');
    if (!isTranscript && !isMeta) continue;
    const src = path.join(subagentsDir, fileName);
    const dest = path.join(preservedRoot, sessionId, 'subagents', fileName);
    const subEntry = old.files?.find((f) => f.relPath === `subagents/${fileName}`);
    try {
      const r = await preserveOneTranscript(src, dest, subEntry ?? null);
      if (r) {
        subagentResults.push({ file: fileName });
        filesManifest.push({ relPath: `subagents/${fileName}`, size: r.size, mtimeMs: r.mtimeMs, omittedLines: r.omittedLines });
      } else {
        subagentResults.push({ file: fileName });
        if (subEntry) filesManifest.push({ ...subEntry });
      }
    } catch (err) {
      subagentResults.push({ file: fileName, error: err.message });
    }
  }

  const manifest = {
    sessionId,
    projectSlug: slug,
    original: main ? { size: main.size, mtimeMs: main.mtimeMs } : (old.original ?? null),
    omittedLines: main ? main.omittedLines : (old.omittedLines ?? 0),
    preservedAt: main ? new Date().toISOString() : (old.preservedAt ?? null),
    files: filesManifest,
  };
  if (main || entries.length) {
    fs.mkdirSync(preservedRoot, { recursive: true });
    writeManifestAtomic(manifestPath, manifest);
  }

  return {
    sessionId,
    slug,
    preservedPath: mainDest,
    changed: Boolean(main),
    omittedLines: manifest.omittedLines,
    subagents: subagentResults,
  };
}

/** preserveTranscript(), but never throws: any failure yields null. handleReindex() wraps every session in this — a preservation failure must never break the reindex. */
export async function preserveTranscriptBestEffort(jsonlPath, dataDir, options = {}) {
  try {
    return await preserveTranscript(jsonlPath, dataDir, options);
  } catch {
    return null;
  }
}
