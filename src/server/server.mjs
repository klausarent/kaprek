// Local, dependency-free HTTP API server for the kaprek transcript viewer.
//
// Binds to 127.0.0.1 only, never 0.0.0.0 — this is a single-user local tool
// and must not become reachable from the network. Access to session files is
// read-only. sessionId/projectSlug from the URL are treated as untrusted:
// they are validated against a strict allowlist and resolved ONLY through
// scanProjects() results, never by concatenating raw user input into a path.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanProjects, readSessionMeta } from '../scan/scan.mjs';
import { digestSession, registerSecret } from '../parser/parse.mjs';
import { buildSearchIndex, searchSessions, FUTURE_SCHEMA_REASON, SCHEMA_VERSION } from '../search/index.mjs';
import { getSqlite } from '../lib/sqlite.mjs';
import { getAppDir } from '../lib/appdir.mjs';
import { sweepArtifacts, readArtifactManifest, readRetentionEnabled, preserveTranscriptBestEffort } from '../artifacts/preserve.mjs';
import {
  openBoard,
  STATUSES as BOARD_STATUSES,
  TaskNotFoundError,
  InvalidTitleError,
  InvalidProjectError,
  InvalidTagsError,
  InvalidStatusError,
  UnknownDocFieldError,
  DocIncompleteError,
  missingDocFields,
} from '../board/store.mjs';
import { signReceipt, verifyReceipt, InvalidAgentNameError } from '../receipt/receipt.mjs';
import { openChats, ChatNotFoundError } from '../chats/store.mjs';
import {
  openMissions,
  MISSION_STATUSES,
  MissionNotFoundError,
  InvalidTitleError as MissionInvalidTitleError,
  InvalidStatusError as MissionInvalidStatusError,
  InvalidCwdError,
  InvalidGoalError,
  InvalidLinkError,
  InvalidPostureError,
  InvalidBudgetError as MissionInvalidBudgetError,
} from '../missions/store.mjs';
import { loadPresets } from '../missions/presets.mjs';
import { buildDigest, listDigests, localDayBounds } from '../missions/digest.mjs';
import { InvalidWorkflowError, buildWorkflow, importSummary, loadWorkflows, saveWorkflow, validateWorkflow } from '../missions/workflow.mjs';
import { HOME_MISSIONS, buildHomePrompt, homeMission } from '../missions/home.mjs';
import { getEngine, listEngines } from '../harness/registry.mjs';
import { EFFORT_LEVELS } from '../harness/claude-code.mjs';
import { findRepeats } from '../triggers/repeats.mjs';
import { openPlans, PlanNotFoundError, PlanFileMissingError, PlanOutsideRootError, PlanNotConvergedError, PLAN_STATUSES } from '../plans/store.mjs';
import { loadPolicyFailOpen, policyVersion } from '../policy/policy.mjs';
import { latestRateLimits } from '../orchestrator/usage.mjs';
import { buildQuotaReport } from '../orchestrator/quota.mjs';
import { effectivePosture, postureAllows, POSTURES, stricterPosture, hardDenialsHashOf } from '../policy/guards.mjs';
import { parseQuiz } from '../plans/quiz.mjs';
import { readCouncil, writeCouncil, InvalidCouncilError, DEFAULT_LEVEL } from '../council/config.mjs';
import { suggestAssignment, councilStatus, COUNCIL_LEVELS, COUNCIL_ROLES } from '../council/roles.mjs';
import { consultPeers } from '../council/consult.mjs';
import { snapshotFiles } from '../council/snapshot.mjs';
import { makeAskPeer, availablePeerIds } from '../council/ask.mjs';
import { openConsultations, ConsultationNotFoundError } from '../council/store.mjs';
import { createCouncilRunner, planQuestion } from '../council/auto.mjs';

/**
 * The wall clock one peer's own turn gets, kept just under the council's own
 * per-peer deadline (DEFAULT_PEER_TIMEOUT_MS) so a peer that runs long is
 * ended by its harness — with a stopReason kaprek can report — rather than
 * by the race in consultPeers, which can only say "no answer".
 */
const PEER_TURN_TIMEOUT_MS = 9 * 60 * 1000;
import { planPathFor, PLAN_MODES } from '../plans/prompt.mjs';
import { runTurn, readHarnessMeta } from '../orchestrator/run.mjs';
import { startTurn as claudeCodeStartTurn } from '../harness/claude-code.mjs';
import { openTriggers, InvalidTriggerError } from '../triggers/registry.mjs';
import { readRuns } from '../orchestrator/runs.mjs';
import { CONDITION_KINDS, evaluateCondition } from '../triggers/condition.mjs';
import { loadApps, resolveToolOwnership } from '../apps/loader.mjs';
import { createTriggerRunner } from '../triggers/runner.mjs';
import { createRelayDispatcher, RELAY_DEFAULT_ROUTE, RELAY_GATE_KIND, RELAY_ROUNDS_PER_GATE } from '../relay/dispatcher.mjs';
import { loadRecipes } from '../relay/recipes.mjs';
import { engineIdsByReadiness, nextSteps, scanEnvironment } from '../scan/environment.mjs';
import { openMemory, MemoryNotFoundError, InvalidMemoryError } from '../memory/store.mjs';
import { notify, readNotify, writeNotify, InvalidNotifyError } from './notify.mjs';
import { InvalidScopeError, visibleScopes, parseScopeId } from '../memory/scopes.mjs';
import { openPolicy, ProposalNotFoundError } from '../memory/policy.mjs';
import { getPeerDriver as getRegisteredPeerDriver } from '../harness/peers/driver.mjs';
import '../harness/peers/grok.mjs';
import '../harness/peers/glm.mjs';
import { checkLimits } from '../triggers/limits.mjs';
import { ensureInstanceToken, timingSafeTokenEqual, TOKEN_HEADER } from './token.mjs';
import { createResumeHandler } from './resume-routes.mjs';
import { scanAll as scanResumeSessions, setCacheDir as setResumeCacheDir, setStoreRoots as setResumeStoreRoots } from '../resume/scan.mjs';
import { resumeSession as launchResumeSession } from '../resume/launch.mjs';
import { createHandoverHandler } from './handover-routes.mjs';
import { overview as handoverOverview, startHandovers, confirmFromSessions } from '../handover/service.mjs';
import { loginOrgFrom } from '../accounts/config.mjs';
import {
  createApprovalStore,
  APPROVAL_DEADLINE_INTERACTIVE_MS,
  APPROVAL_INBOX_TTL_MS,
} from './approval-store.mjs';
import {
  createGrantStore,
  inputHashOf,
  derivePattern,
  describePattern,
  shapeExamples,
  shapeFingerprintVerdict,
  DERIVATION_VERSION,
} from '../policy/grants.mjs';
import { ABSOLUTE_MS } from '../harness/timeout.mjs';
import {
  BUDGET_QUESTION_KIND,
  GLOBAL_BUDGET_KEY,
  budgetStandText,
  dayKeyOf,
  effectiveDailyBudget,
  hasGrace,
  readGraces,
  recordGrace,
  spendOfRuns,
} from '../budget/budget.mjs';

// The apps/ directory shipped with kaprek, resolved the same way
// src/apps/mcp-server.mjs resolves it (this file lives in src/server/).
const DEFAULT_BUNDLED_APPS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'apps');

const DIGEST_CACHE_SIZE = 20;
const MAX_BOARD_BODY_BYTES = 256 * 1024;
const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Chat ids are crypto.randomUUID() too (see src/chats/store.mjs), same shape as task ids.
const CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Mirrors ID_RE in src/triggers/registry.mjs (not exported there) — used to
// reject a malformed ?triggerId= filter on GET /api/chat/list before it ever
// reaches the chat list.
const TRIGGER_ID_RE = /^[a-z0-9-]{1,64}$/;
const DEFAULT_HARNESS_NAME = 'claude-code';
const DEFAULT_HARNESS = { startTurn: claudeCodeStartTurn };

/**
 * The never-pausing wall clock a CHAT turn runs under. Identical to the
 * harness's own default (claude-code.mjs's DEFAULT_ABSOLUTE_TIMEOUT_MS, which
 * is timeout.mjs's ABSOLUTE_MS), and passed EXPLICITLY rather than left
 * implicit: an approval's published deadline is capped to the turn's clock
 * (see effectiveApprovalDeadline), and capping against a number this file
 * merely assumed the harness would use would be a guess dressed as a
 * guarantee. Unattended turns get their own, much larger clock from the
 * runner (see runner.mjs::unattendedAbsoluteTimeoutMs).
 */
const CHAT_ABSOLUTE_TIMEOUT_MS = ABSOLUTE_MS;

/**
 * What an unattended turn is told when it asks for something only a human can
 * grant. It is a deny, because the tool call does not happen now, but the
 * wording is doing real work and is not decoration.
 *
 * A bare "denied" reads to a capable agent as a verdict: it stops trying, or
 * it decides the whole task is impossible and abandons work it could have
 * finished. So this says three things instead. The action was FILED, not
 * refused. It may still run later, so there is no point retrying it now (a
 * retry loop would file the same question again and again). And everything
 * that does not depend on it should still be done before the turn ends.
 */
export const DEFERRAL_MESSAGE =
  'kaprek: this action needs human approval and none is available right now. ' +
  'The request has been filed to the approval inbox; if approved later, kaprek will run it in a follow-up turn ' +
  '- do NOT retry it in this turn. Continue with everything that does not need this approval and finish the turn normally.';

/** The follow-up turn's prompt. Deliberately narrow: this turn exists to run ONE approved action, not to resume the original work. */
export function followUpPrompt({ toolName, input }) {
  const rendered = (() => {
    try {
      return JSON.stringify(input ?? null, null, 2);
    } catch {
      return '(input could not be displayed)';
    }
  })();
  return [
    `Your earlier request to run ${toolName ?? 'a tool'} with the input below was just approved by the user.`,
    'Execute exactly that action now, report the result briefly, and do nothing else beyond what finishing this action requires.',
    '',
    rendered,
  ].join('\n');
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * Rejects requests whose Host header does not name this exact loopback
 * address+port. Binding to 127.0.0.1 alone is NOT sufficient: a page on a
 * remote origin can point a DNS name at 127.0.0.1 (DNS rebinding) and, once
 * the browser's same-origin check believes it is still talking to that
 * remote origin, issue requests that land on our loopback server anyway —
 * the well-known Vite/webpack-dev-server rebinding pattern. Checking the
 * Host header defeats this because an attacker-controlled page cannot make
 * the browser send a Host header naming our loopback address.
 */
function isAllowedHost(hostHeader, port, lanAddress = null, fromLoopback = true) {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return false;
  const host = hostHeader.toLowerCase();
  // A request that did not come from this machine may not claim to be
  // talking to loopback. With a wide binding it can reach the socket, and
  // "Host: 127.0.0.1" would otherwise sail through the rebinding check that
  // exists precisely to bound which names are acceptable. (Grok's review.)
  const allowed = fromLoopback
    ? new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, '127.0.0.1', 'localhost', '[::1]'])
    : new Set();
  // With --lan, this machine's own LAN address is allowed too — and ONLY
  // that one literal address. Rebinding still cannot get through: an
  // attacker's page cannot make a browser send a Host header naming an
  // address it does not control, and a hostname pointed at this IP is not
  // in the set.
  if (lanAddress) {
    allowed.add(`${lanAddress}:${port}`);
    allowed.add(lanAddress);
  }
  return allowed.has(host);
}

/**
 * This machine's first non-internal IPv4 address, or null when there is
 * none.
 *
 * IPv4 only, and only the first: the QR code has to carry ONE address a
 * phone can reach, and offering a list of six (including a Docker bridge
 * and a VPN tunnel) is how a person ends up scanning the wrong one.
 */
export function firstLanAddress(interfaces = os.networkInterfaces()) {
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

/** Rejects path-traversal-capable ids: empty, '.', '..', or containing a separator. */
function isSafeId(id) {
  if (typeof id !== 'string' || id.length === 0) return false;
  if (id === '.' || id === '..') return false;
  if (id.includes('/') || id.includes('\\')) return false;
  if (id.includes('..')) return false;
  return true;
}

/**
 * What the phone's token may reach: the inbox, and answering one question.
 *
 * A whitelist of exact routes rather than a prefix. `/api/approvals*` would
 * be the same code today and a wider permission after the next route that
 * happens to start with those letters.
 */
export function approvalTokenAllows(pathname, method) {
  if (pathname === '/api/approvals' && method === 'GET') return true;
  if (/^\/api\/approvals\/[^/]+$/.test(pathname) && method === 'POST') return true;
  return false;
}

/** Rejects task ids that aren't a well-formed UUID (board task ids are crypto.randomUUID()). */
function isValidTaskId(id) {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

/**
 * Reads and JSON-parses a request body, enforcing `application/json` and a
 * hard byte cap (checked against Content-Length up front, and again while
 * streaming in case Content-Length is absent, wrong, or the body is
 * chunked). Never throws — callers get { ok: false, status, error } instead,
 * so route handlers can turn it straight into a JSON error response.
 */
function readJsonBody(req, maxBytes = MAX_BOARD_BODY_BYTES) {
  return new Promise((resolve) => {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      req.resume();
      resolve({ ok: false, status: 400, error: 'expected Content-Type: application/json' });
      return;
    }
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      resolve({ ok: false, status: 413, error: 'request body too large' });
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        resolve({ ok: false, status: 413, error: 'request body too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim().length === 0) {
        resolve({ ok: true, data: {} });
        return;
      }
      try {
        resolve({ ok: true, data: JSON.parse(raw) });
      } catch {
        resolve({ ok: false, status: 400, error: 'invalid JSON body' });
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, error: 'error reading request body' });
    });
  });
}

/** Minimal LRU cache backed by Map insertion order (oldest = first key). */
function createLruCache(maxSize) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value); // refresh recency
      return value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      else if (map.size >= maxSize) map.delete(map.keys().next().value);
      map.set(key, value);
    },
    get size() {
      return map.size;
    },
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** Newest session mtime in a project, or '' if the project has no sessions. */
function latestSessionMtime(project) {
  let latest = '';
  for (const s of project.sessions) {
    if (s.mtime > latest) latest = s.mtime;
  }
  return latest;
}

/** GET /api/projects — lightweight project list. displayName is the cwd the
 * sessions themselves recorded (the slug encodes the same path illegibly);
 * the server's own filesystem layout stays unexposed. */
function handleProjects(res, rootDir) {
  const projects = scanProjects(rootDir)
    .slice()
    .sort((a, b) => (latestSessionMtime(b) > latestSessionMtime(a) ? 1 : latestSessionMtime(b) < latestSessionMtime(a) ? -1 : 0))
    .map((p) => ({
      projectSlug: p.projectSlug,
      sessionCount: p.sessions.length,
      displayName: p.displayName ?? null,
    }));
  sendJson(res, 200, projects);
}

/** GET /api/sessions?project=<slug> — session list merged with fast meta-scan. */
function handleSessions(res, rootDir, slug) {
  if (!isSafeId(slug)) {
    sendJson(res, 400, { error: 'invalid project' });
    return;
  }
  const project = scanProjects(rootDir).find((p) => p.projectSlug === slug);
  if (!project) {
    sendJson(res, 404, { error: 'project not found' });
    return;
  }
  const sessions = project.sessions.map((s) => {
    let meta = { title: null, startedAt: null, endedAt: null, turns: 0, machineHint: null };
    try {
      meta = readSessionMeta(s.file);
    } catch {
      // Meta scan is best-effort; a broken session file must not break the list.
    }
    return { sessionId: s.sessionId, sizeBytes: s.sizeBytes, mtime: s.mtime, ...meta };
  });
  sessions.sort((a, b) => (b.mtime > a.mtime ? 1 : b.mtime < a.mtime ? -1 : 0));
  sendJson(res, 200, sessions);
}

/** GET /api/session/<slug>/<sessionId>/digest — full digest, LRU-cached. */
async function handleDigest(res, rootDir, redact, cache, slug, sessionId) {
  if (!isSafeId(slug) || !isSafeId(sessionId)) {
    sendJson(res, 400, { error: 'invalid id' });
    return;
  }

  // Resolution goes through scanProjects()'s own file paths only — never
  // string-concatenate rootDir with the raw slug/sessionId from the URL.
  const project = scanProjects(rootDir).find((p) => p.projectSlug === slug);
  if (!project) {
    sendJson(res, 404, { error: 'project not found' });
    return;
  }
  const session = project.sessions.find((s) => s.sessionId === sessionId);
  if (!session) {
    sendJson(res, 404, { error: 'session not found' });
    return;
  }

  // mtime+size are part of the cache key (not just slug/sessionId) so an
  // actively-changing session never serves a stale cached digest — scanProjects()
  // above already stat'd the file fresh for this request, so this costs nothing extra.
  const cacheKey = `${slug}/${sessionId}/${session.mtime}/${session.sizeBytes}`;
  let digest = cache.get(cacheKey);
  if (!digest) {
    digest = await digestSession(session.file, { redact });
    cache.set(cacheKey, digest);
  }
  sendJson(res, 200, digest);
}

/** GET /api/search?q=<query> — full-text search across indexed sessions. */
async function handleSearch(res, dataDir, query, importSqlite) {
  if (!query || !query.trim()) {
    sendJson(res, 400, { error: 'missing query' });
    return;
  }
  const results = await searchSessions({ dataDir, query, importSqlite });
  if (results && results.unavailable) {
    // `future: true` marks the specific "written by a newer kaprek" case so
    // the UI can show that explanation instead of the generic fallback text.
    sendJson(res, 200, { available: false, reason: results.reason, future: results.reason === FUTURE_SCHEMA_REASON });
    return;
  }
  sendJson(res, 200, { available: true, results });
}

/**
 * POST /api/search/reindex — (re)builds the search index synchronously, and
 * (best-effort, alongside it) sweeps scratchpad artifacts into dataDir. The
 * two are unrelated features bundled onto the same button/route purely
 * because both are "catch the server up on disk state since last run" —
 * a sweep failure must never fail the reindex response itself.
 */
async function handleReindex(res, rootDir, dataDir, importSqlite, tmpRoot) {
  // Paket A: preserve transcripts before indexing (best-effort, never blocks reindex)
  let preserved = { copied: 0, skipped: 0, failed: 0 };
  try {
    if (readRetentionEnabled(dataDir)) {
      const sessions = scanProjects(rootDir).flatMap((project) =>
        project.sessions.map((session) => ({ jsonlPath: session.file, projectSlug: project.projectSlug })),
      );
      let copied = 0;
      let skipped = 0;
      let failed = 0;
      for (const session of sessions) {
        const r = await preserveTranscriptBestEffort(session.jsonlPath, dataDir, { slug: session.projectSlug });
        if (r === null) { failed += 1; continue; }
        if (r.changed) copied += 1;
        else skipped += 1;
      }
      preserved = { copied, skipped, failed };
    }
  } catch {
    // best-effort — a preservation failure must not break the reindex response
  }

  const result = await buildSearchIndex({ rootDir, dataDir, importSqlite });

  let artifacts = { copied: 0, skipped: 0 };
  try {
    const sweep = sweepArtifacts({ tmpRoot, dataDir });
    artifacts = { copied: sweep.copied, skipped: sweep.skipped };
  } catch {
    // best-effort — a sweep failure must not break the reindex response
  }

  if (result && result.unavailable) {
    // `future: true` — same explanation as the search route; the reindex
    // attempt did NOT touch search.db (no drop, no overwrite).
    sendJson(res, 200, {
      available: false,
      reason: result.reason,
      future: result.reason === FUTURE_SCHEMA_REASON,
      artifacts,
      preserved,
    });
    return;
  }
  sendJson(res, 200, {
    available: true,
    indexed: result.indexed,
    skipped: result.skipped,
    removed: result.removed,
    artifacts,
    preserved,
  });
}

/** GET /api/session/<slug>/<sessionId>/artifacts — that session's preserved-artifact manifest, or { files: [] }. */
function handleArtifactsManifest(res, dataDir, slug, sessionId) {
  if (!isSafeId(slug) || !isSafeId(sessionId)) {
    sendJson(res, 400, { error: 'invalid id' });
    return;
  }
  const manifest = readArtifactManifest(dataDir, slug, sessionId);
  sendJson(res, 200, manifest);
}

/**
 * Builds the receipt payload for a task's CURRENT state: the exact object
 * signReceipt()/verifyReceipt() hash and sign. Called both when creating a
 * receipt and when verifying one, always from a freshly re-read task — a
 * receipt seals a snapshot, so any later edit to title/project/status/doc/
 * sessions changes this payload and makes an existing receipt verify as
 * invalid. `status` is included so a task that was signed as 'done' and
 * later moved back to e.g. 'backlog' also invalidates its receipt — a
 * receipt otherwise unchanged (same doc, same sessions) must not still
 * verify as a completed-task receipt once the task itself is no longer
 * done. gitCommit/policyVersion aren't tracked yet; carried as null
 * placeholders so the payload shape is stable for future receipts that do
 * set them.
 */
function receiptPayloadFor(task, { dataDir = null, getPlans = null } = {}) {
  const converge = convergeEvidenceFor(task, { dataDir, getPlans });
  const policyFingerprint = policyFingerprintFor(dataDir);
  return {
    taskId: task.id,
    title: task.title,
    project: task.project,
    status: task.status,
    doc: task.doc,
    sessionIds: task.sessions.map((s) => s.sessionId),
    gitCommit: null,
    // The rules this was done under — only once a policy.json says
    // something of its own (a posture, a hard denial). A default policy
    // leaves this null, which is what every receipt before it carried.
    policyVersion: policyFingerprint,
    // Only present when there is something to seal: a task with no linked
    // plan keeps the payload shape every receipt before this field had, so
    // those receipts still verify.
    ...(converge === null ? {} : { converge }),
  };
}

/** The policy fingerprint for receipts, or null while the policy is the default one. */
function policyFingerprintFor(dataDir) {
  if (!dataDir) return null;
  try {
    const policy = loadPolicyFailOpen(dataDir);
    const ownsGuards = policy.posture !== 'auto' || (Array.isArray(policy.hardDenials) && policy.hardDenials.length > 0);
    return ownsGuards ? policyVersion(policy) : null;
  } catch {
    return null;
  }
}

/**
 * The convergence record of every plan whose chat is one of the task's
 * sessions — the link runs plan.chatId → that chat's CLI session id →
 * task.sessions. This is what turns "done" in a receipt from a claim into
 * a claim with a check behind it (or, on record, an override without one).
 * Rebuilt from the plan store at sign AND verify time, like the rest of the
 * payload: a check or override after signing invalidates the receipt.
 */
function convergeEvidenceFor(task, { dataDir, getPlans }) {
  if (typeof getPlans !== 'function' || !dataDir) return null;
  const sessionIds = new Set((task.sessions ?? []).map((s) => s.sessionId));
  if (sessionIds.size === 0) return null;
  let plans;
  try {
    plans = getPlans().list();
  } catch {
    return null;
  }
  const linked = plans
    .filter((plan) => plan.chatId && sessionIds.has(readHarnessMeta(dataDir, plan.chatId)?.cliSessionId))
    .map((plan) => ({ planId: plan.id, title: plan.title, path: plan.path, status: plan.status, converge: plan.converge ?? null, override: plan.override ?? null }));
  return linked.length === 0 ? null : linked;
}

/**
 * Board routes, mounted at /api/board/*. `getBoard()` opens (or returns the
 * already-open) board for the server's configured dataDir — see
 * startServer()'s lazy board getter below.
 */
async function handleBoardRoutes(req, res, getBoard, segments, url, dataDir, { getPlans = null } = {}) {
  if (segments[2] !== 'tasks') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const board = getBoard();

  // /api/board/tasks
  if (segments.length === 3) {
    if (req.method === 'GET') {
      const status = url.searchParams.get('status') ?? undefined;
      const project = url.searchParams.get('project') ?? undefined;
      if (status !== undefined && !BOARD_STATUSES.includes(status)) {
        sendJson(res, 400, { error: `invalid status: ${status}` });
        return;
      }
      sendJson(res, 200, { tasks: board.list({ status, project }) });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { error: body.error });
        return;
      }
      try {
        const task = board.create({ title: body.data.title, project: body.data.project, tags: body.data.tags });
        sendJson(res, 201, task);
      } catch (err) {
        if (err instanceof InvalidTitleError) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        throw err;
      }
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  // /api/board/tasks/<id>
  if (segments.length === 4) {
    const taskId = segments[3];
    if (!isValidTaskId(taskId)) {
      sendJson(res, 400, { error: 'invalid task id' });
      return;
    }
    if (req.method !== 'PATCH') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const op = body.data?.op;
    try {
      let task;
      if (op === 'update') {
        task = board.update(taskId, body.data.patch ?? {});
      } else if (op === 'setDoc') {
        task = board.setDoc(taskId, body.data.doc ?? {});
      } else if (op === 'linkSession') {
        task = board.linkSession(taskId, body.data.session ?? {});
      } else {
        sendJson(res, 400, { error: `unknown op: ${op}` });
        return;
      }
      sendJson(res, 200, task);
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      if (err instanceof UnknownDocFieldError) {
        sendJson(res, 400, { error: err.message, field: err.field });
        return;
      }
      if (err instanceof InvalidTitleError || err instanceof InvalidProjectError || err instanceof InvalidTagsError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      if (err instanceof DocIncompleteError) {
        sendJson(res, 409, { error: err.message, missing: err.missing });
        return;
      }
      throw err;
    }
    return;
  }

  // /api/board/tasks/<id>/status
  if (segments.length === 5 && segments[4] === 'status') {
    const taskId = segments[3];
    if (!isValidTaskId(taskId)) {
      sendJson(res, 400, { error: 'invalid task id' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    try {
      const task = board.setStatus(taskId, body.data.status);
      sendJson(res, 200, task);
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      if (err instanceof InvalidStatusError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      if (err instanceof DocIncompleteError) {
        sendJson(res, 409, { error: err.message, missing: err.missing });
        return;
      }
      throw err;
    }
    return;
  }

  // /api/board/tasks/<id>/receipt
  if (segments.length === 5 && segments[4] === 'receipt') {
    const taskId = segments[3];
    if (!isValidTaskId(taskId)) {
      sendJson(res, 400, { error: 'invalid task id' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    let task;
    try {
      task = board.get(taskId);
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      throw err;
    }
    // A receipt claims the task is actually done and fully documented, so
    // both must hold at sign time — not just "some doc exists". Reuses the
    // same completeness rule setStatus('done') enforces (missingDocFields),
    // so a task can never get a receipt in a state the board itself would
    // refuse to call 'done'.
    if (task.status !== 'done') {
      sendJson(res, 409, { error: `task is not done (status: ${task.status})` });
      return;
    }
    const missing = missingDocFields(task.doc);
    if (missing.length > 0) {
      sendJson(res, 409, { error: 'doc incomplete, cannot sign a receipt', missing });
      return;
    }
    const agentName =
      typeof body.data?.agentName === 'string' && body.data.agentName.trim().length > 0
        ? body.data.agentName.trim()
        : 'local';
    let receipt;
    try {
      receipt = signReceipt({ dataDir, agentName, payload: receiptPayloadFor(task, { dataDir, getPlans }) });
    } catch (err) {
      if (err instanceof InvalidAgentNameError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      throw err;
    }
    board.setReceipt(taskId, receipt);
    sendJson(res, 201, { receipt });
    return;
  }

  // /api/board/tasks/<id>/receipt/verify
  if (segments.length === 6 && segments[4] === 'receipt' && segments[5] === 'verify') {
    const taskId = segments[3];
    if (!isValidTaskId(taskId)) {
      sendJson(res, 400, { error: 'invalid task id' });
      return;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    let task;
    try {
      task = board.get(taskId);
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      throw err;
    }
    if (!task.receipt) {
      sendJson(res, 404, { error: 'no receipt for this task' });
      return;
    }
    // Reconstructed from the task's CURRENT state, not a stored snapshot —
    // see receiptPayloadFor()'s comment.
    const result = verifyReceipt({ payload: receiptPayloadFor(task, { dataDir, getPlans }), receipt: task.receipt });
    sendJson(res, 200, result);
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

/**
 * Writes one SSE `data:` frame, resolving once it has actually been
 * accepted by the underlying socket. `res.write()` returns `false` when the
 * socket's internal buffer is full (a slow client / small highWaterMark) —
 * writing more on top of that would just grow Node's own write buffer
 * without bound, so this waits for 'drain' before resolving instead of
 * firing writes as fast as events arrive. Silently resolves (does not
 * write) if the client is already gone.
 */
export function writeSseFrame(res, obj) {
  return new Promise((resolve) => {
    if (res.writableEnded) {
      resolve();
      return;
    }
    let ok;
    try {
      ok = res.write(`data: ${JSON.stringify(obj)}\n\n`);
    } catch {
      // client disconnected mid-write — best effort, nothing to recover
      resolve();
      return;
    }
    if (ok) {
      resolve();
    } else {
      res.once('drain', resolve);
    }
  });
}

/**
 * Creates a per-response FIFO write queue for SSE frames. Events arrive
 * synchronously (see runTurn()'s onEvent callback chain, all the way down
 * to claude-code.mjs's readline 'line' handler) and must be written to the
 * client in that exact order — chaining each writeSseFrame() call onto the
 * previous one's promise (rather than firing them all at once) is what
 * keeps both the ordering AND the backpressure-awaiting from writeSseFrame()
 * meaningful: without the chain, a later frame could win the race and reach
 * the socket before an earlier one still waiting on 'drain'.
 */
export function createSseQueue(res) {
  let chain = Promise.resolve();
  return function enqueue(obj) {
    chain = chain.then(() => writeSseFrame(res, obj));
    return chain;
  };
}

/**
 * `pendingApprovals` is server-WIDE (see startServer()), not per-chat, so it
 * needs a key that stays unique across every chat at once — the CLI's own
 * `request_id` alone is NOT guaranteed to be that (task-6a review Important
 * #4/#5): two different CLI subprocesses (two different chats) can in
 * principle hand out colliding ids. A bare `request_id` key would let one
 * chat's entry silently overwrite another's — the earlier chat's `resolve`
 * and `timer` are then gone from the map entirely (leaked promise, orphaned
 * timer that can later mis-fire and deny the WRONG chat's approval). Keying
 * by `chatId:requestId` makes a collision structurally impossible (two
 * different chats can never produce the same composite key even if their
 * raw request_ids happen to match).
 */
function approvalKey(chatId, requestId) {
  return `${chatId}:${requestId}`;
}

/**
 * When this question really lapses: the EARLIER of its own deadline and the
 * instant its turn dies regardless (`turnDeadlineAt` — the turn's absolute
 * wall clock, see timeout.mjs's ABSOLUTE_MS).
 *
 * WHY THE MINIMUM MATTERS (found independently by both external reviewers,
 * Fix-Runde 2). An unattended turn runs under a wall clock of roughly
 * deadline + 45 minutes. Its first question lapses at the deadline and is
 * auto-denied — which ends that ONE question, not the turn, so the agent may
 * immediately ask again. Question two used to be published with a fresh full
 * deadline: eight more hours, in the API, in the SSE frame and in the inbox.
 * The turn was in fact killed by its wall clock some 45 minutes later, and
 * cleanupApprovalsForChat() denied the question as 'turn ended' with more
 * than seven hours still showing on it. The inbox was promising time that did
 * not exist — the one thing this feature must never do, because a person
 * decides whether to answer now or later BASED on that number.
 *
 * Capping is honest in both directions: it never extends a question past its
 * own deadline, and never past its turn's life. `turnDeadlineAt` of null
 * means the caller has no wall clock to speak of, and nothing is capped —
 * inventing a limit would be the same lie in the other direction.
 *
 * @returns {{deadlineAt: number, cappedByTurn: boolean}} `cappedByTurn` tells
 *   the caller which limit won, so the eventual auto-deny can say what really
 *   ended the question instead of blaming the person who did not answer.
 */
export function effectiveApprovalDeadline(requestedAt, approvalTimeoutMs, turnDeadlineAt) {
  const ownDeadlineAt = requestedAt + approvalTimeoutMs;
  if (!Number.isFinite(turnDeadlineAt) || turnDeadlineAt >= ownDeadlineAt) {
    return { deadlineAt: ownDeadlineAt, cappedByTurn: false };
  }
  return { deadlineAt: turnDeadlineAt, cappedByTurn: true };
}

/**
 * Builds this turn's onApprovalRequest handler (passed to runTurn(), see
 * src/orchestrator/run.mjs), closing over the SSE `enqueue()` already open
 * for this turn's response. Per approval request:
 *   1. registers a pending entry (keyed by approvalKey(chatId, request.id) —
 *      see that function's doc comment — in `pendingApprovals`, a
 *      server-wide map like `chatAbortControllers`) carrying the promise's
 *      own `resolve`,
 *   2. streams the (already-redacted, see run.mjs's wrapping) request, WITH
 *      the chatId it belongs to, to the browser as one more SSE frame — the
 *      client needs chatId back in POST /api/approvals/<id>'s body (see
 *      handleApprovalDecision() below),
 *   3. returns the promise — resolved by POST /api/approvals/<id> below, by
 *      the timeout further down, or by handleChatTurn's cleanup on turn end/
 *      cancel/disconnect (see cleanupApprovalsForChat()).
 * Never rejects: every path resolves with an ApprovalDecision, deny being
 * the fail-closed default.
 *
 * `turnDeadlineAt` is the instant this TURN dies no matter what — its
 * never-pausing wall clock (timeout.mjs's `absolute`, which counts
 * approval-wait time in full). Every deadline this handler publishes is
 * capped to it; see effectiveApprovalDeadline() for why that is a
 * correctness issue and not a nicety.
 */
/**
 * P6a — the standing-grant check on the approval path. The order at the
 * question gate is: Hard Denial (run.mjs, answered before this handler is
 * ever called) → Posture ceiling (enforced where the turn's stance is picked;
 * a stance above the ceiling never starts a turn) → GRANT → question. A grant
 * therefore lifts exactly one thing: the question. Never a denial, never the
 * ceiling.
 *
 * The verdict for one incoming call (raw-input hash already computed in
 * run.mjs; only the hash arrives here):
 *   - {kind:'grant'}         a standing grant covers this exact form — the
 *                            caller allows without asking; the use event has
 *                            been written here
 *   - {kind:'stale'}         a grant EXISTS but may not act: the hard-denials
 *                            list changed, or the current posture ceiling is
 *                            STRICTER than the one the grant was confirmed
 *                            under — ask, and say so on the frame
 *   - {kind:'reactivation'}  the ceiling is LOOSER than at last confirmation:
 *                            the grant's first hit asks once (the answer
 *                            confirms or discards it); the "once" is
 *                            persisted on the grant itself
 *   - null                   no grant, or grants asleep (posture 'auto': no
 *                            question the grant could replace is coming, and
 *                            there must be no silent fulfilment either — the
 *                            grant simply sleeps until a fragende posture
 *                            returns), or this chat has no mission scope
 *
 * Every failure direction is toward ASKING: an unknown tool, a missing hash
 * (over-cap or unserialisable input — the same condition that blocks minting),
 * a store that cannot be read, a scope that does not match.
 */
function makeGrantCheck({ grantStore, dataDir, mission, scope }) {
  return function grantCheck(request) {
    if (!grantStore || typeof request?.inputHash !== 'string' || !scope) return null;
    const policy = loadPolicyFailOpen(dataDir);
    const ceiling = effectivePosture({ global: policy.posture, mission: mission?.posture ?? null });
    // Under 'auto' grants are never consulted (see the verdict doc above).
    if (ceiling === 'auto') return null;
    const denialsHash = hardDenialsHashOf(policy);
    const [grant] = grantStore.match({ toolName: request.toolName, inputHash: request.inputHash, scope });
    if (grant) {
    // Authority binding (K2). The grant acts only under the authorities its
    // person saw when they confirmed it.
    if (grant.hardDenialsHash !== denialsHash) {
      return { kind: 'stale', grantId: grant.id, why: 'the hard-denials list changed since this grant was made' };
    }
    const binding = grant.confirmedPosture ?? grant.postureAtGrant;
    if (binding && ceiling !== binding) {
      const stricter = stricterPosture(ceiling, binding);
      if (stricter === ceiling) {
        return { kind: 'stale', grantId: grant.id, why: `the posture ceiling tightened to "${ceiling}" since this grant was made` };
      }
      // Loosened: one fresh question, exactly once (persisted so a restart
      // cannot quietly skip it). The human's answer confirms or discards.
      try {
        grantStore.markReactivation(grant.id);
      } catch {
        return null; // cannot even record the owed question — ask plain
      }
      return { kind: 'reactivation', grantId: grant.id, why: 'the posture loosened; this question reactivates the standing grant' };
    }

    // A hit: write the use event BEFORE allowing — if the log cannot take
    // it, the grant does not act (an unredeemed allowance that nobody can
    // see is not an allowance this design is willing to make quietly).
    try {
      grantStore.use(grant.id);
    } catch {
      return { kind: 'stale', grantId: grant.id, why: 'the grant log could not be written' };
    }
    return { kind: 'grant', grantId: grant.id };
    } // end: an exact grant matched and decided the call

  // ---- P6b: shape, SECOND (never instead). The order at this gate is
    // exact first (above), then shape, then the question — a form covered by
    // both is answered by the exact grant, whose reach is the narrower
    // statement of what the person actually allowed. When SEVERAL shape
    // grants match, the OLDEST wins (matchShape sorts oldest-first; the why
    // is documented there).

  // The SHAPE half. Needs the freshly derived input pattern (computed in
  // run.mjs from the RAW input, beside the hash — a pattern derived from the
  // redacted copy would be a pattern about redacted values, K1 again). No
  // pattern on the request: no shape match, plain question.
  const [shapeGrant] = grantStore.matchShape({ toolName: request.toolName, inputPattern: request.inputPattern ?? null, scope });
  if (!shapeGrant) return null;

  // The fingerprint: {posture, hardDenialsHash, missionId, derivationVersion}
  // — every component checked, any single deviation means the grant may not
  // act: stale (asks, flagged) or reactivation (asks the one owed question).
  const missionId = mission?.id ?? scope.slice('mission:'.length);
  const verdict = shapeFingerprintVerdict(shapeGrant, { ceiling, denialsHash, missionId, derivationVersion: DERIVATION_VERSION });
  if (!verdict.ok) {
    if (verdict.kind !== 'reactivation') {
      return { kind: 'stale', grantId: shapeGrant.id, why: verdict.why };
    }
    try {
      grantStore.markReactivation(shapeGrant.id);
    } catch {
      return null; // cannot even record the owed question — ask plain
    }
    return { kind: 'reactivation', grantId: shapeGrant.id, why: verdict.why };
  }

  try {
    grantStore.use(shapeGrant.id);
  } catch {
    return { kind: 'stale', grantId: shapeGrant.id, why: 'the grant log could not be written' };
  }
  return { kind: 'grant', grantId: shapeGrant.id };
  };
}

/**
 * Scope derivation, server-side only (P6a): a chat inside a mission can mint
 * — and be covered by — exactly `mission:<id>`. There is no client scope
 * parameter, and 'global' is deliberately NOT mintable in this phase: a
 * standing "always, everywhere" grant is the posture UI's decision to offer,
 * not a checkbox's. Minting without a mission is refused 409.
 */
function grantScopeForChat(getChats, chatId) {
  try {
    const missionId = getChats().get(chatId)?.missionId ?? null;
    return missionId ? `mission:${missionId}` : null;
  } catch {
    return null;
  }
}

function makeApprovalHandler({
  chatId,
  enqueue,
  pendingApprovals,
  approvalTimeoutMs,
  approvalStore = null,
  turnDeadlineAt = null,
  mode = 'interactive',
  triggerId = null,
  describeSource = () => null,
  // P6a: standing-grant check (makeGrantCheck above). Only the interactive
  // chat path gets one — an unattended turn never redeems a grant.
  grantCheck = null,
}) {
  if (mode === 'deferred') {
    return makeDeferringApprovalHandler({ chatId, enqueue, approvalStore, approvalTimeoutMs, triggerId, describeSource });
  }
  return async (request) => {
    // GRANT before question (P6a): a matching standing grant answers here,
    // before any pending entry, timer or inbox write exists — no question is
    // raised that a grant would replace. Everything it returns besides
    // `behavior` is for the transcript: run.mjs records `granted` (not
    // `allow`) as the resolved approval event, so the chat log shows that a
    // standing permission acted, and which one.
    let standingGrant = null;
    if (grantCheck) {
      try {
        standingGrant = grantCheck(request);
      } catch {
        standingGrant = null; // a broken grant check asks, never allows
      }
      if (standingGrant?.kind === 'grant') {
        return { behavior: 'allow', granted: standingGrant.grantId, message: `standing grant ${standingGrant.grantId} (exact match)` };
      }
    }

    const key = approvalKey(chatId, request.id);
    const requestedAt = Date.now();
    const { deadlineAt, cappedByTurn } = effectiveApprovalDeadline(requestedAt, approvalTimeoutMs, turnDeadlineAt);
    const timeoutMessage = cappedByTurn
      ? 'approval timed out: the turn ran out of time before this question could be answered'
      : 'approval timed out';

    // ORDER MATTERS, and a test caught it the moment persist() became async
    // (Haertung r3): the pending entry is registered BEFORE the store write is
    // awaited. cleanupApprovalsForChat() resolves whatever it finds in this
    // map when a turn ends, so a question registered only AFTER the write
    // would escape that cleanup entirely if the turn happened to end during
    // the write - left pending in the file forever, with an armed timer and a
    // promise nobody would ever resolve. Registering first also puts the
    // store's put() into its queue ahead of any decide() the cleanup makes,
    // so the two land in the right order.
    let resolveDecision;
    const decided = new Promise((resolve) => {
      resolveDecision = resolve;
    });
    const timer = setTimeout(() => {
      const entry = pendingApprovals.get(key);
      if (!entry || entry.decided) return;
      entry.decided = true;
      pendingApprovals.delete(key);
      recordDecision(approvalStore, key, { behavior: 'deny', message: timeoutMessage });
      resolveDecision({ behavior: 'deny', message: timeoutMessage });
      // Fires at the EFFECTIVE deadline, not at approvalTimeoutMs: when the
      // wall clock is the nearer limit, the question must end at its own deny,
      // so the turn gets a decision it can react to rather than being cut off
      // mid-wait by a clock, with the CLI killed and the record left saying
      // the question was still open.
    }, Math.max(0, deadlineAt - requestedAt));
    pendingApprovals.set(key, {
      chatId,
      decided: false,
      resolve: resolveDecision,
      timer,
      createdAt: requestedAt,
      // P6a: the raw-input hash (never the input itself) and, when a grant
      // exists but may not act, WHY the question is being asked anyway. The
      // hash rides on the map entry so handleApprovalDecision can hand it to
      // decide() as the grant intent without any raw input ever returning.
      inputHash: typeof request.inputHash === 'string' ? request.inputHash : null,
      // P6b: the derived shape pattern (or null — exact-only question).
      inputPattern: request.inputPattern ?? null,
      standingGrant: standingGrant ? { id: standingGrant.grantId, state: standingGrant.kind, why: standingGrant.why ?? null } : null,
    });

    // Written down before the question is shown anywhere, and awaited: from
    // here on the CLI is blocked, and a GET /api/approvals arriving one
    // millisecond later must already find it. A store write that fails is
    // fail-closed, not "carry on and hope someone is streaming" - a question
    // that was never recorded is one nobody can look up.
    if (approvalStore) {
      try {
        await approvalStore.put({
          id: key,
          requestId: request.id,
          chatId,
          source: describeSource(chatId),
          toolName: request.toolName ?? null,
          displayName: request.displayName ?? null,
          input: request.input ?? null,
          description: request.description ?? null,
          reason: request.reason ?? null,
          agentId: request.agentId ?? null,
          requestedAt,
          deadlineAt,
          // P6a: hash of the raw input at question time (pre-redaction, K1)
          // and the grant context, so a decided record can mint a grant and
          // the inbox can show why an existing grant did not act.
          inputHash: typeof request.inputHash === 'string' ? request.inputHash : null,
          // P6b: the shape pattern rides along like the hash, so a decided
          // record can mint a shape grant without the raw input ever
          // returning. The pattern is derived data (a directory prefix under
          // the mission cwd, or a command head), not the input itself.
          inputPattern: request.inputPattern ?? null,
          standingGrantId: standingGrant?.grantId ?? null,
          standingGrantState: standingGrant?.kind ?? null,
        });
      } catch (err) {
        // Take the registration back, unless the turn already ended during
        // the write and resolved it for us.
        const entry = pendingApprovals.get(key);
        if (entry && !entry.decided) {
          entry.decided = true;
          clearTimeout(entry.timer);
          pendingApprovals.delete(key);
          return { behavior: 'deny', message: `approval could not be recorded: ${err.message}` };
        }
        return decided;
      }
    }

    // Fire-and-forget, like every other onEvent->enqueue call in this file
    // (see handleChatTurn's own comment on the same pattern), but explicitly
    // caught here (never actually rejects today; writeSseFrame itself swallows
    // write errors) so a future change to that guarantee can't turn this into
    // an unhandled rejection on the approval path. `source` says WHERE the
    // question comes from (which trigger, or which chat). It matters because
    // an approval is delivered to whatever stream is open, not only to the one
    // watching this chat - a user shown "allow Bash?" out of nowhere has to be
    // able to see what asked, or they are granting rights blind.

      enqueue({
        type: 'approval',
        chatId,
        source: describeSource(chatId),
        ...request,
        deadlineAt,
        // A grant exists but did not act ('stale' | 'reactivation') — the
        // dialog says so, because "why is it asking again?" is exactly the
        // question a person will have.
        standingGrant: standingGrant ? { id: standingGrant.grantId, state: standingGrant.kind, why: standingGrant.why ?? null } : null,
      }).catch(() => {});
    return decided;
  };
}

/**
 * The unattended half of makeApprovalHandler: file the question and let the
 * turn get on with its work.
 *
 * WHY THIS REPLACED PARKING. The first version of the inbox kept the CLI
 * blocked on `can_use_tool` until someone answered, for up to eight hours.
 * That one decision produced most of this feature's problems: a `claude`
 * subprocess held open all night, the trigger's chat locked and every manual
 * fire refused for as long, caps that could not see a turn that had not ended,
 * and a wall clock that had to be stretched around the wait and then lied
 * about how long a question really had. None of that is inherent to asking a
 * human; it came from making the agent WAIT for the answer.
 *
 * So the turn is told, immediately, that the action is filed and that it
 * should carry on (DEFERRAL_MESSAGE). The entry outlives the turn on purpose -
 * that is what makes it redeemable later, by a follow-up turn that runs the
 * one approved action (see handleApprovalDecision). Nothing is registered in
 * `pendingApprovals` and no timer is armed, because nothing is waiting.
 */
function makeDeferringApprovalHandler({ chatId, enqueue, approvalStore, approvalTimeoutMs, triggerId, describeSource, onDeferred = () => {} }) {
  return async (request) => {
    const requestedAt = Date.now();
    let entry;
    try {
      entry = await approvalStore.put({
        id: approvalKey(chatId, request.id),
        requestId: request.id,
        chatId,
        triggerId,
        mode: 'deferred',
        source: describeSource(chatId),
        toolName: request.toolName ?? null,
        displayName: request.displayName ?? null,
        input: request.input ?? null,
        description: request.description ?? null,
        reason: request.reason ?? null,
        agentId: request.agentId ?? null,
        requestedAt,
        deadlineAt: requestedAt + approvalTimeoutMs,
      });
    } catch (err) {
      // Fail-closed, and say why: a question that could not be filed is one
      // nobody will ever see, so promising a follow-up would be a lie.
      return { behavior: 'deny', message: `kaprek: this action needs human approval, and the request could not be filed (${err.message}). Continue without it.` };
    }

    // The frame carries the ENTRY's identity, not the raw request's: a
    // repeated question is deduped onto the existing entry (see the store's
    // put()), and an answer has to name the id that actually exists.
    enqueue({
      type: 'approval',
      chatId: entry.chatId,
      source: entry.source ?? null,
      ...request,
      id: entry.requestId,
      mode: 'deferred',
      askedCount: entry.askedCount ?? 1,
      requestedAt: entry.requestedAt,
      deadlineAt: entry.deadlineAt,
    }).catch(() => {});

    // A deferred question is one nobody is watching — that is the whole
    // definition. Telling someone is therefore the only way it gets
    // answered before its deadline, and it happens here rather than at the
    // call sites so no path can quietly skip it.
    //
    // Not awaited: a notifier is fire-and-forget, and a turn that has just
    // parked a question must not wait on somebody's shell script.
    try {
      onDeferred({ entry, request });
    } catch {
      // Already best-effort by contract; a broken notifier cannot be allowed
      // to change what the agent is told.
    }

    return { behavior: 'deny', message: DEFERRAL_MESSAGE };
  };
}

/**
 * Records an already-made decision in the durable inbox. Best-effort BY
 * DESIGN, and the direction matters: the in-memory entry in `pendingApprovals`
 * is what actually unblocks the CLI, so a store that cannot write must not
 * turn a valid answer into a failed request or a hung turn. The store is the
 * record, not the gate.
 *
 * The one thing it must never do is stay silent about a decision that DID
 * happen — an entry left `pending` on disk would show up in the inbox as a
 * question to answer twice. store.decide() throwing here means exactly one of
 * three things (unknown id, already decided, expired), all of which mean the
 * durable record is already at least as final as this call would make it.
 */
function recordDecision(approvalStore, key, decision, via = 'auto-deny') {
  if (!approvalStore) return;
  approvalStore.decide(key, { ...decision, via }).catch(() => {});
}

/**
 * Cancels a pending approval because its RUN ended without an answer —
 * abort, failure, turn end (P1). The in-memory entry in `pendingApprovals`
 * is still resolved with a deny (that is what unblocks the harness), but the
 * durable record now says `cancelled` with WHO ended it ('run-aborted' or
 * 'run-failed') instead of pretending a human denied the question. Fired for
 * the interactive entries this process holds a promise for; a deferred entry
 * is untouched — it was filed to outlive its turn on purpose, and its own
 * deadline is still what ends it.
 */
function cancelApprovalsForChat(pendingApprovals, chatId, approvalStore = null, reason = 'run-aborted') {
  for (const [key, entry] of pendingApprovals) {
    if (entry.chatId !== chatId) continue;
    clearTimeout(entry.timer);
    if (!entry.decided) {
      entry.decided = true;
      if (approvalStore) approvalStore.cancel(key, { reason }).catch(() => {});
      entry.resolve({ behavior: 'deny', message: reason === 'run-failed' ? 'the turn failed' : 'the turn was aborted' });
    }
    pendingApprovals.delete(key);
  }
}

/**
 * POST /api/approvals/<id> — answers a pending tool-use approval (see
 * makeApprovalHandler() above). Body: `{chatId, behavior:'allow'|'deny',
 * message?}`. `chatId` is REQUIRED (not just an optional hint): the id alone
 * is not enough to look an entry up (see approvalKey()'s doc comment above),
 * and a caller that only knows `id` (e.g. from a different chat's own SSE
 * stream) must get exactly the same 404 an unknown id would — never a 409
 * or a decision for a chat it has no business deciding for (task-6a review
 * Important #4). `message` is only meaningful for a deny; an allow always
 * resolves with a plain `{behavior:'allow'}` (see adapter.mjs's
 * ApprovalDecision — this route never accepts an `updatedInput` override
 * from the browser, only the CLI's own proposed input is ever allowed
 * through).
 */
async function handleApprovalDecision(req, res, id, pendingApprovals, approvalStore = null, getRunner = null, getRelay = null, { decidedVia = 'web', grants = null, recordBudgetGrace = null } = {}) {
  if (!isSafeId(id)) {
    sendJson(res, 400, { error: 'invalid approval id' });
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  const chatId = body.data?.chatId;
  if (typeof chatId !== 'string' || !CHAT_ID_RE.test(chatId)) {
    sendJson(res, 400, { error: 'chatId is required' });
    return;
  }
  const behavior = body.data?.behavior;
  if (behavior !== 'allow' && behavior !== 'deny') {
    sendJson(res, 400, { error: 'behavior must be "allow" or "deny"' });
    return;
  }

  const key = approvalKey(chatId, id);
  const entry = pendingApprovals.get(key);
  if (!entry) {
    // DEFERRED entries live only in the store: nothing in this process is
    // waiting on them, which is exactly why they can still be answered hours
    // later and across a restart. Answering one is not "resolving a promise",
    // it is a decision plus, for an allow, a fresh turn that runs the action.
    const filed = approvalStore ? await approvalStore.get(key) : null;
    if (filed?.kind === RELAY_GATE_KIND && filed.status === 'pending') {
      await decideRelayGate(res, { key, entry: filed, behavior, approvalStore, getRelay, decidedVia });
      return;
    }
    if (filed?.kind === BUDGET_QUESTION_KIND && filed.status === 'pending') {
      await decideBudgetQuestion(res, { key, entry: filed, behavior, message: body.data?.message, approvalStore, decidedVia, recordGrace: recordBudgetGrace });
      return;
    }
    if (filed?.mode === 'deferred' && filed.status === 'pending') {
      await decideDeferredApproval(res, { key, entry: filed, behavior, message: body.data?.message, approvalStore, getRunner, decidedVia });
      return;
    }
    if (filed?.status === 'lapsed') {
      sendJson(res, 410, { error: 'approval lapsed: nobody answered it before its deadline' });
      return;
    }
    // A question the run, the trigger delete, the mission archive or the
    // shutdown withdrew before anyone answered (P1): a 409 that says what
    // state the entry is in, not a silent success that decided nothing.
    if (filed?.status === 'cancelled') {
      sendJson(res, 409, { error: `approval was cancelled (${filed.cancelledReason ?? 'unknown reason'})`, already: 'cancelled', cancelledReason: filed.cancelledReason ?? null });
      return;
    }
    // Nothing is waiting in THIS process. The durable record can still say
    // why, and the two reasons are worth telling apart: a question that died
    // with a previous process (410 — answering it is impossible, no amount of
    // retrying helps) versus one that never existed here at all (404). A
    // browser tab left open across a server restart hits the first case, and
    // "unknown" would be a misleading thing to tell it.
    const known = approvalStore ? await approvalStore.get(key) : null;
    if (known?.status === 'expired') {
      sendJson(res, 410, { error: `approval expired: ${known.expired}`, expired: known.expired });
      return;
    }
    sendJson(res, 404, { error: 'unknown or expired approval' });
    return;
  }
  if (entry.decided) {
    sendJson(res, 409, { error: 'approval already decided' });
    return;
  }

  entry.decided = true;
  clearTimeout(entry.timer);
  const message = typeof body.data?.message === 'string' ? body.data.message : undefined;
  const wantsGrant = behavior === 'allow' && body.data?.grant === true;
  // P6b: WHICH kind of standing grant the person chose. 'exact' is the P6a
  // default (one hashed call); 'shape' mints from the derived pattern. The
  // choice lands in the grant intent and is only honoured at MINT time —
  // the answer itself (allow) is identical either way.
  const grantMatch = body.data?.grantMatch === 'shape' ? 'shape' : 'exact';
  const decision = behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: message ?? 'denied by user' };

  // P6a, reactivation (K2): the question was asked because a standing grant's
  // ceiling loosened — its one owed reactivation question. A HUMAN answer
  // here confirms the grant (allow) or discards it (deny). Everything that
  // resolves an approval WITHOUT this route (deadline, turn end) is nobody's
  // verdict and leaves the grant exactly as it was.
  if (entry.standingGrant?.state === 'reactivation' && grants) {
    try {
      grants.resolveStanding(chatId, entry.standingGrant, behavior === 'allow');
    } catch {
      // Best-effort bookkeeping; the question itself is already answered.
    }
  }

  // "Always for this form": the answer lands with a grant intent — the
  // raw-input hash from question time rides along, decide() stamps a
  // one-consumable nonce beside it, and the nonce comes back here so the
  // client can mint (POST /api/grants). Awaited (unlike the plain path
  // below) because the response must carry the nonce; a store refusal is a
  // 409 that names what beat it, and the tool decision STILL resolved — the
  // click's primary effect (allow/deny this call) is never lost to the
  // grant's bookkeeping.
  if (wantsGrant && typeof entry.inputHash === 'string' && approvalStore) {
    try {
      const decided = await approvalStore.decide(key, {
        ...decision,
        via: decidedVia,
        grantIntent: {
          inputHash: entry.inputHash,
          match: grantMatch,
          pattern: entry.inputPattern ?? null,
          derivationVersion: entry.inputPattern ? DERIVATION_VERSION : null,
        },
      });
      entry.resolve({ behavior: 'allow' });
      sendJson(res, 200, { ok: true, grantNonce: decided?.grantIntent?.nonce ?? null });
    } catch (err) {
      entry.resolve(decision);
      sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}), grantNonce: null });
    }
    return;
  }

  recordDecision(approvalStore, key, decision, decidedVia);
  entry.resolve(decision);
  sendJson(res, 200, { ok: true });
}

/**
 * Answers a DEFERRED question: record the decision, and on an allow start the
 * follow-up turn that actually runs the action.
 *
 * Order matters. The follow-up is gated BEFORE the decision is recorded, so a
 * refusal (another turn is running in that chat) leaves the question exactly
 * as it was — still pending, still answerable in a minute — instead of burning
 * it on a turn that never started. There is deliberately no queueing: kaprek
 * would otherwise be promising to run something at an unknown later time,
 * which is the promise this whole redesign exists to stop making.
 *
 * The turn itself is NOT awaited. It can take minutes, and the browser is
 * waiting for an answer to "did my approval land", not for the work to finish.
 */
async function decideDeferredApproval(res, { key, entry, behavior, message, approvalStore, getRunner, decidedVia = 'web' }) {
  if (behavior === 'deny') {
    try {
      await approvalStore.decide(key, { behavior: 'deny', message: typeof message === 'string' ? message : 'denied by user', via: decidedVia });
    } catch (err) {
      // `already` (P1/M6): the entry was cancelled or lapsed before this
      // answer landed. A 409 naming the state that beat it, never a blank
      // ok that hides that nothing happened.
      sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
      return;
    }
    sendJson(res, 200, { ok: true, followUp: false });
    return;
  }

  const runner = getRunner ? getRunner() : null;
  if (!runner) {
    sendJson(res, 503, { error: 'cannot run the approved action right now' });
    return;
  }
  const gate = runner.canStartFollowUp(entry.chatId);
  if (!gate.allowed) {
    // The question survives untouched, which is the point of checking first.
    sendJson(res, 409, { error: `${gate.reason} — approve again when the current turn is done` });
    return;
  }

  try {
    await approvalStore.decide(key, { behavior: 'allow', via: decidedVia });
  } catch (err) {
    sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
    return;
  }

  // Fire-and-forget: errors reach the log and the chat transcript, not this
  // response (which is long sent by the time the turn ends).
  runner.fireFollowUp({ entry }).catch(() => {});
  sendJson(res, 200, { ok: true, followUp: true });
}

/**
 * Answers a BUDGET question: unlike a deferred tool approval
 * there is no action to replay, so an allow records a GRACE DAY and starts
 * nothing — the next turn submission in this mission (or, for the global
 * bucket, any missionless turn) simply passes until the next local midnight.
 * A deny records the refusal; the mission stays capped and the next
 * submission asks again (only an allow suppresses re-asking — this grants the
 * grace, not the refusal).
 *
 * The grace is written AFTER the decision is recorded, so a grace-write
 * failure can never spend a question on nothing: the entry would read
 * decided/allow while the next ask re-questions — annoying, never wrong.
 */
async function decideBudgetQuestion(res, { key, entry, behavior, message, approvalStore, decidedVia = 'web', recordGrace: recordGraceFn = null }) {
  if (behavior === 'deny') {
    try {
      await approvalStore.decide(key, { behavior: 'deny', message: typeof message === 'string' ? message : 'denied by user', via: decidedVia });
    } catch (err) {
      sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
      return;
    }
    sendJson(res, 200, { ok: true, budget: 'denied' });
    return;
  }

  if (typeof recordGraceFn !== 'function') {
    // Wiring bug, never a user error: granting without a place to record the
    // grace would look allowed and question again on the very next turn.
    sendJson(res, 503, { error: 'the grace record is not available in this server' });
    return;
  }
  try {
    await approvalStore.decide(key, { behavior: 'allow', via: decidedVia });
  } catch (err) {
    sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
    return;
  }
  try {
    recordGraceFn(entry.missionId ?? null);
  } catch {
    // The decision stands; the next submission will simply ask again.
  }
  sendJson(res, 200, { ok: true, budget: 'grace' });
}

/**
 * Answers a relay gate: one more round, or the run stops.
 *
 * The approval carries the hashes the run had when it asked (see
 * dispatcher.mjs::participantsHashOf). They are handed back rather than
 * recomputed here, so the dispatcher can check that the run it is about to
 * continue is still the run the operator saw. An approval is a statement
 * about a specific run at a specific moment, and this is what keeps it from
 * being spent on a different one.
 */
async function decideRelayGate(res, { key, entry, behavior, approvalStore, getRelay, decidedVia = 'web' }) {
  const relay = getRelay ? getRelay() : null;
  if (!relay) {
    sendJson(res, 503, { error: 'the relay is not available in this server' });
    return;
  }

  if (behavior === 'deny') {
    try {
      await approvalStore.decide(key, { behavior: 'deny', message: 'the operator stopped the run', via: decidedVia });
      await relay.denyGate({ chatId: entry.chatId, reason: 'the operator stopped the run at the gate' });
    } catch (err) {
      sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
      return;
    }
    sendJson(res, 200, { ok: true, relay: 'stopped' });
    return;
  }

  try {
    await approvalStore.decide(key, { behavior: 'allow', via: decidedVia });
  } catch (err) {
    sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
    return;
  }

  try {
    await relay.resumeAfterGate({
      chatId: entry.chatId,
      voucher: { participantsHash: entry.participantsHash, budgetSnapshotHash: entry.budgetSnapshotHash, approvalKey: key },
    });
  } catch (err) {
    // The voucher was recorded as spent but could not be redeemed - almost
    // always because the run changed shape in between. Say so rather than
    // reporting a success the run did not have.
    sendJson(res, 409, { error: err.message });
    return;
  }
  sendJson(res, 200, { ok: true, relay: 'resumed' });
}

/**
 * Reads a relay answer out of what a Claude turn said.
 *
 * The peers are constrained by a JSON schema; the local Claude harness is not,
 * so its answer is parsed here — leniently about wrapping (a fenced block is
 * still an answer) and strictly about content. An answer that cannot be read
 * counts as `needs_human`: the run parks at a gate with the text attached
 * rather than guessing what the reviewer meant, because the alternative is a
 * loop steered by a misread word.
 */
export function parseRelayAnswer(text, result = {}) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text ?? '');
  const candidate = (fenced ? fenced[1] : text ?? '').trim();
  try {
    const parsed = JSON.parse(candidate);
    if (['handoff', 'done', 'needs_human'].includes(parsed?.status) && typeof parsed?.message === 'string') {
      return { status: parsed.status, message: parsed.message, usage: result.usage ?? null, costUsd: result.costUsd ?? null, durationMs: 0, rawLogPath: null };
    }
  } catch {
    // The German-quote trap (tag-5 live acceptance): a reviewer writing
    // „Zitat" closes the German quotation with an unescaped ASCII quote
    // INSIDE a JSON string, and the whole document stops parsing — while the
    // status field itself is sitting there, perfectly readable. The run's
    // steering wheel is `status`, not the prose around it, so when the
    // broken document carries exactly ONE distinct status value, that value
    // is taken and the WHOLE text becomes the message (the next peer reads
    // it as prose anyway). Two contradicting status fields stay ambiguous
    // and fall through to needs_human — a human call, not a coin flip.
    const statuses = [...candidate.matchAll(/"status"\s*:\s*"(handoff|done|needs_human)"/g)].map((m) => m[1]);
    const unique = [...new Set(statuses)];
    if (unique.length === 1) {
      return { status: unique[0], message: text, usage: result.usage ?? null, costUsd: result.costUsd ?? null, durationMs: 0, rawLogPath: null };
    }
  }
  return {
    status: 'needs_human',
    message: text && text.trim().length > 0 ? text : '(the reviewer produced no readable answer)',
    usage: result.usage ?? null,
    costUsd: result.costUsd ?? null,
    durationMs: 0,
    rawLogPath: null,
  };
}

/**
 * POST /api/chat/<id>/relay — starts a relay run on that chat.
 *
 * A human starts a run, always. There is deliberately no way for a trigger to
 * start one: a scheduled job that can start an agent-to-agent loop is exactly
 * the shape of thing that runs all night without anyone deciding it should.
 */
async function handleRelayStart(req, res, chatId, { getRelay, getRunner, dataDir }) {
  if (!CHAT_ID_RE.test(chatId)) {
    sendJson(res, 400, { error: 'invalid chat id' });
    return;
  }
  const relay = getRelay ? getRelay() : null;
  if (!relay) {
    sendJson(res, 503, { error: 'the relay is not available in this server' });
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  const goal = body.data?.goal;
  if (typeof goal !== 'string' || goal.trim().length === 0) {
    sendJson(res, 400, { error: 'goal is required' });
    return;
  }
  const route = Array.isArray(body.data?.route) && body.data.route.length > 0 ? body.data.route : [...RELAY_DEFAULT_ROUTE];
  const maxRounds = Number.isInteger(body.data?.maxRounds) && body.data.maxRounds > 0 ? body.data.maxRounds : RELAY_ROUNDS_PER_GATE;

  // A named recipe is resolved BEFORE the run starts. An id nobody knows is
  // a 400 rather than a silent fallback to the default pairing: someone who
  // asked for three agents and got two would find out three handoffs later.
  let recipe = null;
  const recipeId = body.data?.recipeId;
  if (typeof recipeId === 'string' && recipeId.trim() !== '') {
    recipe = loadRecipes(dataDir).find((candidate) => candidate.id === recipeId) ?? null;
    if (!recipe) {
      sendJson(res, 400, { error: `unknown recipe: ${recipeId}` });
      return;
    }
  }

  // Same busy rule a chat turn gets: one conversation, one thing writing into
  // it at a time.
  if (getRunner && getRunner().isChatRunning(chatId)) {
    sendJson(res, 409, { error: 'chat busy: a turn is already running in this chat' });
    return;
  }

  try {
    const started = await relay.startRun({ chatId, goal, ...(recipe ? { recipe } : { route, maxRounds }) });
    sendJson(res, 200, { runId: started.runId, status: started.status, route: started.route, maxRounds: started.maxRounds, recipeId: started.recipeId });
  } catch (err) {
    sendJson(res, 409, { error: err.message });
  }
}

/** POST /api/relay/<runId>/stop — ends a run where it stands. */
async function handleRelayStop(res, runId, { getRelay }) {
  if (!isSafeId(runId)) {
    sendJson(res, 400, { error: 'invalid run id' });
    return;
  }
  const relay = getRelay ? getRelay() : null;
  if (!relay) {
    sendJson(res, 503, { error: 'the relay is not available in this server' });
    return;
  }
  const result = await relay.stopRun(runId, 'stopped by the operator');
  if (!result.stopped) {
    sendJson(res, 404, { error: result.reason ?? 'unknown run' });
    return;
  }
  sendJson(res, 200, { ok: true });
}

/**
 * GET /api/approvals — the inbox: every question this process is still
 * waiting on, oldest first. This is the half an SSE frame cannot cover: a
 * frame only reaches whoever was connected at the moment it was pushed, so a
 * page opened afterwards had no way to learn a question existed at all. Here
 * it can simply ask.
 *
 * The response deliberately mirrors an SSE approval frame's fields (see
 * makeApprovalHandler above), plus `requestedAt`/`deadlineAt`, so the web app
 * renders an inbox entry with the same component and answers it through the
 * same POST /api/approvals/<id> — `id` is the CLI's own request id and
 * `chatId` is required alongside it (see approvalKey()).
 *
 * Entries left over from a previous process are NOT listed: they cannot be
 * answered (see approval-store.mjs's own doc comment), and offering buttons
 * that can only fail is worse than not showing the entry.
 *
 * P1 — the HISTORY query. `?status=all` returns the finished entries
 * (decided, lapsed, cancelled, expired) alongside the pending ones; `limit`
 * caps the count, `since` (epoch ms) keeps only entries whose end is at or
 * after that instant. A history entry adds what the record knows about its
 * END: `status`, the decision itself (`decision` — behavior and message),
 * WHO answered (`decidedVia`: 'web', 'phone-token' or 'auto-deny'), how long
 * the question went unanswered (`waitMs`, requestedAt -> decidedAt /
 * lapsedAt / cancelledAt / expiredAt), `runId` when the question belongs to
 * a run that has one (a relay gate does; an ordinary chat turn does not, and
 * the field is then simply absent — never a null invented to fill a table
 * column), and `cancelledAt`/`cancelledReason` for a withdrawn question.
 * The default response (no query) is unchanged: pending entries only, same
 * fields as before.
 */
async function handleApprovalsList(res, approvalStore, query = null) {
  const status = query?.get('status') ?? 'pending';
  if (!['pending', 'all'].includes(status)) {
    sendJson(res, 400, { error: `invalid status: ${status} (pending | all)` });
    return;
  }
  const limitParam = query?.get('limit');
  const limit = limitParam === null || limitParam === undefined ? null : Number(limitParam);
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    sendJson(res, 400, { error: 'invalid limit (positive integer expected)' });
    return;
  }
  const sinceParam = query?.get('since');
  const since = sinceParam === null || sinceParam === undefined ? null : Number(sinceParam);
  if (since !== null && !Number.isFinite(since)) {
    sendJson(res, 400, { error: 'invalid since (epoch milliseconds expected)' });
    return;
  }

  const pending = approvalStore ? await approvalStore.listPending() : [];
  const finished = status === 'all' && approvalStore ? await approvalStore.listHistory({ limit, since }) : [];

  const shapePending = (entry) => ({
    id: entry.requestId,
    chatId: entry.chatId,
    source: entry.source ?? null,
    toolName: entry.toolName,
    displayName: entry.displayName,
    input: entry.input,
    // The short form a list renders from (see approval-store.mjs's
    // inputPreview) - always present, so a client never has to pull a
    // megabyte of tool input to show one line.
    inputPreview: entry.inputPreview ?? null,
    description: entry.description,
    reason: entry.reason,
    agentId: entry.agentId,
    requestedAt: entry.requestedAt,
    deadlineAt: entry.deadlineAt,
    // 'deferred' questions are the ones the floating box shows: nothing is
    // waiting on them, they outlive their turn, and answering one starts a
    // follow-up turn. 'interactive' ones belong to a live dialog and are
    // already on screen wherever they matter.
    mode: entry.mode ?? 'interactive',
    // What sort of question this is: a tool-use approval, or a relay gate
    // (see relay/dispatcher.mjs). The UI needs it to label the card, and a
    // gate is answered through a different path on the way back in.
    kind: entry.kind ?? null,
    // The mission the question belongs to (the daily-budget question files
    // it) — a card can name the mission without resolving the chat.
    missionId: entry.missionId ?? null,
    triggerId: entry.triggerId ?? null,
    // How often the trigger has asked this same question (see the store's
    // dedupe). Worth showing: a question asked five times is a different kind
    // of pending than one asked once.
    askedCount: entry.askedCount ?? 1,
  });

  /** The fields a finished entry adds: its end, and what the record can honestly say about it. */
  const shapeHistory = (entry) => {
    const endedAt = entry.decidedAt ?? entry.lapsedAt ?? entry.cancelledAt ?? entry.expiredAt ?? null;
    return {
      ...shapePending(entry),
      status: entry.status,
      decision: entry.decision ?? null,
      decidedAt: entry.decidedAt ?? null,
      decidedVia: entry.decidedVia ?? null,
      // Only when the question belongs to something with a run id. Absent is
      // the truthful form of "no run"; a null column invites rendering it.
      ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
      lapsedAt: entry.lapsedAt ?? null,
      expiredAt: entry.expiredAt ?? null,
      expired: entry.expired ?? null,
      cancelledAt: entry.cancelledAt ?? null,
      cancelledReason: entry.cancelledReason ?? null,
      waitMs: endedAt !== null ? endedAt - (entry.requestedAt ?? 0) : null,
    };
  };

  sendJson(res, 200, { approvals: [...pending.map(shapePending), ...finished.map(shapeHistory)] });
}

/**
 * GET /api/leitstand — ONE read-only aggregation for the Start page (#/start).
 * No new state, no writes: everything here is read from what already lies on
 * disk (runs.jsonl, the approval store, the grants store) or lives in the
 * server's runtime maps (chatAbortControllers, the runner's running chats).
 * The only write paths the UI gets remain POST /api/approvals/<id> and the
 * existing cancel route — this route never mutates anything.
 *
 * Query: ?since=<epoch ms> — the lower bound of the "overnight" window.
 * Omitted means local midnight of the day the request arrives in.
 *
 * Response shape (every collection is absent-safe: an empty store yields an
 * empty array, never an error):
 * {
 *   since: number,                        // the window's lower bound, epoch ms
 *   running: [{ chatId, title, engine, origin, triggerId, missionId,
 *               abortable }],             // abortable=true → POST /api/chat/<id>/cancel reaches this turn;
 *                                         // false → a trigger turn the web UI has no abort route for (shown, not pretend-abortable)
 *   pending: [{ id, chatId, toolName, displayName, inputPreview, source,
 *               requestedAt, deadlineAt, remainingMs, mode, kind, triggerId,
 *               askedCount }],            // the open approvals; remainingMs against deadlineAt (null when the record has none)
 *   overnight: {
 *     totals: { ran, skippedCondition, skippedConditionError, failed,
 *               costUsd, costKnown, costUnknown, tokens, tokensKnown, tokensUnknown },
 *                                       // sums only over KNOWN values; costUnknown/tokensUnknown count the runs a harness
 *                                       // reported no figure for — "$1.12 + 1 unknown", never 0 for unknown
 *     byMission: [{ missionId, triggerId, title, ...same counters }],  // only runs attributable via the run's chat's mission
 *                                       // or the run's own triggerId; unattributable runs sit only in totals
 *   },
 *   budget: {                           // Only missions WITH an effective budget appear; no budget, no row
 *     missions: [{ missionId, title, budgetUsd, spentKnownUsd, unknownRuns, graceToday, exceeded }],
 *     totals: { knownUsd, budgetUsd, unknownRuns } | null,  // the strip's aggregate, null when no mission has a budget
 *   },
 *   attention: {
 *     degradedTriggers: [{ id, type, degraded, conditionErrorStreak, condition }],
 *     staleGrants: [{ id, toolName, scope, match }],   // active grants asleep because their authorities changed (reconfirmPending)
 *     grantsActive: number,
 *     searchReadOnly: { reason } | undefined,          // present ONLY when the search index was written by a newer kaprek
 *   },                                                 // (user_version > SCHEMA_VERSION) — never invented when unknowable
 *   history: [{ id, chatId, toolName, displayName, inputPreview, source,
 *               requestedAt, status, decision, decidedAt, decidedVia, waitMs }],  // the last few finished approvals
 *   grants: [{ id, toolName, scope, match, useCount, lastUsedAt }],      // ACTIVE grants only (revoked ones stay on #/approvals)
 * }
 */
async function handleLeitstand(res, { dataDir, getChats, getMissions, getApprovalStore, getGrantStore, getTriggers, getRunner, chatAbortControllers, importSqlite, sinceParam }) {
  let since = NaN;
  if (sinceParam !== null && sinceParam !== undefined && sinceParam !== '') {
    const parsed = Number(sinceParam);
    since = Number.isFinite(parsed) ? parsed : NaN;
  }
  if (!Number.isFinite(since)) {
    // Local midnight of today — "what ran since I last looked this morning".
    const now = new Date();
    since = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  }

  const chats = getChats().list();
  const chatById = new Map(chats.map((chat) => [chat.id, chat]));
  const runner = getRunner();

  // Running turns: a chat-origin turn holds an entry in chatAbortControllers
  // (the same map POST /api/chat/<id>/cancel reads), a trigger turn is only
  // visible through the runner's per-chat guard. A trigger turn is NOT
  // reported abortable — there is no abort route for it, and inventing one
  // would be a lie the button cannot keep.
  const runningChatIds = new Set(chatAbortControllers.keys());
  for (const chat of chats) {
    try {
      if (runner.isChatRunning(chat.id)) runningChatIds.add(chat.id);
    } catch {
      // a runner without the guard (or a chat it never saw) contributes nothing
    }
  }
  const running = [...runningChatIds].map((chatId) => {
    const chat = chatById.get(chatId) ?? {};
    return {
      chatId,
      title: chat.title ?? null,
      engine: chat.engine ?? null,
      origin: chat.origin ?? null,
      triggerId: chat.triggerId ?? null,
      missionId: chat.missionId ?? null,
      abortable: chatAbortControllers.has(chatId),
    };
  });

  // The open questions, oldest first — the store's own order.
  const approvalStore = getApprovalStore();
  const pendingEntries = approvalStore ? await approvalStore.listPending() : [];
  const now = Date.now();
  const pending = pendingEntries.map((entry) => ({
    id: entry.requestId,
    chatId: entry.chatId,
    toolName: entry.toolName,
    displayName: entry.displayName,
    inputPreview: entry.inputPreview ?? null,
    source: entry.source ?? null,
    requestedAt: entry.requestedAt,
    deadlineAt: entry.deadlineAt,
    remainingMs: entry.deadlineAt !== null && entry.deadlineAt !== undefined ? Math.max(0, entry.deadlineAt - now) : null,
    mode: entry.mode ?? 'interactive',
    kind: entry.kind ?? null,
    missionId: entry.missionId ?? null,
    triggerId: entry.triggerId ?? null,
    askedCount: entry.askedCount ?? 1,
  }));

  // The overnight window: every run line since `since`, counted honestly.
  const missionTitles = new Map(getMissions().list().map((mission) => [mission.id, mission.title]));
  const newGroup = () => ({ ran: 0, skippedCondition: 0, skippedConditionError: 0, failed: 0, costUsd: 0, costKnown: 0, costUnknown: 0, tokens: 0, tokensKnown: 0, tokensUnknown: 0 });
  const totals = newGroup();
  const groups = new Map();
  for (const run of readRuns(dataDir)) {
    const ts = Date.parse(run.ts);
    if (!Number.isFinite(ts) || ts < since) continue;
    const bucket = totals;
    if (run.skipped === 'condition') bucket.skippedCondition += 1;
    else if (run.skipped === 'condition-error') bucket.skippedConditionError += 1;
    else if (run.stopReason === 'error' || run.error) bucket.failed += 1;
    else bucket.ran += 1;
    if (typeof run.costUsd === 'number' && Number.isFinite(run.costUsd)) {
      bucket.costUsd += run.costUsd;
      bucket.costKnown += 1;
    } else {
      bucket.costUnknown += 1;
    }
    if (typeof run.tokens === 'number' && Number.isFinite(run.tokens)) {
      bucket.tokens += run.tokens;
      bucket.tokensKnown += 1;
    } else {
      bucket.tokensUnknown += 1;
    }

    // Attribution: the run's chat names its mission; a trigger run with no
    // mission at least names its trigger. Neither → totals only.
    const chat = run.chatId ? chatById.get(run.chatId) : null;
    const missionId = chat?.missionId ?? null;
    const triggerId = missionId ? null : (run.triggerId ?? (run.origin === 'trigger' ? chat?.triggerId ?? null : null));
    if (!missionId && !triggerId) continue;
    const key = missionId ? `mission:${missionId}` : `trigger:${triggerId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        missionId,
        triggerId,
        title: missionId ? (missionTitles.get(missionId) ?? null) : triggerId,
        ...newGroup(),
      });
    }
    const group = groups.get(key);
    if (run.skipped === 'condition') group.skippedCondition += 1;
    else if (run.skipped === 'condition-error') group.skippedConditionError += 1;
    else if (run.stopReason === 'error' || run.error) group.failed += 1;
    else group.ran += 1;
    if (typeof run.costUsd === 'number' && Number.isFinite(run.costUsd)) {
      group.costUsd += run.costUsd;
      group.costKnown += 1;
    } else {
      group.costUnknown += 1;
    }
    if (typeof run.tokens === 'number' && Number.isFinite(run.tokens)) {
      group.tokens += run.tokens;
      group.tokensKnown += 1;
    } else {
      group.tokensUnknown += 1;
    }
  }

  // Daily budgets: one aggregate for the Start page's status
  // strip. ONLY missions with an effective budget appear here — a mission
  // (and a day) without a budget is no data point, and inventing "$0 of $0"
  // for it would be the fake limit this page refuses to show.
  const policyForBudget = loadPolicyFailOpen(dataDir);
  const budgetChatList = getChats().list();
  const budgetMissionList = getMissions().list();
  const budgetMissions = [];
  const budgetTotals = { knownUsd: 0, budgetUsd: 0, unknownRuns: 0 };
  for (const owned of budgetMissionList) {
    if (owned.status === 'archived') continue;
    const verdict = dailyBudgetCheck({ dataDir, policy: policyForBudget, mission: owned, chatList: budgetChatList, missions: budgetMissionList });
    if (!verdict.applies) continue;
    budgetMissions.push({
      missionId: owned.id,
      title: owned.title,
      budgetUsd: verdict.budgetUsd,
      spentKnownUsd: verdict.knownUsd,
      unknownRuns: verdict.unknownRuns,
      graceToday: verdict.grace,
      exceeded: verdict.exceeded,
    });
    budgetTotals.knownUsd += verdict.knownUsd;
    budgetTotals.budgetUsd += verdict.budgetUsd;
    budgetTotals.unknownRuns += verdict.unknownRuns;
  }
  const budget = { missions: budgetMissions, totals: budgetMissions.length > 0 ? budgetTotals : null };

  // Attention: degraded triggers, stale grants, a read-only search index.
  // Each list is computed defensively — an attention panel that cannot be
  // computed must be empty, never a broken route.
  const degradedTriggers = [];
  try {
    for (const trigger of getTriggers().list()) {
      const status = runner.conditionStatus(trigger);
      if (status.degraded || status.conditionErrorStreak > 0) {
        degradedTriggers.push({
          id: trigger.id,
          type: trigger.type,
          degraded: status.degraded,
          conditionErrorStreak: status.conditionErrorStreak,
          condition: trigger.condition ?? null,
        });
      }
    }
  } catch {
    // no trigger store in this server → nothing degraded to report
  }
  const grantStore = getGrantStore();
  const allGrants = grantStore ? grantStore.list() : [];
  const activeGrants = allGrants.filter((grant) => grant.revokedAt === null && grant.supersededBy === null);
  const staleGrants = activeGrants
    .filter((grant) => grant.reconfirmPending === true)
    .map((grant) => ({ id: grant.id, toolName: grant.toolName, scope: grant.scope, match: grant.match }));

  let searchReadOnly;
  try {
    // Read-only probe of the index's schema version — PRAGMA user_version
    // only, nothing applied, nothing written. A file that cannot be probed
    // (no sqlite, no index yet) simply leaves the field out: absent is the
    // honest form of "nothing to report", a guessed status is not.
    if (fs.existsSync(path.join(dataDir, 'search.db'))) {
      const { available, DatabaseSync } = await getSqlite(importSqlite);
      if (available) {
        const db = new DatabaseSync(path.join(dataDir, 'search.db'));
        try {
          const version = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
          if (version > SCHEMA_VERSION) searchReadOnly = { reason: FUTURE_SCHEMA_REASON };
        } finally {
          db.close();
        }
      }
    }
  } catch {
    searchReadOnly = undefined;
  }

  // The last few finished approvals — the store's history, untouched.
  let history = [];
  if (approvalStore) {
    const finished = await approvalStore.listHistory({ limit: 4 });
    history = finished.map((entry) => {
      const endedAt = entry.decidedAt ?? entry.lapsedAt ?? entry.cancelledAt ?? entry.expiredAt ?? null;
      return {
        id: entry.requestId,
        chatId: entry.chatId,
        toolName: entry.toolName,
        displayName: entry.displayName,
        inputPreview: entry.inputPreview ?? null,
        source: entry.source ?? null,
        requestedAt: entry.requestedAt,
        status: entry.status,
        decision: entry.decision ?? null,
        decidedAt: entry.decidedAt ?? null,
        decidedVia: entry.decidedVia ?? null,
        waitMs: endedAt !== null ? endedAt - (entry.requestedAt ?? 0) : null,
      };
    });
  }

  sendJson(res, 200, {
    since,
    running,
    pending,
    overnight: {
      totals,
      byMission: [...groups.values()],
    },
    budget,
    attention: {
      degradedTriggers,
      staleGrants,
      grantsActive: activeGrants.length,
      ...(searchReadOnly !== undefined ? { searchReadOnly } : {}),
    },
    history,
    grants: activeGrants.map((grant) => ({
      id: grant.id,
      toolName: grant.toolName,
      scope: grant.scope,
      match: grant.match,
      useCount: grant.useCount ?? 0,
      lastUsedAt: grant.lastUsedAt ?? null,
    })),
  });
}

// ---------------------------------------------------------------------------
// Standing grants (P6a) — GET /api/grants, POST /api/grants, DELETE /api/grants/<id>
// ---------------------------------------------------------------------------

/** GET /api/grants — every grant, revoked and superseded included (a list that hid withdrawals would lie about the past), plus the active count for #/setup. */
function handleGrantsList(res, grantStore) {
  if (!grantStore) {
    sendJson(res, 503, { error: 'grant store not available' });
    return;
  }
  sendJson(res, 200, { grants: grantStore.list(), activeCount: grantStore.countActive() });
}

/**
 * POST /api/grants — mints a standing grant from a JUST-answered question.
 * Body: {approvalId, nonce} — nothing else. There is deliberately no
 * `match` and no `scope` parameter: match is 'exact' in this phase, and the
 * scope is derived server-side as the NARROWEST thing the question's own
 * chat belongs to (its mission). Minting rules, each refusal honest:
 *   - the nonce must be the unconsumed one decide() stamped on an ALLOWED,
 *     THIS-process-owned, just-decided approval (replay, a lapsed/cancelled
 *     entry, a foreign instance, a deny, a truncated input → 409)
 *   - the chat must belong to a mission — scope 'global' is not mintable in
 *     this phase (→ 409); a mission chat mints at most mission:<id>, never
 *     anything broader
 *   - minting an exact twin supersedes the older grant (same scope, tool,
 *     form): one question, one grant
 */
async function handleGrantMint(req, res, { approvalStore, grantStore, getChats, getMissions, dataDir }) {
  if (!grantStore || !approvalStore) {
    sendJson(res, 503, { error: 'grant store not available' });
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  const approvalId = body.data?.approvalId;
  const nonce = body.data?.nonce;
  if (typeof approvalId !== 'string' || approvalId.length === 0 || approvalId.includes('/') || approvalId.includes('\\')) {
    sendJson(res, 400, { error: 'approvalId is required' });
    return;
  }
  if (typeof nonce !== 'string' || nonce.length === 0) {
    sendJson(res, 400, { error: 'nonce is required' });
    return;
  }
  // P6b: WHICH grant to mint from this intent, and how the request is
  // staged. 'exact' (default, P6a) mints directly. 'shape' goes through the
  // preview: the server derives the pattern and its concrete examples, the
  // dialog MUST have shown them, and the real mint carries confirm:true —
  // server-enforced, not a UI courtesy.
  const grantMatchKind = body.data?.match === 'shape' ? 'shape' : 'exact';
  const preview = body.data?.preview === true;
  const confirm = body.data?.confirm === true;
  if (body.data?.match !== undefined && body.data?.match !== 'exact' && body.data?.match !== 'shape') {
    sendJson(res, 400, { error: "match must be 'exact' or 'shape'" });
    return;
  }
  const ro = grantStore.isReadOnly();
  if (ro.readOnly) {
    sendJson(res, 409, { error: `grants were written by a newer kaprek version (schema version ${ro.version}); this process opens the store READ-ONLY and cannot mint` });
    return;
  }

  let intent;
  try {
    // The preview PEEKS (the nonce survives so the confirmed mint can redeem
    // it); the real mint consumes it.
    intent = preview ? await approvalStore.peekGrantIntent(approvalId, nonce) : await approvalStore.consumeGrantIntent(approvalId, nonce);
  } catch (err) {
    if (err.already === 'unknown') {
      sendJson(res, 404, { error: err.message });
    } else {
      sendJson(res, 409, { error: err.message, ...(err.already ? { already: err.already } : {}) });
    }
    return;
  }

  const scope = grantScopeForChat(getChats, intent.chatId);
  if (!scope) {
    sendJson(res, 409, {
      error: 'this question was asked outside any mission; a standing grant needs a mission scope, and "always, everywhere" is not mintable in this phase',
      already: 'no-mission',
    });
    return;
  }
  const missionId = scope.slice('mission:'.length);

  const policy = loadPolicyFailOpen(dataDir);
  let missionPosture = null;
  try {
    missionPosture = getMissions().get(missionId)?.posture ?? null;
  } catch {
    missionPosture = null;
  }

  // P6b — the shape preview: the rendered pattern sentence and the mandatory
  // concrete examples (two the pattern WOULD cover, one it would NOT), plus
  // the fingerprint this grant would be bound to. Nothing is stored; the
  // nonce is still live for the confirming mint.
  if (grantMatchKind === 'shape' && preview) {
    if (!intent.pattern) {
      sendJson(res, 409, {
        error:
          'this input cannot be safely generalised into a pattern (only a single command or a single path under the mission cwd is derivable); nothing to preview',
        already: 'not-derivable',
      });
      return;
    }
    let missionCwd = null;
    try {
      missionCwd = getMissions().get(missionId)?.cwd ?? null;
    } catch {
      missionCwd = null;
    }
    sendJson(res, 200, {
      ok: true,
      preview: {
        match: 'shape',
        toolName: intent.toolName,
        pattern: intent.pattern,
        sentence: describePattern(intent.pattern, missionCwd ?? dataDir),
        examples: shapeExamples(intent.pattern, missionCwd ?? dataDir),
        fingerprint: {
          posture: effectivePosture({ global: policy.posture, mission: missionPosture }),
          hardDenialsHash: hardDenialsHashOf(policy),
          missionId,
          derivationVersion: DERIVATION_VERSION,
        },
      },
    });
    return;
  }

  // A shape mint WITHOUT the shown-examples confirmation is refused before
  // anything else happens — even a valid nonce cannot save an invisible
  // generalisation. Server-enforced (the check lives here, not in the UI).
  if (grantMatchKind === 'shape') {
    if (!confirm) {
      sendJson(res, 409, {
        error: 'a shape grant may only be saved after the mint preview (pattern sentence and examples) was shown and confirmed',
        already: 'examples-not-shown',
      });
      return;
    }
    if (!intent.pattern) {
      sendJson(res, 409, {
        error: 'this input cannot be safely generalised into a pattern; only exact grants are possible for it',
        already: 'not-derivable',
      });
      return;
    }
  }

  const postureAtGrant = effectivePosture({ global: policy.posture, mission: missionPosture });
  const grant = grantStore.mint({
    scope,
    toolName: intent.toolName,
    inputHash: intent.inputHash,
    match: grantMatchKind,
    pattern: grantMatchKind === 'shape' ? intent.pattern : null,
    derivationVersion: grantMatchKind === 'shape' ? DERIVATION_VERSION : null,
    postureAtGrant,
    hardDenialsHash: hardDenialsHashOf(policy),
    missionId,
    createdFromApprovalId: approvalId,
  });
  sendJson(res, 200, { ok: true, grant });
}

/** DELETE /api/grants/<id> — revocation is an EVENT: the record stays in grants.jsonl, marked revoked. Idempotent. */
function handleGrantRevoke(res, grantStore, id) {
  if (!grantStore) {
    sendJson(res, 503, { error: 'grant store not available' });
    return;
  }
  if (typeof id !== 'string' || id.length === 0 || id.includes('/') || id.includes('\\')) {
    sendJson(res, 400, { error: 'invalid grant id' });
    return;
  }
  const ro = grantStore.isReadOnly();
  if (ro.readOnly) {
    sendJson(res, 409, { error: `grants were written by a newer kaprek version (schema version ${ro.version}); this process opens the store READ-ONLY and cannot revoke` });
    return;
  }
  const result = grantStore.revoke(id, 'revoked-by-user');
  if (!result.ok) {
    sendJson(res, 404, { error: 'unknown grant' });
    return;
  }
  sendJson(res, 200, { ok: true, ...(result.already ? { already: true } : {}), grant: result.grant });
}

/**
 * POST /api/chat/turn — runs one chat turn and streams it back as SSE.
 *
 * The chat is resolved (created if `chatId` is omitted, looked up if given)
 * BEFORE any SSE bytes are written, so a 400/404 can still be a normal JSON
 * response. Once resolved, its id is sent as a `{type:'chat-id'}` bootstrap
 * frame ahead of the harness events — this is NOT one of adapter.mjs's
 * NormalizedEvent types, it's a protocol addition of this route: a brand new
 * chat's id is otherwise only known once the whole turn finishes (runTurn()
 * only returns it at the very end), which would be too late for the client
 * to ever call POST /api/chat/<id>/cancel on it mid-turn.
 *
 * cwd is <dataDir>/workspace, not the server process's own cwd: the agent
 * must not read/write wherever `kaprek` happened to be launched from, and a
 * dedicated directory under dataDir keeps every chat's file edits inside the
 * same place the chat's own transcript already lives.
 *
 * One turn per chat at a time: a chat with an entry in chatAbortControllers
 * already has a turn in flight, so a second POST for the SAME chatId is
 * rejected with a plain 409 JSON response (no SSE stream opened at all) —
 * two turns racing on one chat would otherwise both resume the CLI from the
 * same cliSessionId and interleave their events in the chat store. The busy
 * check and the controller registration below run with no `await` between
 * them (chats.get()/createChat()/mkdirSync() are all synchronous), so two
 * concurrent requests for the same chatId can never both pass the check.
 */
/** Maps a mission-store error to an HTTP status, or null for a non-mission error. */
function missionErrorStatus(err) {
  if (err instanceof MissionNotFoundError) return 404;
  if (
    err instanceof MissionInvalidTitleError ||
    err instanceof MissionInvalidStatusError ||
    err instanceof InvalidCwdError ||
    err instanceof InvalidGoalError ||
    err instanceof InvalidPostureError ||
    err instanceof MissionInvalidBudgetError ||
    err instanceof InvalidLinkError
  ) {
    return 400;
  }
  return null;
}

/**
 * The P0.5 read-only gate, observed from the outside. openMemory() refuses
 * writes once a newer kaprek's events.jsonl has been seen, but it does not
 * say so; this reads the same field the store's gate reads (the highest
 * schemaVersion on the log) so the mission-memory view can label itself
 * read-only without poking at the store's internals. Missing file: not
 * read-only, just empty.
 */
function memoryStoreReadOnly(dataDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dataDir, 'memory', 'events.jsonl'), 'utf8');
  } catch {
    return false;
  }
  let max = 1;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const event = JSON.parse(line);
      if (typeof event?.schemaVersion === 'number' && event.schemaVersion > max) max = event.schemaVersion;
    } catch {
      // One unreadable line never turns a store read-only by itself.
    }
  }
  return max > 1;
}

/**
 * Everything this mission can read, as one view: the scope chain
 * mission:<id> → project:<label> → person:<label> walked with the store's
 * own visibility rule (visibleScopes — upwards only, fail-closed), the
 * entries per scope, stale flags by the existing 90-day rule, and the
 * read-only bit. Read-only over the store's read API (list()); no new data
 * model, no write path.
 */
function missionMemoryView({ dataDir, mission }) {
  const memory = openMemory(dataDir);
  const missionScopeId = `mission:${mission.id}`;
  const visible = visibleScopes(missionScopeId, memory.scopes());
  const visibleSet = new Set(visible);

  const entries = memory
    .list()
    .filter((fact) => visibleSet.has(fact.scopeId) && !fact.forgotten)
    .map((fact) => ({
      id: fact.id,
      scope: fact.scopeId,
      scopeKind: parseScopeId(fact.scopeId).kind,
      kind: fact.kind,
      text: fact.text,
      origin: fact.origin,
      confidence: fact.confidence,
      firstSeenAt: fact.createdAt,
      // P4b will make lastVerifiedAt nullable (unconfirmed imports); the
      // fallback keeps the sort and the card honest until then.
      lastVerifiedAt: fact.lastVerifiedAt ?? fact.createdAt,
      stale: fact.stale,
      ageMs: fact.ageMs,
      confirmations: fact.confirmations,
      origins: fact.origins,
    }))
    // Oldest-verified first, stale entries ahead of everything: "what do we
    // still believe" is answered top-down.
    .sort((a, b) => (b.stale ? 1 : 0) - (a.stale ? 1 : 0) || a.lastVerifiedAt.localeCompare(b.lastVerifiedAt));

  // The five most recently WRITTEN — what kaprek learned last, which is a
  // different question from the stale-first order above.
  const recent = [...entries].sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt) || b.id.localeCompare(a.id)).slice(0, 5);

  const counts = {};
  for (const entry of entries) counts[entry.scopeKind] = (counts[entry.scopeKind] ?? 0) + 1;

  return { missionId: mission.id, scopeId: missionScopeId, visibleScopes: visible, counts, entries, recent, readOnly: memoryStoreReadOnly(dataDir) };
}

/**
 * Mission routes, mounted at /api/missions/*. A mission is the central
 * object of Zielbild M0: a goal plus an optional working directory and
 * links to the chats and board tasks carrying the work. `getMissions()` is
 * a lazy singleton like `getBoard()` — the mission store is only ever
 * written through these routes, so one cached projection stays truthful.
 */
/**
 * Where THIS chat's guided plan lives.
 *
 * Two rules, both learned from the first live run:
 *   1. A chat that already has a plan keeps writing to it. A second guided
 *      turn should deepen the plan, not start a rival copy of it.
 *   2. The name comes from the chat's FIRST message, not the current one.
 *      Answering a quiz produces "My answers: ..." as the prompt, which
 *      named a real file
 *      `2026-08-02-my-answers-womit-soll-der-zaehler-laufen-node-js-...md`.
 *      A chat has one topic; it is the one it opened with.
 */
function guidedPlanPath({ getPlans, chats, chatId, cwd, dataDir, text }) {
  if (chatId) {
    try {
      const existing = getPlans().list({ chatId })[0];
      if (existing) return existing.path;
    } catch {
      // No plan store yet, or it could not be read — fall through to a fresh path.
    }
  }

  let topic = text;
  if (chatId) {
    try {
      const first = chats.events(chatId).find((event) => event.kind === 'user');
      if (first?.text) topic = first.text;
    } catch {
      // An unreadable chat log just means the current prompt names the file.
    }
  }
  return planPathFor({ cwd, dataDir, topic, ts: new Date().toISOString() });
}

/**
 * Asks the council about a plan a turn just wrote, if the level says so.
 *
 * Rule 4 of the automatic council lives here: only a turn that ACTUALLY
 * produced a plan gets one. A guided turn that ignored its instructions has
 * nothing to review, and two CLIs reading an empty package is the most
 * expensive kind of nothing.
 *
 * Never throws: an automatic second opinion failing to start must not turn a
 * finished turn into a broken one.
 */
function startCouncilForPlan({ getCouncil, chats, chatId, cwd, dataDir, result }) {
  const plan = result?.guided?.plan;
  // No plan: this is the 'turn' moment, which only the `always` level acts
  // on. It was defined from the start and had no caller, so the level did
  // nothing however it was set — a setting that silently means "off" is
  // worse than one that is not offered.
  if (!plan?.path) return startCouncilForTurn({ getCouncil, chats, chatId, cwd, dataDir });
  try {
    let goal = null;
    try {
      goal = chats.events(chatId).find((event) => event.kind === 'user')?.text?.slice(0, 300) ?? null;
    } catch {
      // The plan itself is enough of a package; the goal is context, not a requirement.
    }
    return getCouncil().maybeConsult({
      chatId,
      moment: 'plan',
      question: planQuestion({ planPath: plan.path, goal }),
      planPath: plan.path,
      // Peers read from where the plan is, so a mission plan is reviewed
      // with the project it belongs to in reach.
      cwd: cwd ?? dataDir,
    });
  } catch (err) {
    console.warn(`council: could not start a consultation for ${plan.path} (${err.message})`);
    return null;
  }
}

/**
 * Memory routes: /api/memory (recall + remember), /api/memory/scopes,
 * /api/memory/<id>/verify, DELETE /api/memory/<id>.
 *
 * Reading REQUIRES a scope. There is no "everything" view on purpose — a
 * route that returned every memory regardless of scope would undo the one
 * property M3 exists to have, and it would do it from the outside where no
 * scope check applies.
 */
async function handleMemoryRoutes(req, res, segments, url, { dataDir }) {
  const memory = openMemory(dataDir);

  // /api/memory/proposals — rules kaprek noticed and wrote down, waiting for
  // a person. Nothing here affects a turn until it is accepted.
  if (segments[2] === 'proposals') {
    const policy = openPolicy(dataDir);
    if (segments.length === 3 && req.method === 'GET') {
      sendJson(res, 200, { proposals: policy.list({ status: url.searchParams.get('status') }) });
      return;
    }
    if (segments.length === 4 && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { error: body.error });
        return;
      }
      try {
        sendJson(res, 200, { proposal: policy.decide(segments[3], body.data?.status, body.data?.reason ?? null) });
      } catch (err) {
        if (err instanceof ProposalNotFoundError) sendJson(res, 404, { error: err.message });
        else sendJson(res, 400, { error: err.message });
      }
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  if (segments.length === 3 && segments[2] === 'scopes') {
    if (req.method === 'GET') {
      sendJson(res, 200, { scopes: memory.scopes() });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { error: body.error });
        return;
      }
      try {
        sendJson(res, 201, { scope: memory.addScope({ id: body.data?.id, parent: body.data?.parent ?? null }) });
      } catch (err) {
        if (err instanceof InvalidScopeError) sendJson(res, 400, { error: err.message, field: err.field });
        else throw err;
      }
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  if (segments.length === 4 && segments[3] === 'verify') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    try {
      sendJson(res, 200, { memory: memory.verify(segments[2]) });
    } catch (err) {
      if (err instanceof MemoryNotFoundError) sendJson(res, 404, { error: err.message });
      else throw err;
    }
    return;
  }

  if (segments.length === 3) {
    if (req.method !== 'DELETE') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req).catch(() => ({ ok: true, data: {} }));
    try {
      sendJson(res, 200, { memory: memory.forget(segments[2], body.data?.reason ?? null) });
    } catch (err) {
      if (err instanceof MemoryNotFoundError) sendJson(res, 404, { error: err.message });
      else throw err;
    }
    return;
  }

  if (segments.length === 2 && req.method === 'GET') {
    const scopeId = url.searchParams.get('scopeId');
    if (!scopeId) {
      sendJson(res, 400, { error: 'scopeId is required — memory is always read from somewhere' });
      return;
    }
    sendJson(res, 200, {
      memories: memory.recall({
        scopeId,
        query: url.searchParams.get('q') ?? '',
        includeEvidence: url.searchParams.get('evidence') === '1',
        includeForgotten: url.searchParams.get('forgotten') === '1',
      }),
    });
    return;
  }

  if (segments.length === 2 && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    try {
      sendJson(res, 201, {
        memory: memory.remember({
          scopeId: body.data?.scopeId,
          text: body.data?.text,
          kind: body.data?.kind ?? 'fact',
          origin: body.data?.origin ?? 'person',
          // P4b: a hand-written entry has no thread and no file behind it —
          // sourceKind 'manual' says so on the record.
          sourceKind: 'manual',
          ...(typeof body.data?.confidence === 'number' ? { confidence: body.data.confidence } : {}),
        }),
      });
    } catch (err) {
      if (err instanceof InvalidMemoryError) sendJson(res, 400, { error: err.message, field: err.field });
      else throw err;
    }
    return;
  }

  sendJson(res, 405, { error: 'method not allowed' });
}

/**
 * The 'turn' moment: after an ordinary turn, for whoever set the level to
 * `always`.
 *
 * The question is built from the exchange that just happened, because that
 * is all there is at this moment — no plan, no stated decision. Which is
 * also why only `always` acts on it: this is the expensive, indiscriminate
 * end of the setting, and it should behave like it says.
 */
function startCouncilForTurn({ getCouncil, chats, chatId, cwd, dataDir }) {
  try {
    const events = chats.events(chatId);
    const lastUser = [...events].reverse().find((event) => event.kind === 'user')?.text;
    const lastAssistant = [...events].reverse().find((event) => event.kind === 'assistant')?.text;
    if (!lastUser) return null;
    return getCouncil().maybeConsult({
      chatId,
      moment: 'turn',
      question: `Someone asked: ${lastUser.slice(0, 800)}\n\nThe answer was: ${(lastAssistant ?? '(nothing)').slice(0, 1500)}\n\nIs that right, and is anything important missing?`,
      cwd: cwd ?? dataDir,
    });
  } catch {
    // A second opinion failing to start must never turn a finished turn into
    // a broken one.
    return null;
  }
}

/**
 * Council routes: /api/council (the setup) and /api/council/consult (ask).
 *
 * GET answers with the saved setup AND a suggestion built from what is
 * installed, so a fresh install has something to accept rather than a form
 * to fill in from nothing.
 */
async function handleCouncilRoutes(req, res, segments, url, { dataDir, engineRegistry, getMissions, getConsultations }) {
  const peers = availablePeerIds({ engineIds: engineRegistry.listEngines().map((engine) => engine.id) });

  if (segments.length === 2) {
    if (req.method === 'GET') {
      const saved = readCouncil(dataDir);
      const assignment = saved.configured ? saved.assignment : suggestAssignment(peers);
      sendJson(res, 200, {
        council: {
          ...saved,
          level: saved.configured ? saved.level : DEFAULT_LEVEL,
          assignment,
          suggested: !saved.configured,
          status: councilStatus(assignment),
        },
        available: peers,
        levels: COUNCIL_LEVELS,
        roles: COUNCIL_ROLES,
      });
      return;
    }
    if (req.method === 'PUT') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { error: body.error });
        return;
      }
      try {
        const saved = writeCouncil(dataDir, { level: body.data?.level, assignment: body.data?.assignment }, peers);
        sendJson(res, 200, { council: { ...saved, suggested: false, status: councilStatus(saved.assignment) } });
      } catch (err) {
        if (err instanceof InvalidCouncilError) sendJson(res, 400, { error: err.message, errors: err.errors });
        else throw err;
      }
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  // /api/council/consultations — what the automatic council has produced.
  // Read-only: consultations are started by a turn or by the button, never
  // by asking for the list.
  if (segments[2] === 'consultations') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const store = getConsultations();
    if (segments.length === 4) {
      try {
        sendJson(res, 200, { consultation: store.get(segments[3]) });
      } catch (err) {
        if (err instanceof ConsultationNotFoundError) sendJson(res, 404, { error: err.message });
        else throw err;
      }
      return;
    }
    const chatId = url.searchParams.get('chatId');
    sendJson(res, 200, { consultations: store.list({ chatId: chatId && chatId.trim() !== '' ? chatId : null }) });
    return;
  }

  // /api/council/consult — the button. Works at every level, including off.
  if (segments.length === 3 && segments[2] === 'consult') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const question = body.data?.question;
    if (typeof question !== 'string' || question.trim() === '') {
      sendJson(res, 400, { error: 'question must be a non-empty string' });
      return;
    }

    const saved = readCouncil(dataDir);
    const assignment = saved.configured ? saved.assignment : suggestAssignment(peers);
    const status = councilStatus(assignment);
    if (!status.possible) {
      // Not an error: "there is nobody to ask" is a real answer, and a far
      // better one than a model reviewing itself.
      sendJson(res, 200, { consultation: { empty: true, consensus: false, agreed: [], dissenting: [], unreachable: [], reason: status.reason } });
      return;
    }

    // The mission's own directory when the caller names one — not for the
    // peer to stand in (peers get an empty scratch dir since 0.9.0), but as
    // the root the requested files must live under and resolve against.
    // No mission, no root: the dataDir holds every chat transcript and the
    // memory log, and "review this question" must never be the request that
    // ships those to another vendor (Codex' review of b723bc6). A file
    // asked for without a mission comes back as a refusal the peer sees.
    let cwd = null;
    if (typeof body.data?.missionId === 'string') {
      try {
        cwd = getMissions().get(body.data.missionId).cwd ?? null;
      } catch {
        // An unknown mission reads as "no mission": no root to read from.
      }
    }

    // This request body is reachable by anyone holding an instance token, so
    // `files` used to be a read-any-path-on-disk primitive one hop removed —
    // the peer did the reading. Snapshotting bounds it to the mission tree,
    // strips secrets, and refuses the files that hold them outright.
    const { snapshots, refused } = snapshotFiles(Array.isArray(body.data?.files) ? body.data.files.filter((f) => typeof f === 'string') : [], {
      cwd: cwd ?? dataDir,
      roots: cwd ? [cwd] : [],
    });

    const consultation = await consultPeers({
      peers: status.peers,
      askPeer: makeAskPeer({ timeoutMs: PEER_TURN_TIMEOUT_MS, dataDir }),
      question,
      snapshots,
      refused,
      constraints: Array.isArray(body.data?.constraints) ? body.data.constraints.filter((c) => typeof c === 'string') : [],
      tried: Array.isArray(body.data?.tried) ? body.data.tried.filter((t) => typeof t === 'string') : [],
    });
    // The full prompt and each peer's raw text are dropped from the response:
    // the caller needs the verdicts, and the raw answers can be long enough
    // to bury them.
    sendJson(res, 200, {
      consultation: {
        consensus: consultation.consensus,
        empty: consultation.empty,
        agreed: consultation.agreed,
        dissenting: consultation.dissenting,
        unreachable: consultation.unreachable,
        answers: consultation.answers.map(({ peerId, verdict, summary, risks, error }) => ({ peerId, verdict, summary, risks, error })),
      },
    });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

/**
 * Plan routes: /api/plans, /api/plans/<id>, /api/plans/<id>/step.
 *
 * A plan is a markdown file somewhere on the disk that kaprek knows the
 * absolute path of. These routes are what turn that into something a person
 * can click — the whole point of the feature (Klaus: "Hier muss man immer
 * erst den Ordner öffnen und selber durchklicken, weil du niemals absolute
 * Pfade mit schickst").
 *
 * Every error the store raises maps to a status rather than a 500: a plan
 * outside the allowed roots is 403 and says so, a file that is gone is 410,
 * and a step that no longer exists is 409 (the file changed underneath the
 * open page, which is a real thing to tell the user about).
 */
async function handlePlanRoutes(req, res, segments, { getPlans }) {
  const plans = getPlans();

  const fail = (err) => {
    if (err instanceof PlanNotFoundError) return sendJson(res, 404, { error: 'plan not found' });
    if (err instanceof PlanOutsideRootError) return sendJson(res, 403, { error: 'that path is outside every directory kaprek may touch' });
    if (err instanceof PlanFileMissingError) return sendJson(res, 410, { error: 'the plan file is gone' });
    if (err instanceof RangeError) return sendJson(res, 409, { error: 'that step no longer exists — the file changed' });
    throw err;
  };

  // /api/plans
  if (segments.length === 2) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const missionId = url.searchParams.get('missionId');
    const chatId = url.searchParams.get('chatId');
    sendJson(res, 200, {
      plans: plans.list({ ...(missionId ? { missionId } : {}), ...(chatId ? { chatId } : {}) }),
    });
    return;
  }

  // /api/plans/<id>
  if (segments.length === 3) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    try {
      sendJson(res, 200, { plan: plans.read(segments[2]) });
    } catch (err) {
      fail(err);
    }
    return;
  }

  // /api/plans/<id>/step
  if (segments.length === 4 && segments[3] === 'step') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const { index, done } = body.data ?? {};
    if (!Number.isInteger(index) || index < 0) {
      sendJson(res, 400, { error: 'index must be a non-negative integer' });
      return;
    }
    if (typeof done !== 'boolean') {
      sendJson(res, 400, { error: 'done must be a boolean' });
      return;
    }
    try {
      sendJson(res, 200, { plan: plans.setStep(segments[2], index, done) });
    } catch (err) {
      fail(err);
    }
    return;
  }

  // /api/plans/<id>/status — 'done' is gated on a clean convergence check.
  // An override passes the gate and is recorded with the name given; the
  // answer to a refused 'done' is 409 with the reason, so the page can offer
  // the check (or the override) instead of a generic error.
  if (segments.length === 4 && segments[3] === 'status') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const { status, override } = body.data ?? {};
    if (!PLAN_STATUSES.includes(status)) {
      sendJson(res, 400, { error: `invalid status (${PLAN_STATUSES.join(' | ')})` });
      return;
    }
    if (override !== undefined && (typeof override !== 'object' || override === null || typeof override.by !== 'string' || override.by.trim() === '')) {
      sendJson(res, 400, { error: 'override must be {by: <who decided>}' });
      return;
    }
    try {
      sendJson(res, 200, { plan: plans.setStatus(segments[2], status, override ? { override } : {}) });
    } catch (err) {
      if (err instanceof PlanNotConvergedError) {
        sendJson(res, 409, { error: err.message, notConverged: true, converge: err.converge });
        return;
      }
      fail(err);
    }
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

async function handleMissionRoutes(req, res, segments, { getMissions, getChats, getBoard, getApprovalStore, dataDir }) {
  const missions = getMissions();

  // /api/missions
  if (segments.length === 2) {
    if (req.method === 'GET') {
      const pending = await getApprovalStore().listPending();
      const list = missions.list().map((mission) => ({
        ...mission,
        pendingApprovals: pending.filter((entry) => entry.chatId && mission.chats.includes(entry.chatId)).length,
      }));
      sendJson(res, 200, { missions: list });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { error: body.error });
        return;
      }
      const { title, goal = null, cwd = null, preset = null, posture = null, budgetUsd = null } = body.data ?? {};
      // Existence is a route concern, shape is a store concern: the store
      // validates "absolute path", but only this process can ask the disk.
      // Checked BEFORE create() so a mission with a dead cwd never enters
      // the log (fail-closed).
      if (cwd !== null) {
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
          sendJson(res, 400, { error: 'cwd must be an absolute path' });
          return;
        }
        let stat = null;
        try {
          stat = fs.statSync(cwd);
        } catch {
          stat = null;
        }
        if (!stat || !stat.isDirectory()) {
          sendJson(res, 400, { error: 'cwd does not exist or is not a directory' });
          return;
        }
      }
      try {
        const mission = missions.create({ title, goal, cwd, preset, posture, budgetUsd });
        sendJson(res, 201, { mission });
      } catch (err) {
        const status = missionErrorStatus(err);
        if (status === null) throw err;
        sendJson(res, status, { error: err.message });
      }
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  // /api/missions/<id>
  if (segments.length === 3) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    let mission;
    try {
      mission = missions.get(segments[2]);
    } catch (err) {
      const status = missionErrorStatus(err);
      if (status === null) throw err;
      sendJson(res, status, { error: err.message });
      return;
    }
    // A chat belongs to the detail view if the chat itself claims the
    // mission (createChat missionId) OR the mission links it (link route) —
    // the union, so neither path leaves an orphan invisible.
    const chats = getChats()
      .list()
      .filter((chat) => chat.missionId === mission.id || mission.chats.includes(chat.id));
    const tasks = getBoard()
      .list()
      .filter((task) => mission.tasks.includes(task.id));
    const pendingApprovals = (await getApprovalStore().listPending())
      .filter((entry) => entry.chatId && chats.some((chat) => chat.id === entry.chatId));
    // The daily-budget view: the mission's own figure, the policy
    // ceiling it tightens, the effective minimum, today's stand — and, when
    // no budget applies at all, nulls instead of a fake limit.
    const policyForBudget = loadPolicyFailOpen(dataDir);
    const budgetVerdict = dailyBudgetCheck({ dataDir, policy: policyForBudget, mission, chatList: chats, missions: missions.list() });
    const budget = {
      missionBudgetUsd: mission.budgetUsd ?? null,
      policyDefaultUsd: policyForBudget.budget?.defaultDailyUsd ?? null,
      effectiveUsd: budgetVerdict.applies ? budgetVerdict.budgetUsd : null,
      spentKnownUsd: budgetVerdict.applies ? budgetVerdict.knownUsd : null,
      unknownRuns: budgetVerdict.applies ? budgetVerdict.unknownRuns : null,
      graceToday: budgetVerdict.applies ? budgetVerdict.grace : false,
    };
    sendJson(res, 200, { mission, chats, tasks, pendingApprovals, budget });
    return;
  }

  // /api/missions/<id>/memory — everything this mission can read, one view.
  // Strictly a read: forgetting and verifying stay on /api/memory/<id>, so
  // there is exactly one write path into the store.
  if (segments.length === 4 && segments[3] === 'memory') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    let mission;
    try {
      mission = missions.get(segments[2]);
    } catch (err) {
      const status = missionErrorStatus(err);
      if (status === null) throw err;
      sendJson(res, status, { error: err.message });
      return;
    }
    sendJson(res, 200, missionMemoryView({ dataDir, mission }));
    return;
  }

  // /api/missions/<id>/digest?since=&until= — the P8 morning digest: built
  // from runs.jsonl and the open deferred questions, served as Markdown,
  // and stored under the mission's digests/ directory (overwrite, no
  // revisions). Numbers only — no engine call anywhere behind this route.
  if (segments.length === 4 && segments[3] === 'digest') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    let mission;
    try {
      mission = missions.get(segments[2]);
    } catch (err) {
      const status = missionErrorStatus(err);
      if (status === null) throw err;
      sendJson(res, status, { error: err.message });
      return;
    }
    // Same chat-union rule as the detail route: a run or a question belongs
    // to this mission when its chat is linked to it or claims it.
    const chatIds = new Set(mission.chats ?? []);
    try {
      for (const chat of getChats().list()) if (chat.missionId === mission.id) chatIds.add(chat.id);
    } catch {
      // Linked chats alone still bound the digest correctly.
    }
    const pendingQuestions = (await getApprovalStore().listPending()).filter(
      (entry) => entry.mode === 'deferred' && entry.chatId != null && chatIds.has(entry.chatId),
    );
    // The budget line: only for a mission with an effective
    // budget; the spend itself is rendered from the same window runs the
    // rest of the document uses. graceToday is the CURRENT grace state.
    const policyForDigestBudget = loadPolicyFailOpen(dataDir);
    const digestBudgetVerdict = dailyBudgetCheck({
      dataDir,
      policy: policyForDigestBudget,
      mission,
      chatList: getChats().list(),
      missions: missions.list(),
    });
    let built;
    try {
      built = buildDigest({
        dataDir,
        mission,
        chatIds,
        pendingQuestions,
        since: url.searchParams.get('since'),
        until: url.searchParams.get('until'),
        budget: digestBudgetVerdict.applies ? { budgetUsd: digestBudgetVerdict.budgetUsd, graceToday: digestBudgetVerdict.grace } : null,
      });
    } catch (err) {
      // A bad since/until is the caller's error, not a server fault.
      sendJson(res, 400, { error: err.message });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    res.end(built.markdown);
    return;
  }

  // /api/missions/<id>/digests — the digest files already on disk, newest first.
  if (segments.length === 4 && segments[3] === 'digests') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    try {
      missions.get(segments[2]);
    } catch (err) {
      const status = missionErrorStatus(err);
      if (status === null) throw err;
      sendJson(res, status, { error: err.message });
      return;
    }
    sendJson(res, 200, { digests: listDigests(dataDir, segments[2]) });
    return;
  }

  // /api/missions/<id>/status | /api/missions/<id>/link | /api/missions/<id>/posture | /api/missions/<id>/budget
  if (segments.length === 4 && (segments[3] === 'status' || segments[3] === 'link' || segments[3] === 'posture' || segments[3] === 'budget')) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    try {
      if (segments[3] === 'status') {
        const status = body.data?.status;
        const missionBefore = status === 'archived' ? missions.get(segments[2]) : null;
        sendJson(res, 200, { mission: missions.setStatus(segments[2], status) });
        // P1 cascade, over the store's own id list: archiving a mission
        // withdraws its open questions — the ones whose chat belongs to THIS
        // mission (its linked chats, union with chats claiming it, same rule
        // the detail view above uses). No scan across all chats: the store
        // names the pending ids, the mission only narrows them.
        if (missionBefore) {
          const chatIds = new Set(missionBefore.chats ?? []);
          try {
            for (const chat of getChats().list()) if (chat.missionId === missionBefore.id) chatIds.add(chat.id);
          } catch {
            // Linked chats alone still bound the cascade correctly.
          }
          getApprovalStore()
            .cancelOpen({ reason: 'mission-archived', match: (entry) => entry.chatId !== null && chatIds.has(entry.chatId) })
            .catch(() => {});
        }
        return;
      }
      // The mission's own posture ceiling (null clears it). Only ever
      // tightens the global one in effect — see policy/guards.mjs.
      if (segments[3] === 'posture') {
        const posture = body.data?.posture ?? null;
        if (posture !== null && !POSTURES.includes(posture)) {
          sendJson(res, 400, { error: `invalid posture (${POSTURES.join(' | ')} | null)` });
          return;
        }
        sendJson(res, 200, { mission: missions.update(segments[2], { posture }) });
        return;
      }
      // The mission's own daily budget in USD (null clears it). Same
      // semantics as the posture dial: under a policy default it only ever
      // tightens the ceiling in effect — a number above the default changes
      // nothing, and the min() in budget.mjs is where that lives.
      if (segments[3] === 'budget') {
        const budgetUsd = body.data?.budgetUsd ?? null;
        if (budgetUsd !== null && (typeof budgetUsd !== 'number' || !Number.isFinite(budgetUsd) || budgetUsd < 0)) {
          sendJson(res, 400, { error: 'budgetUsd must be null or a finite number >= 0' });
          return;
        }
        sendJson(res, 200, { mission: missions.update(segments[2], { budgetUsd }) });
        return;
      }
      const { chatId, taskId } = body.data ?? {};
      const givenBoth = chatId !== undefined && taskId !== undefined;
      if (givenBoth || (chatId === undefined && taskId === undefined)) {
        sendJson(res, 400, { error: 'link takes exactly one of chatId or taskId' });
        return;
      }
      const mission = chatId !== undefined
        ? missions.linkChat(segments[2], chatId)
        : missions.linkTask(segments[2], taskId);
      sendJson(res, 200, { mission });
    } catch (err) {
      const status = missionErrorStatus(err);
      if (status === null) throw err;
      sendJson(res, status, { error: err.message });
    }
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

/**
 * The daily-budget verdict for one TURN START, computed before any
 * turn begins (never mid-run: a hard cap in flight would leave a half state
 * behind). Runs beside the posture ceiling,
 * which is evaluated in the same call paths, never inside a running turn.
 *
 * Two buckets, one attribution rule (the chat union the detail and digest
 * routes already use — chat.missionId or mission.chats):
 *   - a MISSION turn (mission != null): effective budget = min of the
 *     mission's own budgetUsd and policy.json's budget.defaultDailyUsd —
 *     posture semantics, a mission may only tighten. Spend = today's KNOWN
 *     costUsd over the mission's chats.
 *   - a missionless turn (mission == null): only the policy default applies,
 *     over every chat no mission owns (missionless chats, trigger turns —
 *     triggers have no mission binding in the data model; relay runs share
 *     this bucket).
 * Unknown costs (costUsd null) never count as money; they ride along as a
 * count (see spendOfRuns). A grace day (an answered budget question) lifts
 * the block until the next LOCAL midnight — no cron, the day keys decide.
 *
 * `decompose`/`compose` are digest's injected local-day decomposition
 * (DST-safe: a 23 h or 25 h day is still exactly one window). Exported for
 * the budget tests, which pin a timezone and a `now` exactly like the digest
 * tests do (see src/budget/budget.test.mjs).
 */
export function dailyBudgetCheck({
  dataDir,
  policy,
  mission = null,
  chatList = [],
  missions = [],
  now = Date.now(),
  decompose,
  compose,
  graces = readGraces(dataDir),
}) {
  const policyDefaultUsd = policy?.budget?.defaultDailyUsd ?? null;
  const bounds = localDayBounds(now, { decompose, compose });
  const todayKey = dayKeyOf(now, decompose);
  const runs = readRuns(dataDir);

  const verdictOf = (budgetUsd, graceKey, spend) => {
    if (hasGrace(graces, graceKey, todayKey)) {
      return { applies: true, budgetUsd, graceKey, grace: true, exceeded: false, ...spend };
    }
    return { applies: true, budgetUsd, graceKey, grace: false, exceeded: spend.knownUsd >= budgetUsd, ...spend };
  };

  if (mission) {
    const budgetUsd = effectiveDailyBudget({ missionBudgetUsd: mission.budgetUsd ?? null, policyDefaultUsd });
    if (budgetUsd === null) return { applies: false, policyDefaultUsd };
    const chatIds = new Set(mission.chats ?? []);
    for (const chat of chatList) if (chat.missionId === mission.id) chatIds.add(chat.id);
    return verdictOf(budgetUsd, mission.id, spendOfRuns({ runs, bounds, chatIds }));
  }

  // The global bucket: only a set policy default governs it — without one,
  // missionless runs sit under no budget at all, and nothing here pretends
  // otherwise.
  if (typeof policyDefaultUsd !== 'number' || !Number.isFinite(policyDefaultUsd) || policyDefaultUsd < 0) {
    return { applies: false, policyDefaultUsd: null };
  }
  const excludeChatIds = new Set();
  for (const owned of missions) for (const id of owned.chats ?? []) excludeChatIds.add(id);
  for (const chat of chatList) if (chat.missionId != null) excludeChatIds.add(chat.id);
  return verdictOf(policyDefaultUsd, GLOBAL_BUDGET_KEY, spendOfRuns({ runs, bounds, excludeChatIds }));
}

async function handleChatTurn(
  req,
  res,
  {
    getChats,
    getPlans,
    getCouncil,
    memoryScopeForChat,
    getMissions,
    harness,
    harnessName,
    engineRegistry,
    dataDir,
    chatAbortControllers,
    permissionMode,
    allowedTools,
    pendingApprovals,
    approvalTimeoutMs,
    chatAbsoluteTimeoutMs = CHAT_ABSOLUTE_TIMEOUT_MS,
    approvalStore,
    getGrantStore = null,
    getRunner,
    isRelayChatRunning,
    chatSseQueues,
    approvalStreams,
    describeSource,
  },
) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  const text = body.data?.text;
  if (typeof text !== 'string' || text.trim().length === 0) {
    sendJson(res, 400, { error: 'text is required' });
    return;
  }

  const chats = getChats();

  // Mission resolution — BEFORE any SSE bytes, so a bad mission is a plain
  // JSON error. A turn's mission comes either from the request (creating a
  // new chat inside a mission) or from the chat's own stored missionId (a
  // follow-up turn keeps running where the mission lives).
  const requestMissionId = body.data?.missionId;
  if (requestMissionId !== undefined && requestMissionId !== null && typeof requestMissionId !== 'string') {
    sendJson(res, 400, { error: 'invalid missionId' });
    return;
  }
  let mission = null;
  if (typeof requestMissionId === 'string') {
    try {
      mission = getMissions().get(requestMissionId);
    } catch (err) {
      if (err instanceof MissionNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      throw err;
    }
  }

  // Engine resolution — same stance as the mission above: settled BEFORE any
  // SSE bytes. The engine is fixed at chat creation (a conversation is one
  // CLI session; switching engines mid-chat would hand one CLI's resume id
  // to another), so on a follow-up turn the request may only repeat it.
  const requestEngine = body.data?.engine;
  if (requestEngine !== undefined && requestEngine !== null && typeof requestEngine !== 'string') {
    sendJson(res, 400, { error: 'invalid engine' });
    return;
  }
  if (typeof requestEngine === 'string' && !engineRegistry.getEngine(requestEngine)) {
    sendJson(res, 400, { error: `unknown engine: ${requestEngine}` });
    return;
  }

  // The approval stance for THIS turn — a per-turn choice, like the CLI's
  // own permission modes ('auto' mirrors --dangerously-skip-permissions:
  // the human explicitly opted out of the gate for this turn).
  const approvalMode = body.data?.approvalMode ?? 'ask';
  if (!['ask', 'edits', 'auto'].includes(approvalMode)) {
    sendJson(res, 400, { error: 'invalid approvalMode (ask | edits | auto)' });
    return;
  }

  // Reasoning effort for this turn. Omitted leaves the CLI's own default
  // alone; a bad value is refused here rather than silently ignored by the
  // CLI (which only warns and falls back to its default).
  const effort = body.data?.effort;
  if (effort !== undefined && effort !== null && !EFFORT_LEVELS.includes(effort)) {
    sendJson(res, 400, { error: `invalid effort (${EFFORT_LEVELS.join(' | ')})` });
    return;
  }

  // A guided mode for this turn: 'brainstorm' asks through quiz cards,
  // 'plan' writes the plan file. Refused here rather than passed on, so a
  // typo can never leave the user believing a turn was guided when it ran
  // like any other.
  const mode = body.data?.mode ?? null;
  if (mode !== null && !PLAN_MODES.includes(mode)) {
    sendJson(res, 400, { error: `invalid mode (${PLAN_MODES.join(' | ')})` });
    return;
  }
  // A guided turn may name the plan it is about — a converge turn started
  // from the plans page runs in a fresh chat, and the plan it checks is
  // the one that was clicked, not a new file named after the prompt.
  // 'converge' without a plan is refused: there is nothing to check against.
  let namedPlanPath = null;
  const planId = body.data?.planId ?? null;
  if (planId !== null) {
    if (typeof planId !== 'string' || planId.trim() === '') {
      sendJson(res, 400, { error: 'invalid planId' });
      return;
    }
    try {
      namedPlanPath = getPlans().get(planId).path;
    } catch (err) {
      if (err instanceof PlanNotFoundError) {
        sendJson(res, 404, { error: 'plan not found' });
        return;
      }
      throw err;
    }
  }

  let chatId = body.data?.chatId;
  let chatEngine;
  if (chatId !== undefined) {
    if (typeof chatId !== 'string' || !CHAT_ID_RE.test(chatId)) {
      sendJson(res, 400, { error: 'invalid chatId' });
      return;
    }
    let existing;
    try {
      existing = chats.get(chatId);
    } catch (err) {
      if (err instanceof ChatNotFoundError) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      throw err;
    }
    if (mission && existing.missionId && existing.missionId !== mission.id) {
      sendJson(res, 400, { error: 'chat already belongs to a different mission' });
      return;
    }
    if (!mission && existing.missionId) {
      try {
        mission = getMissions().get(existing.missionId);
      } catch {
        // Fail-closed: a chat that claims a mission this store cannot
        // resolve must not silently fall back to the workspace cwd.
        sendJson(res, 400, { error: 'mission not found for this chat' });
        return;
      }
    }
    if (typeof requestEngine === 'string' && existing.engine !== requestEngine) {
      sendJson(res, 400, { error: `chat already uses engine ${existing.engine}` });
      return;
    }
    chatEngine = existing.engine ?? 'claude-code';
  } else {
    chatEngine = requestEngine ?? 'claude-code';
    const title = text.slice(0, 80).trim();
    chatId = chats.createChat({
      ...(title.length > 0 ? { title } : {}),
      missionId: mission ? mission.id : null,
      engine: chatEngine,
    }).id;
    if (mission) getMissions().linkChat(mission.id, chatId);
  }

  // Which harness actually runs this turn. An explicitly injected harness
  // (tests) wins over everything; otherwise the chat's stored engine picks
  // from the registry. A stored engine the registry no longer knows is a
  // fail-closed 400, never a silent fallback to the default CLI.
  let turnHarness = harness;
  let turnHarnessName = harnessName;
  if (harness === DEFAULT_HARNESS && chatEngine !== DEFAULT_HARNESS_NAME) {
    const engineEntry = engineRegistry.getEngine(chatEngine);
    if (!engineEntry) {
      sendJson(res, 400, { error: `unknown engine stored on this chat: ${chatEngine}` });
      return;
    }
    turnHarness = { startTurn: engineEntry.startTurn };
    turnHarnessName = chatEngine;
  }

  if (chatAbortControllers.has(chatId)) {
    sendJson(res, 409, { error: 'chat busy' });
    return;
  }

  // Same gate, other half: a TRIGGER turn writing into this chat holds no
  // entry in chatAbortControllers (it never came through this route). Without
  // this check, a chat turn posted into a trigger chat would run a second CLI
  // against one transcript, and its finally block's
  // cleanupApprovalsForChat(chatId) would deny the trigger's parked
  // question on the way out — an overnight approval destroyed by an unrelated
  // message. Hours-long parks are exactly what the
  // inbox made possible, so this stopped being a theoretical race.
  if (getRunner && getRunner().isChatRunning(chatId)) {
    sendJson(res, 409, { error: 'chat busy: a trigger turn is running in this chat' });
    return;
  }
  if (isRelayChatRunning && isRelayChatRunning(chatId)) {
    sendJson(res, 409, { error: 'chat busy: a relay run is handing off in this chat' });
    return;
  }

  const workspaceDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });

  // A mission with a cwd is the ONE deliberate door out of the workspace
  // jail: chosen by a human once at mission creation, re-checked here every
  // turn. If the directory is gone the turn fails — never a silent fallback
  // into the workspace, where the agent would edit the wrong tree.
  let turnCwd = workspaceDir;
  if (mission && mission.cwd) {
    let stat = null;
    try {
      stat = fs.statSync(mission.cwd);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isDirectory()) {
      sendJson(res, 400, { error: `mission cwd does not exist: ${mission.cwd}` });
      return;
    }
    turnCwd = mission.cwd;
  }

  // Read before runTurn() rather than inside it, so the approval handler and
  // the harness are talking about the same turn start.
  const turnStartedAt = Date.now();

  // The posture ceiling: the global dial, tightened by the mission's own.
  // A stance past it is refused with the reason — never clamped, because a
  // picker that says "auto" while the turn runs "edits" would be lying.
  {
    const ceiling = effectivePosture({ global: loadPolicyFailOpen(dataDir).posture, mission: mission?.posture ?? null });
    if (!postureAllows(ceiling, approvalMode)) {
      const setBy = mission?.posture && postureAllows(loadPolicyFailOpen(dataDir).posture, approvalMode) ? `the mission "${mission.title}"` : 'policy.json';
      sendJson(res, 400, { error: `approvalMode "${approvalMode}" is above the posture ceiling "${ceiling}" set by ${setBy}`, posture: ceiling });
      return;
    }
  }

  // The daily budget, checked in the SAME path as the posture
  // ceiling above, BEFORE any turn starts (never mid-run). This route is the
  // INTERACTIVE path, so the budget rule applies in its question form: an
  // over-budget turn is not started and not silently dropped either — a
  // deferred question is filed to the inbox ("Tagesbudget … Heute
  // weiterfahren?") and the submission is refused with an honest message
  // naming the budget and the stand. Allow answers a grace day (until the
  // next local midnight this mission is not asked again); Deny records the
  // refusal and the mission stays capped until the day turns. Background
  // turns get the other half of the rule — skip, never ask — in the trigger
  // runner (see runner.mjs's checkBudget).
  {
    const budgetVerdict = dailyBudgetCheck({
      dataDir,
      policy: loadPolicyFailOpen(dataDir),
      mission,
      chatList: getChats().list(),
      missions: getMissions().list(),
    });
    if (budgetVerdict.applies && budgetVerdict.exceeded) {
      const stand = budgetStandText({ spentKnownUsd: budgetVerdict.knownUsd, budgetUsd: budgetVerdict.budgetUsd, unknownRuns: budgetVerdict.unknownRuns });
      const lead = mission ? `Tagesbudget der Mission "${mission.title}" erreicht` : 'Tagesbudget erreicht';
      // One question per mission and day: an already-pending one is reused
      // (its numbers say when it was asked), not stacked as a second card.
      let question = null;
      try {
        const pending = await approvalStore.listPending();
        question = pending.find((entry) => entry.kind === BUDGET_QUESTION_KIND && (entry.missionId ?? null) === (mission?.id ?? null)) ?? null;
      } catch {
        question = null; // a store that cannot be read still refuses the turn, just without a card
      }
      if (!question) {
        const requestedAt = Date.now();
        const requestId = `budget-${dayKeyOf(requestedAt)}`;
        try {
          question = await approvalStore.put({
            id: approvalKey(chatId, requestId),
            requestId,
            chatId,
            triggerId: null,
            mode: 'deferred',
            kind: BUDGET_QUESTION_KIND,
            source: { kind: 'budget', missionId: mission?.id ?? null, title: mission?.title ?? null },
            toolName: null,
            displayName: 'Tagesbudget',
            // Distinct per mission and day, so the store's deferred dedupe
            // (same trigger/tool/input = same question) can never merge two
            // missions' budget questions into one entry.
            input: { budget: true, missionId: mission?.id ?? null, dayKey: dayKeyOf(requestedAt) },
            description: `${lead} — ${stand}. Heute weiterfahren?`,
            reason: 'daily budget reached before turn start (interactive asks, background skips)',
            agentId: null,
            requestedAt,
            deadlineAt: requestedAt + APPROVAL_INBOX_TTL_MS,
            missionId: mission?.id ?? null,
            budgetUsd: budgetVerdict.budgetUsd,
            spentKnownUsd: budgetVerdict.knownUsd,
            unknownRuns: budgetVerdict.unknownRuns,
          });
        } catch (err) {
          // The refusal stands even when the card could not be filed — the
          // turn is over budget whether or not the inbox took the question.
          question = null;
        }
      }
      sendJson(res, 409, {
        error: `${lead} — ${stand}. Der Turn wurde nicht gestartet. Die Frage liegt in der Inbox${
          question ? ` (Frage ${question.requestId})` : ''
        }: Allow = Gnaden-Tag bis Mitternacht, Deny = heute kein weiterer Turn.`,
        budget: {
          budgetUsd: budgetVerdict.budgetUsd,
          spentKnownUsd: budgetVerdict.knownUsd,
          unknownRuns: budgetVerdict.unknownRuns,
          questionId: question?.requestId ?? null,
          chatId,
        },
      });
      return;
    }
  }

  const controller = new AbortController();
  chatAbortControllers.set(chatId, controller);
  // Listens on `res`, not `req`: by the time this handler runs, the request
  // body has already been fully read by readJsonBody() above, so `req`'s own
  // 'close' event has typically already fired (or never fires again) and a
  // closed browser tab / killed fetch would NOT reliably reach this turn —
  // `res` is the SSE response actually still streaming to the client, so its
  // 'close' event is what actually reflects the client going away mid-turn.
  const onClientClose = () => controller.abort();
  res.on('close', onClientClose);

  // DEADLOCK GUARD: a pending approval must be resolved the MOMENT abort is
  // requested (cancel route or client disconnect, both call
  // controller.abort()), not only once `await runTurn(...)` below returns —
  // the harness is itself AWAITING that approval's decision, so it would
  // never return in the first place if cleanup waited for it. The `finally`
  // block's own cleanupApprovalsForChat() call further down stays as a
  // second, idempotent pass for any approval that outlives the turn without
  // ever going through abort (e.g. it resolves on its own right as the turn
  // is wrapping up for some other reason).
  controller.signal.addEventListener('abort', () => cancelApprovalsForChat(pendingApprovals, chatId, approvalStore, 'run-aborted'));


  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const enqueue = createSseQueue(res);
  // A chat turn's stream can render an approval question too (it is the same
  // ApprovalDialog), so it counts as an approval client for as long as it runs
  // — and can be handed a background trigger's question via
  // deliverApprovalFrame(). See startServer's `approvalStreams`.
  approvalStreams.add(enqueue);
  chatSseQueues.set(chatId, enqueue);
  enqueue({ type: 'chat-id', chatId });

  // Set when the turn ended in failure, so the finally block records the
  // open approvals' cancellation with the honest reason ('run-failed')
  // rather than the abort one.
  let turnFailed = false;
  try {
    const result = await runTurn({
      dataDir,
      chatId,
      text,
      harness: turnHarness,
      harnessName: turnHarnessName,
      cwd: turnCwd,
      permissionMode,
      approvalMode,
      ...(effort ? { effort } : {}),
      // The plan's destination is decided HERE, before the turn, and handed
      // to the agent as an instruction — never asked for afterwards. That
      // inversion is the fix for the original complaint: a path nobody has
      // to reconstruct from a sentence.
      ...(mode ? { mode, planPath: namedPlanPath ?? guidedPlanPath({ getPlans, chats, chatId, cwd: turnCwd ?? null, dataDir, text }) } : {}),
      // Memory belongs to a body of work, so only a mission chat has a scope
      // — see memoryScopeForChat().
      memoryScopeId: memoryScopeForChat ? memoryScopeForChat(chatId, mission) : null,
      allowedTools,
      // Not awaited here: onEvent is called synchronously from deep inside
      // the harness (see claude-code.mjs's readline 'line' handler), so
      // there is nothing to await into — enqueue() itself preserves both
      // order and backpressure (see createSseQueue()'s doc comment) without
      // the caller needing to. The 'turn-complete' write below IS awaited,
      // so the response is only ended once every enqueued frame, including
      // this one, has actually reached the socket.
      onEvent: (event) => enqueue(event),
      absoluteTimeoutMs: chatAbsoluteTimeoutMs,
      onApprovalRequest: makeApprovalHandler({
        chatId,
        enqueue,
        pendingApprovals,
        approvalTimeoutMs,
        approvalStore,
        turnDeadlineAt: turnStartedAt + chatAbsoluteTimeoutMs,
        describeSource,
        // P6a: standing grants act only on THIS path — a chat turn a human
        // is watching. Triggers and relay steps (uiApprovalHandlerFor) get
        // no grantCheck, so an unattended turn never redeems one.
        grantCheck:
          getGrantStore && mission?.id
            ? makeGrantCheck({ grantStore: getGrantStore(), dataDir, mission, scope: `mission:${mission.id}` })
            : null,
      }),
      // P6a: the grant hash is computed over the RAW input, before
      // redaction, exactly where the raw request still exists (K1).
      computeInputHash: getGrantStore ? (rawInput) => inputHashOf(getGrantStore().salt, rawInput) : null,
      // P6b: the shape pattern is derived from the RAW input under the SAME
      // boundary rule (only the derived pattern — cwd-relative, narrowed —
      // crosses, never the raw values). Only chat turns in a mission derive:
      // grants never apply elsewhere anyway.
      computeInputPattern:
        getGrantStore && mission?.id
          ? (toolName, rawInput) => derivePattern({ toolName, input: rawInput, cwd: turnCwd })
          : null,
      signal: controller.signal,
    });
    if (result?.stopReason === 'error') turnFailed = true;
    // A plan just landed on disk: the moment a second opinion is worth most
    // and costs least. The consultation itself does NOT run on this stream —
    // it takes minutes, and holding the turn open for it would keep the chat
    // busy and die with the browser tab. What goes out here is only its id,
    // so the UI can start watching something that already exists.
    const consulted = startCouncilForPlan({ getCouncil, chats, chatId, cwd: turnCwd ?? null, dataDir, result });
    if (consulted?.consultation) {
      await enqueue({ type: 'council-started', chatId, consultationId: consulted.consultation.id, peers: consulted.consultation.peers });
    }
    await enqueue({ type: 'turn-complete', ...result });
  } catch (err) {
    turnFailed = true;
    // A harness/orchestrator throw here is a genuine programming error (see
    // adapter.mjs's contract note), not a normal turn failure — those are
    // already reported via result.error above. Headers are long sent by this
    // point, so this cannot become a 500 JSON response; report it as one
    // more SSE frame instead of letting it surface as an unhandled rejection.
    await enqueue({ type: 'turn-complete', chatId, cliSessionId: null, costUsd: null, stopReason: 'error', error: { message: err.message } });
  } finally {
    res.off('close', onClientClose);
    approvalStreams.delete(enqueue);
    // Same "only our own entry" rule as the abort controller below.
    if (chatSseQueues.get(chatId) === enqueue) chatSseQueues.delete(chatId);
    // Only remove OUR OWN entry: blindly deleting by chatId would let a
    // slower-finishing turn's finally-block erase a different, still-running
    // turn's controller if the two were ever to overlap for the same key.
    if (chatAbortControllers.get(chatId) === controller) chatAbortControllers.delete(chatId);
    // Turn end, cancel, AND client disconnect all reach here (see this
    // function's own doc comment) — the single place that must never leave
    // a pending approval for this chat dangling (SECURITY: fail-closed).
    // The record now says WHY the question died with the turn: 'run-failed'
    // when the turn errored, 'run-aborted' otherwise (abort, cancel, client
    // disconnect — a leftover at a normal end is also a run that ended
    // without its answer).
    cancelApprovalsForChat(pendingApprovals, chatId, approvalStore, turnFailed ? 'run-failed' : 'run-aborted');
    if (!res.writableEnded) res.end();
  }
}

/** POST /api/chat/<id>/cancel — aborts that chat's in-flight turn, if any. */
function handleChatCancel(res, getChats, chatId, chatAbortControllers) {
  if (!CHAT_ID_RE.test(chatId)) {
    sendJson(res, 400, { error: 'invalid chat id' });
    return;
  }
  const chats = getChats();
  try {
    chats.get(chatId);
  } catch (err) {
    if (err instanceof ChatNotFoundError) {
      sendJson(res, 404, { error: err.message });
      return;
    }
    throw err;
  }
  const controller = chatAbortControllers.get(chatId);
  if (controller) {
    controller.abort();
    sendJson(res, 200, { cancelled: true });
  } else {
    sendJson(res, 200, { cancelled: false });
  }
}

/**
 * GET /api/chat/list — chat summaries, newest first. A chat whose
 * `chat.created` carries `silent: true` (see src/chats/store.mjs and
 * src/triggers/runner.mjs's heartbeat-silence handling) is excluded unless
 * the caller passes `?includeSilent=1` — the whole point of a silent
 * heartbeat run is to NOT clutter this list with 48 empty-check chats a
 * day, while still keeping every one of them on disk for audit.
 *
 * `?triggerId=<id>` narrows the list to the chats that ONE trigger started
 * (chat.triggerId, set at creation time by src/orchestrator/run.mjs when the
 * runner passes origin 'trigger'), which is what the trigger page's "runs of
 * this trigger" link needs. It stays ORTHOGONAL to includeSilent: a
 * heartbeat's silent runs are still hidden unless the caller asks for them
 * too, so one query parameter never quietly re-enables what the other one
 * filters out.
 */
function handleChatList(res, getChats, includeSilent, triggerId) {
  if (triggerId !== null && !TRIGGER_ID_RE.test(triggerId)) {
    sendJson(res, 400, { error: 'invalid triggerId' });
    return;
  }
  const list = getChats()
    .list()
    .filter((chat) => includeSilent || !chat.silent)
    .filter((chat) => triggerId === null || chat.triggerId === triggerId)
    .slice()
    .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
  sendJson(res, 200, { chats: list });
}

/** GET /api/chat/<id> — chat metadata plus its full event log. */
function handleChatGet(res, getChats, chatId) {
  if (!CHAT_ID_RE.test(chatId)) {
    sendJson(res, 400, { error: 'invalid chat id' });
    return;
  }
  const chats = getChats();
  try {
    const chat = chats.get(chatId);
    const events = chats.events(chatId);
    // The open question, if the last thing said was one.
    //
    // Reloading the page used to lose a quiz that had not been answered yet:
    // it arrived on a stream, and the stream was gone. Nothing needed
    // storing to fix that — the answer was already in the transcript, which
    // is the source the stream was reading from anyway. A second store for
    // "the quiz currently on screen" would have been a second thing to keep
    // in step with it.
    const lastAssistant = [...events].reverse().find((event) => event.kind === 'assistant')?.text ?? '';
    const quiz = parseQuiz(lastAssistant);
    sendJson(res, 200, { chat, events, ...(quiz && !quiz.done ? { openQuiz: quiz } : {}) });
  } catch (err) {
    if (err instanceof ChatNotFoundError) {
      sendJson(res, 404, { error: err.message });
      return;
    }
    throw err;
  }
}

/** Chat routes, mounted at /api/chat/*. Checked before the blanket GET-only rule (turn/cancel are POST). */
async function handleChatRoutes(req, res, segments, url, ctx) {
  if (segments.length === 3 && segments[2] === 'turn') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    await handleChatTurn(req, res, ctx);
    return;
  }
  if (segments.length === 3 && segments[2] === 'list') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    handleChatList(res, ctx.getChats, url.searchParams.get('includeSilent') === '1', url.searchParams.get('triggerId'));
    return;
  }
  if (segments.length === 4 && segments[3] === 'cancel') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    handleChatCancel(res, ctx.getChats, segments[2], ctx.chatAbortControllers);
    return;
  }
  if (segments.length === 3) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    handleChatGet(res, ctx.getChats, segments[2]);
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

/**
 * GET /api/triggers — every trigger plus its runsToday/costToday (see
 * src/triggers/limits.mjs::checkLimits) and its approval-wiring status
 * (`approvalPath`: 'policy' for 'notify' — kaprek's own code decides, no
 * human, no wiring needed; 'ui' for 'question'/'review' — needs a live
 * approval surface; see runner.mjs::approvalCapability()). `blocked` is a
 * human-readable reason (or null) — a 'question'/'review' trigger that can
 * structurally never fire (no UI approval handler wired) is visible here,
 * not just a console.log line (task-7a-review.md Important #2).
 */
function handleTriggersList(res, getTriggers, getRunner) {
  const runner = getRunner();
  const triggers = getTriggers()
    .list()
    .map((trigger) => {
      // `supported`/`unsupportedReason` (see runner.mjs::supportStatus) is the
      // same idea as `blocked` one field over: a clipboard trigger on a
      // non-Windows machine says so here in plain text, instead of offering a
      // switch that silently does nothing.
      // `unattended: true` — this list answers "will it fire on its own?", so
      // a question/review trigger with no stream open reads as blocked here
      // even though the caller could still fire it by hand (see
      // runner.mjs::approvalCapability's unattended gate).
      const capability = runner.approvalCapability(trigger, { unattended: true });
      const { blockedReason, runsToday, costToday, costEstimated } = runner.limitStatus(trigger);
      return {
        ...trigger,
        runsToday,
        costToday,
        // True when part of costToday is an estimate for a run the harness
        // reported no cost for (see limits.mjs) — so a UI can say "estimated"
        // instead of implying it measured the number.
        costEstimated,
        ...capability,
        // A trigger that is fine as configured but capped right now (its own
        // daily cap, or the global one shared by every trigger) reports that
        // here rather than looking armed and doing nothing. Approval wiring
        // still wins: a trigger that can NEVER fire is the more important of
        // the two answers.
        blocked: capability.blocked ?? blockedReason,
        ...runner.supportStatus(trigger),
        // P7: whether the trigger's skip-if condition has failed to JUDGE
        // often enough in a row to count as degraded (see
        // runner.mjs::conditionStatus). Always present, false for a trigger
        // without a condition.
        ...runner.conditionStatus(trigger),
      };
    });
  sendJson(res, 200, { triggers });
}

/** How many of a trigger's past runs GET /api/triggers/<id>/runs returns (newest last). */
const TRIGGER_RUN_HISTORY_LIMIT = 10;

/**
 * POST /api/triggers/probe-condition — body `{kind, path, triggerId?}`. The
 * ONE probe execution P7 gives the form before it may save: it answers
 * `{met, error, resolvedPath}` for the condition AS THE RUNNER WOULD JUDGE
 * IT (same evaluateCondition, same allowed roots, and — when triggerId names
 * an existing trigger — the same last-run comparison), without claiming,
 * logging or starting anything. An unknown kind is a 400, not a guess.
 */
async function handleTriggerConditionProbe(req, res, { dataDir, workspaceDir }) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  const { kind, path: rawPath, triggerId = null } = body.data ?? {};
  if (!CONDITION_KINDS.includes(kind)) {
    sendJson(res, 400, { error: `kind must be one of ${CONDITION_KINDS.join(', ')}` });
    return;
  }
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    sendJson(res, 400, { error: 'path must be a non-empty string' });
    return;
  }
  let lastRunStartedAt = null;
  if (typeof triggerId === 'string' && triggerId.length > 0) {
    const own = readRuns(dataDir).filter((run) => run.triggerId === triggerId);
    const last = own[own.length - 1];
    const ts = last ? Date.parse(last.ts) : NaN;
    lastRunStartedAt = Number.isFinite(ts) ? ts : null;
  }
  const verdict = evaluateCondition({ kind, path: rawPath, cwd: workspaceDir, dataDir, lastRunStartedAt });
  sendJson(res, 200, { met: verdict.error === null && verdict.met, error: verdict.error, resolvedPath: verdict.resolvedPath });
}

/** POST /api/triggers — upsert (create or replace by id). Body is the full trigger shape (see src/triggers/registry.mjs::validateTrigger); 400 with a field name on a validation error. */
async function handleTriggerUpsert(req, res, getTriggers) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  try {
    const trigger = getTriggers().upsert(body.data);
    sendJson(res, 200, trigger);
  } catch (err) {
    if (err instanceof InvalidTriggerError) {
      sendJson(res, 400, { error: err.message, field: err.field });
      return;
    }
    throw err;
  }
}

/** POST /api/triggers/<id>/toggle — body `{enabled}`. */
async function handleTriggerToggle(req, res, getTriggers, id) {
  if (!isSafeId(id)) {
    sendJson(res, 400, { error: 'invalid trigger id' });
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.error });
    return;
  }
  const enabled = body.data?.enabled;
  if (typeof enabled !== 'boolean') {
    sendJson(res, 400, { error: 'enabled must be a boolean' });
    return;
  }
  const trigger = getTriggers().setEnabled(id, enabled);
  if (!trigger) {
    sendJson(res, 404, { error: `unknown trigger: ${id}` });
    return;
  }
  sendJson(res, 200, trigger);
}

/**
 * POST /api/triggers/<id>/fire — manual fire, for test/UI use. Runs through
 * the exact same src/triggers/runner.mjs::fireTrigger() path a background
 * tick uses, with `cause: {origin: 'user'}` — every fail-closed check
 * (limits, loop guard, schedule slot, approval handler) still applies; this
 * is not a bypass.
 *
 * Streams the SAME kind of SSE response POST /api/chat/turn does (a
 * bootstrap `chat-id` frame once the turn's chat is known, live turn
 * events, one final frame) — this is what actually lets a 'question'/
 * 'review' trigger's approval question reach a live client (see
 * getRunner()'s makeUiApprovalHandler wiring, bound to `chatSseQueues`
 * below). A REJECTED fire (disabled, over its daily cap, no due slot, ...)
 * never starts a turn at all — it streams exactly one rejection frame and
 * ends, same shape as a completed one minus `chatId`/`result`.
 *
 * Loop-guard layer 2 of 3 (layer 1: a 'notify' trigger's own policy handler
 * can never reach Bash/WebFetch to call this route in the first place —
 * see runner.mjs::notifyPolicyHandler(); layer 3: an instance-token check
 * across whatever multiple kaprek processes end up talking to the same
 * dataDir, task 7b): while ANY trigger-origin turn is in flight
 * (runner.isAnyTriggerRunning()), this route refuses OUTRIGHT with 429,
 * before opening any stream at all. Deliberately coarse (see that method's
 * own doc comment) — the simplest thing that makes an unnoticed
 * trigger-A-fires-trigger-B-fires-trigger-A chain over HTTP structurally
 * impossible: no fire that arrives OVER THIS ROUTE can start while any
 * trigger-origin turn (however it started) is still running. The guarantee
 * is route-scoped, not system-wide: the scheduler tick in runner.mjs calls
 * fireTrigger() directly and its own loop guard is per-trigger, so several
 * triggers coming due in the same tick still run concurrently (the README's
 * Known-gaps section says the same). A manual user fire briefly blocked by
 * an unrelated already-running heartbeat is an acceptable false positive
 * for the HTTP-chain guarantee.
 */
async function handleTriggerFire(res, getRunner, id, chatSseQueues, approvalStreams) {
  if (!isSafeId(id)) {
    sendJson(res, 400, { error: 'invalid trigger id' });
    return;
  }
  const runner = getRunner();
  if (runner.isAnyTriggerRunning()) {
    sendJson(res, 429, { reason: 'trigger turn in progress' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const enqueue = createSseQueue(res);
  // This stream can show an approval question, so it counts towards
  // hasApprovalClient() for the whole time it is open (see startServer's
  // `approvalStreams`).
  approvalStreams.add(enqueue);

  let chatIdForCleanup = null;
  try {
    const result = await runner.fireTrigger(id, {
      cause: { origin: 'user' },
      // Not awaited (same reasoning as handleChatTurn's own onEvent above):
      // events arrive synchronously from deep inside the harness, and
      // enqueue() itself preserves order/backpressure.
      onEvent: (event) => enqueue(event),
      onChatId: (chatId) => {
        chatIdForCleanup = chatId;
        chatSseQueues.set(chatId, enqueue);
        enqueue({ type: 'chat-id', chatId }).catch(() => {});
      },
    });
    await enqueue({ type: 'trigger-complete', ...result });
  } catch (err) {
    // A runner/orchestrator throw here is a genuine programming error, not
    // a normal rejection (those already come back as {fired:false, reason}
    // — see runner.mjs). Headers are long sent by this point, so this
    // cannot become a 429/500 JSON response; report it as one more frame.
    await enqueue({ type: 'trigger-complete', fired: false, reason: `internal error: ${err.message}` });
  } finally {
    approvalStreams.delete(enqueue);
    if (chatIdForCleanup) chatSseQueues.delete(chatIdForCleanup);
    if (!res.writableEnded) res.end();
  }
}

/** DELETE /api/triggers/<id>. */
function handleTriggerDelete(res, getTriggers, id, approvalStore = null) {
  if (!isSafeId(id)) {
    sendJson(res, 400, { error: 'invalid trigger id' });
    return;
  }
  const removed = getTriggers().remove(id);
  if (!removed) {
    sendJson(res, 404, { error: `unknown trigger: ${id}` });
    return;
  }
  // P1 cascade: the trigger's open questions are withdrawn with it, by the
  // store's own list of pending ids filtered on triggerId — no scan through
  // chats, no guessed ids. Not awaited (this handler stays synchronous like
  // it was); a failed write is logged by the store and the entries are
  // refused in memory regardless.
  if (approvalStore) approvalStore.cancelOpen({ reason: 'trigger-deleted', match: (entry) => entry.triggerId === id }).catch(() => {});
  sendJson(res, 200, { removed: true });
}

/** Trigger routes, mounted at /api/triggers/*. */
async function handleTriggerRoutes(req, res, segments, { getTriggers, getRunner, dataDir, chatSseQueues, approvalStreams, getApprovalStore = null }) {
  // /api/triggers
  if (segments.length === 2) {
    if (req.method === 'GET') {
      handleTriggersList(res, getTriggers, getRunner);
      return;
    }
    if (req.method === 'POST') {
      await handleTriggerUpsert(req, res, getTriggers);
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  // /api/triggers/<id>
  if (segments.length === 3) {
    // POST /api/triggers/probe-condition — the form's "check the condition
    // once before saving" probe (P7). Evaluates the condition NOW, against
    // the same roots the runner will use, and answers met/error plus the
    // resolved absolute path the editor should display. Read-only by
    // contract: no claim, no run line, no turn.
    if (segments[2] === 'probe-condition' && req.method === 'POST') {
      await handleTriggerConditionProbe(req, res, { dataDir, workspaceDir });
      return;
    }
    if (req.method !== 'DELETE') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    handleTriggerDelete(res, getTriggers, segments[2], getApprovalStore ? getApprovalStore() : null);
    return;
  }
  // GET /api/triggers/<id>/runs — the trigger's last runs (runs.jsonl), for
  // the page's run history, including the P7 skip lines.
  if (segments.length === 4 && segments[3] === 'runs' && req.method === 'GET') {
    sendJson(res, 200, {
      runs: readRuns(dataDir)
        .filter((run) => run.triggerId === segments[2])
        .slice(-TRIGGER_RUN_HISTORY_LIMIT),
    });
    return;
  }
  // /api/triggers/<id>/toggle | /api/triggers/<id>/fire
  if (segments.length === 4 && req.method === 'POST') {
    if (segments[3] === 'toggle') {
      await handleTriggerToggle(req, res, getTriggers, segments[2]);
      return;
    }
    if (segments[3] === 'fire') {
      await handleTriggerFire(res, getRunner, segments[2], chatSseQueues, approvalStreams);
      return;
    }
  }
  sendJson(res, 404, { error: 'not found' });
}

/**
 * GET /api/apps — the installed apps, read-only, for the Apps page.
 *
 * Deliberately DISPLAY metadata only: id, name, description, icon, version,
 * how many tools the app brings, its `policy` (what it is allowed to do), its
 * source (bundled with kaprek vs. user-installed), and its uiSlot. Never the
 * tool `inputSchema`s, never `instructions`, and above all never a `handler`
 * path — a filesystem path is not display data, and this route offers no way to
 * install, enable, disable or run anything. Everything actually executable
 * still goes exclusively through the MCP server (src/apps/mcp-server.mjs).
 *
 * A broken app.json shows up in `errors` rather than taking the list down, the
 * same posture loadApps() itself takes. `dir` is stripped from those errors:
 * the reason is useful in the UI, the absolute path on this machine is not.
 */
function handleAppsList(res, dataDir, bundledAppsDir) {
  const { apps, errors, blocked } = loadApps({ bundledDir: bundledAppsDir, dataDir });
  sendJson(res, 200, {
    apps: apps.map(({ manifest, source }) => ({
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      icon: manifest.icon,
      version: manifest.version,
      toolCount: manifest.tools.length,
      policy: manifest.policy,
      uiSlot: manifest.uiSlot,
      source,
    })),
    // Third-party apps that were found but not loaded (see
    // loader.mjs::userAppsAllowed). Listed so a user whose app is missing sees
    // that it is switched off rather than broken. Directory names only — a
    // blocked app's manifest is untrusted input with no reason to be parsed,
    // and `dir` stays off the wire for the same reason it does above.
    blocked: blocked.map(({ id }) => ({ id })),
    errors: errors.map((error) => ({ message: error.message })),
  });
}

/**
 * Injects the instance token into a served HTML document as
 * `<meta name="kaprek-token" content="…">`, right after the opening <head>
 * tag (or at the very top for a document without one). This is the ONE way
 * the token reaches the browser: never a query parameter (those land in
 * referrers, proxy logs and history), never a cookie (nothing here needs
 * ambient credentials), never a log line. The value is 64 hex characters (see
 * token.mjs), so it cannot break out of the attribute it sits in.
 */
function injectTokenMeta(html, token) {
  const meta = `<meta name="kaprek-token" content="${token}">`;
  const headMatch = html.match(/<head[^>]*>/i);
  if (!headMatch) return `${meta}\n${html}`;
  const insertAt = headMatch.index + headMatch[0].length;
  return `${html.slice(0, insertAt)}\n    ${meta}${html.slice(insertAt)}`;
}

/**
 * Whether this request came from this machine.
 *
 * The socket's peer address, not a header: a header is whatever the client
 * says, and this decides who is handed the instance token.
 */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** Serves static files from webDist with SPA fallback to index.html. HTML documents get the instance token injected (see injectTokenMeta); everything else is streamed as-is — and a null token means the page is served WITHOUT one, see the call site. */
function serveStatic(res, webDist, pathname, instanceToken) {
  if (!webDist || !fs.existsSync(webDist)) {
    if (pathname === '/') {
      sendText(res, 200, 'kaprek local server is running.\nNo web build found — API only.\n');
    } else {
      sendJson(res, 404, { error: 'not found' });
    }
    return;
  }

  const webDistResolved = path.resolve(webDist);
  const requestedRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(webDistResolved, requestedRel);
  const withinDist = resolved === webDistResolved || resolved.startsWith(webDistResolved + path.sep);

  let filePath = null;
  if (withinDist && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    filePath = resolved;
  } else {
    // SPA fallback: unknown non-API path serves index.html if present.
    const indexPath = path.join(webDistResolved, 'index.html');
    if (fs.existsSync(indexPath)) filePath = indexPath;
  }

  if (!filePath) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const extension = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[extension] || 'application/octet-stream';
  if (extension === '.html') {
    const raw = fs.readFileSync(filePath, 'utf8');
    const html = instanceToken ? injectTokenMeta(raw, instanceToken) : raw;
    // no-store because this document carries the instance token: a cached copy
    // is the token sitting in the browser's on-disk cache, outliving the
    // session it was minted for.
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(filePath).pipe(res);
}

async function handleRequest(
  req,
  res,
  {
    rootDir,
    redact,
    webDist,
    cache,
    port,
    dataDir,
    importSqlite,
    getBoard,
    getMissions,
    getPlans,
    getCouncil,
    getConsultations,
    handleResumeRoutes,
    handleHandoverRoutes,
    memoryScopeForChat,
    lanAddress,
    approvalToken,
    tmpRoot,
    getChats,
    harness,
    harnessName,
    engineRegistry,
    chatAbortControllers,
    permissionMode,
    allowedTools,
    pendingApprovals,
    approvalTimeoutMs,
    chatAbsoluteTimeoutMs,
    getApprovalStore,
    getGrantStore,
    resolveStanding,
    getRelay,
    isRelayChatRunning,
    getTriggers,
    getRunner,
    chatSseQueues,
    approvalStreams,
    describeSource,
    instanceToken,
    bundledAppsDir,
  },
) {
  // Clickjacking hardening, applied to EVERY response (API and static alike):
  // a hostile page could otherwise frame this loopback server in an <iframe>
  // and trick a user into clicking board/reindex/signing actions. Set via
  // setHeader (not writeHead) so it survives regardless of which handler
  // eventually calls writeHead/end further down.
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");

  // No body details on rejection — don't echo the offending Host header back.
  if (!isAllowedHost(req.headers.host, port, lanAddress, isLoopbackRequest(req))) {
    sendJson(res, 400, { error: 'bad request' });
    return;
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

  // Per-installation instance token (see src/server/token.mjs): required on
  // every /api/* route, GET included — loopback plus x-app-request keeps a
  // foreign web page out, but any LOCAL process can set that header itself,
  // and this server starts agent turns on request. A missing or wrong token
  // gets a bare 401: no body, no hint about which of the two it was.
  //
  // THE EXCEPTION is static delivery (everything that is not /api/*).
  // index.html is what HANDS the browser the token (see injectTokenMeta), so
  // it cannot require it, and the JS/CSS it references are requested before
  // any script has had the chance to read that meta tag — requiring the header
  // for those would make the app unloadable. This is deliberately WIDER than
  // the task brief's "only index.html": a stylesheet cannot set a header, so an
  // index.html-only exception would ship an app that never loads. Static
  // delivery is read-only and exposes nothing beyond the shipped web build.
  if (segments[0] === 'api' && !timingSafeTokenEqual(req.headers[TOKEN_HEADER], instanceToken)) {
    // The phone's token: valid, but only for answering questions. Anything
    // else it asks for is a 403 with a reason rather than a bare 401 — the
    // token IS good, the route is not for it.
    const isApprovalToken = approvalToken !== null && timingSafeTokenEqual(req.headers[TOKEN_HEADER], approvalToken);
    if (!isApprovalToken) {
      res.writeHead(401);
      res.end();
      return;
    }
    if (!approvalTokenAllows(url.pathname, req.method)) {
      sendJson(res, 403, { error: 'this token may only answer approvals' });
      return;
    }
  }

  // CSRF hardening: every non-GET route requires this custom header. A
  // cross-origin page cannot set custom headers on a simple request, so this
  // forces the browser into a CORS preflight — and since this server sends
  // no CORS headers at all, the preflight fails and the browser never sends
  // the real request. Kept IN ADDITION to the token check above, not replaced
  // by it: the two defend against different attackers (a hostile page vs. a
  // local process), and the token could in principle leak into a page that
  // still cannot set custom headers.
  if (req.method !== 'GET' && req.headers['x-app-request'] !== '1') {
    sendJson(res, 403, { error: 'missing app header' });
    return;
  }

  if (segments[0] === 'api') {
    // Search and board routes have their own methods (GET for lookup, POST
    // to trigger a rebuild; board mixes GET/POST/PATCH) and are checked
    // before the blanket GET-only rule below.
    if (segments.length === 2 && segments[1] === 'search') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await handleSearch(res, dataDir, url.searchParams.get('q'), importSqlite);
      return;
    }
    if (segments.length === 3 && segments[1] === 'search' && segments[2] === 'reindex') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await handleReindex(res, rootDir, dataDir, importSqlite, tmpRoot);
      return;
    }
    if (segments[1] === 'board') {
      await handleBoardRoutes(req, res, getBoard, segments, url, dataDir, { getPlans });
      return;
    }
    if (segments[1] === 'missions') {
      await handleMissionRoutes(req, res, segments, { getMissions, getChats, getBoard, getApprovalStore, dataDir });
      return;
    }
    if (segments[1] === 'plans') {
      await handlePlanRoutes(req, res, segments, { getPlans });
      return;
    }
    if (segments[1] === 'council') {
      await handleCouncilRoutes(req, res, segments, url, { dataDir, engineRegistry, getMissions, getConsultations });
      return;
    }
    if (segments[1] === 'resume') {
      await handleResumeRoutes(req, res, segments, url);
      return;
    }
    if (segments[1] === 'handover') {
      // Starting sessions opens terminal tabs on this machine; with --lan the
      // instance token also reaches a phone, and that is not where this
      // button belongs.
      if (req.method === 'POST' && !isLoopbackRequest(req)) {
        sendJson(res, 403, { error: 'handovers are started from this machine only' });
        return;
      }
      await handleHandoverRoutes(req, res, segments);
      return;
    }
    if (segments.length === 2 && segments[1] === 'presets') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      sendJson(res, 200, { presets: loadPresets(dataDir) });
      return;
    }
    if (segments.length === 2 && segments[1] === 'repeats') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      // Work you keep typing by hand is work that wants a trigger. Read from
      // the chats that already exist — no tracking, no extra store.
      const chats = getChats();
      const events = [];
      for (const chat of chats.list()) {
        try {
          for (const event of chats.events(chat.id)) if (event.kind === 'user') events.push(event);
        } catch {
          // a chat whose log is unreadable simply contributes nothing
        }
      }
      sendJson(res, 200, { repeats: findRepeats(events) });
      return;
    }
    // /api/usage — the subscription windows as the CLIs last reported them
    // (see src/orchestrator/usage.mjs). Read back from runs.jsonl, never
    // asked of a vendor.
    if (segments.length === 2 && segments[1] === 'usage') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      sendJson(res, 200, { usage: latestRateLimits(dataDir) });
      return;
    }
    // /api/quota — subscription windows (proxy, runs, codex rollouts) and
    // token usage per project from the proxy log. All local files.
    if (segments.length === 2 && segments[1] === 'quota') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      sendJson(res, 200, buildQuotaReport({ dataDir }));
      return;
    }

    if (segments.length === 2 && segments[1] === 'engines') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      sendJson(res, 200, { engines: engineRegistry.listEngines() });
      return;
    }
    // GET /api/environment — what is installed, signed in, and configured on
    // this machine. Paths and names only: see src/scan/environment.mjs.
    if (segments.length === 2 && segments[1] === 'environment') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      const scan = scanEnvironment({ projectDirs: getMissions().list().map((mission) => mission.cwd).filter(Boolean) });
      sendJson(res, 200, {
        environment: scan,
        nextSteps: nextSteps(scan),
        // The council's own question, answered from what is actually here
        // rather than from whatever the registry happens to hold.
        suggestedCouncil: suggestAssignment(engineIdsByReadiness(scan)),
      });
      return;
    }
    // /api/home — the four guided missions, named after what a person wants.
    if (segments[1] === 'home') {
      if (segments.length === 2 && req.method === 'GET') {
        sendJson(res, 200, { missions: HOME_MISSIONS });
        return;
      }
      // POST /api/home/<id>/start — answers in, a real mission out. The same
      // missions, the same engines, the same everything: what differs is
      // only what was asked and what gets shown.
      if (segments.length === 4 && segments[3] === 'start' && req.method === 'POST') {
        const mission = homeMission(segments[2]);
        if (!mission) {
          sendJson(res, 404, { error: `no such guided mission: ${segments[2]}` });
          return;
        }
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        const cwd = body.data?.cwd;
        if (typeof cwd !== 'string' || cwd.trim() === '') {
          sendJson(res, 400, { error: 'a folder to work in is required' });
          return;
        }
        try {
          const created = getMissions().create({ title: mission.title, goal: mission.done, cwd });
          sendJson(res, 201, {
            mission: created,
            // Handed back rather than started here: the browser opens a chat
            // with it, which is the same path an ordinary mission takes.
            firstPrompt: buildHomePrompt(mission, body.data?.answers ?? {}),
            done: mission.done,
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }

    // /api/workflows — a way of working as one file you can hand over.
    if (segments[1] === 'workflows') {
      if (segments.length === 2 && req.method === 'GET') {
        sendJson(res, 200, { workflows: loadWorkflows(dataDir) });
        return;
      }
      // POST /api/workflows — export: bundle what is set up right now.
      if (segments.length === 2 && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        try {
          const recipe = typeof body.data?.recipeId === 'string' ? (loadRecipes(dataDir).find((entry) => entry.id === body.data.recipeId) ?? null) : null;
          const saved = saveWorkflow(
            dataDir,
            buildWorkflow({
              id: body.data?.id,
              title: body.data?.title,
              description: body.data?.description ?? '',
              preset: body.data?.preset,
              recipe,
              councilLevel: body.data?.councilLevel ?? null,
              profile: Array.isArray(body.data?.profile) ? body.data.profile : [],
            }),
          );
          sendJson(res, 201, { workflow: saved.workflow, path: saved.path });
        } catch (err) {
          if (err instanceof InvalidWorkflowError) sendJson(res, 400, { error: err.message, field: err.field });
          else throw err;
        }
        return;
      }
      // POST /api/workflows/preview — what importing this file would change,
      // said before anything is written. A workflow sets the council level
      // and adds a recipe; both change how later runs behave.
      if (segments.length === 3 && segments[2] === 'preview' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        try {
          const workflow = validateWorkflow(body.data?.workflow);
          sendJson(res, 200, { workflow, changes: importSummary(workflow) });
        } catch (err) {
          if (err instanceof InvalidWorkflowError) sendJson(res, 400, { error: err.message, field: err.field });
          else throw err;
        }
        return;
      }
      // PUT /api/workflows — import, once someone has seen the preview.
      if (segments.length === 2 && req.method === 'PUT') {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        try {
          const saved = saveWorkflow(dataDir, validateWorkflow(body.data?.workflow));
          sendJson(res, 200, { workflow: saved.workflow, path: saved.path });
        } catch (err) {
          if (err instanceof InvalidWorkflowError) sendJson(res, 400, { error: err.message, field: err.field });
          else throw err;
        }
        return;
      }
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }

    // /api/notify — the one command kaprek runs when a question is parked.
    if (segments.length === 2 && segments[1] === 'notify') {
      if (req.method === 'GET') {
        sendJson(res, 200, { notify: readNotify(dataDir) });
        return;
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { error: body.error });
          return;
        }
        try {
          sendJson(res, 200, { notify: writeNotify(dataDir, body.data?.command) });
        } catch (err) {
          if (err instanceof InvalidNotifyError) sendJson(res, 400, { error: err.message });
          else throw err;
        }
        return;
      }
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }

    // /api/memory — what kaprek remembers, per scope.
    if (segments[1] === 'memory') {
      await handleMemoryRoutes(req, res, segments, url, { dataDir });
      return;
    }
    if (segments.length === 2 && segments[1] === 'recipes') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      sendJson(res, 200, { recipes: loadRecipes(dataDir) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'chat' && segments[3] === 'relay') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await handleRelayStart(req, res, segments[2], { getRelay, getRunner, dataDir });
      return;
    }
    if (segments.length === 4 && segments[1] === 'relay' && segments[3] === 'stop') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await handleRelayStop(res, segments[2], { getRelay });
      return;
    }
    // Before the chat routes below: /api/chat/<id>/relay is a relay route
    // that happens to live under a chat's path, and handleChatRoutes would
    // otherwise answer 404 for it.
    if (segments[1] === 'chat') {
      await handleChatRoutes(req, res, segments, url, {
        getChats,
        getMissions,
        // Both were missing here until 02.08. handleChatTurn destructures
        // getPlans for guidedPlanPath(), whose "a chat keeps its plan" branch
        // is wrapped in a try/catch — so the missing dependency did not throw,
        // it just made every guided turn behave as if the chat had no plan
        // yet. A silent fallback is the worst kind of missing wire.
        getPlans,
        getCouncil,
        memoryScopeForChat,
        harness,
        harnessName,
        engineRegistry,
        dataDir,
        chatAbortControllers,
        permissionMode,
        allowedTools,
        pendingApprovals,
        approvalTimeoutMs,
        chatAbsoluteTimeoutMs,
        approvalStore: getApprovalStore(),
        getGrantStore,
        getRunner,
        isRelayChatRunning,
        chatSseQueues,
        approvalStreams,
        describeSource,
      });
      return;
    }
    if (segments[1] === 'triggers') {
      await handleTriggerRoutes(req, res, segments, { getTriggers, getRunner, dataDir, chatSseQueues, approvalStreams, getApprovalStore });
      return;
    }
    if (segments.length === 3 && segments[1] === 'approvals') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      // WHO answers, as far as HTTP can tell: the phone token (the QR
      // token's narrow allowlist) versus the browser's own instance token.
      // Recorded on the decision as `decidedVia`; a timeout or turn-end
      // decision records 'auto-deny' instead (see recordDecision).
      const viaPhoneToken = approvalToken !== null && timingSafeTokenEqual(req.headers[TOKEN_HEADER], approvalToken);
      await handleApprovalDecision(req, res, segments[2], pendingApprovals, getApprovalStore(), getRunner, getRelay, {
        decidedVia: viaPhoneToken ? 'phone-token' : 'web',
        grants: { store: getGrantStore(), resolveStanding },
        // The grace-day writer for budget questions: today's local
        // day key decides validity, so no timer and no cron — the record
        // simply stops matching tomorrow (see budget.mjs::hasGrace).
        recordBudgetGrace: (missionId) =>
          recordGrace(dataDir, missionId ?? GLOBAL_BUDGET_KEY, { dayKey: dayKeyOf(Date.now()), decidedAt: Date.now(), decision: 'allow' }),
      });
      return;
    }
    if (segments.length === 2 && segments[1] === 'approvals') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await handleApprovalsList(res, getApprovalStore(), url.searchParams);
      return;
    }

    // Standing grants (P6a). Same instance-token gate as every /api route
    // above; the phone token's allowlist (approvalTokenAllows) deliberately
    // does NOT include these — revoking a standing permission is a full-UI
    // decision, not a quick phone tap.
    if (segments[1] === 'grants') {
      if (segments.length === 2 && req.method === 'GET') {
        handleGrantsList(res, getGrantStore());
        return;
      }
      if (segments.length === 2 && req.method === 'POST') {
        await handleGrantMint(req, res, { approvalStore: getApprovalStore(), grantStore: getGrantStore(), getChats, getMissions, dataDir });
        return;
      }
      if (segments.length === 3 && req.method === 'DELETE') {
        handleGrantRevoke(res, getGrantStore(), segments[2]);
        return;
      }
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }

    // GET /api/leitstand — the Start page's one aggregation. Read-only; see
    // handleLeitstand for the documented response shape.
    if (segments.length === 2 && segments[1] === 'leitstand') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }
      await handleLeitstand(res, {
        dataDir,
        getChats,
        getMissions,
        getApprovalStore,
        getGrantStore,
        getTriggers,
        getRunner,
        chatAbortControllers,
        importSqlite,
        sinceParam: url.searchParams.get('since'),
      });
      return;
    }

    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    if (segments.length === 2 && segments[1] === 'projects') {
      handleProjects(res, rootDir);
      return;
    }
    if (segments.length === 2 && segments[1] === 'apps') {
      handleAppsList(res, dataDir, bundledAppsDir);
      return;
    }
    if (segments.length === 2 && segments[1] === 'sessions') {
      handleSessions(res, rootDir, url.searchParams.get('project'));
      return;
    }
    if (segments.length === 5 && segments[1] === 'session' && segments[4] === 'digest') {
      await handleDigest(res, rootDir, redact, cache, segments[2], segments[3]);
      return;
    }
    if (segments.length === 5 && segments[1] === 'session' && segments[4] === 'artifacts') {
      handleArtifactsManifest(res, dataDir, segments[2], segments[3]);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  // THE TOKEN IS ONLY GIVEN AWAY OVER LOOPBACK.
  //
  // index.html normally carries the instance token in a meta tag, which is
  // how the browser on this machine gets it without anyone typing it. Over
  // --lan that would hand the token to everyone on the network who loads the
  // page, and the token would protect nothing — the QR code would be
  // theatre. A request that did not come from this machine gets the page
  // WITHOUT the token and has to bring one (the QR puts it in the URL).
  // The instance token goes into the served page only when NOBODY could be
  // in between. Over --lan that means never: isLoopbackRequest reads the TCP
  // peer, and a reverse proxy or an ssh -L tunnel on this machine connects as
  // 127.0.0.1 while forwarding for someone else — it would hand the full
  // admin token to whoever is behind it. (Codex' review.) So in LAN mode the
  // page is served token-less and the local browser gets the token in the
  // URL fragment when the CLI opens it (see bin/cli.mjs), the same way the
  // phone does — a fragment never reaches the server or a proxy log.
  const mayInjectToken = !lanAddress && isLoopbackRequest(req);
  serveStatic(res, webDist, url.pathname, mayInjectToken ? instanceToken : null);
}

/**
 * Starts the local API/static server. Binds to 127.0.0.1 only.
 * Resolves once listening, with the running http.Server, its base URL, and
 * this installation's instance token (see src/server/token.mjs — every /api/*
 * request must carry it in the `x-kaprek-token` header).
 *
 * ============================================================================
 * SECURITY (permissionMode / allowedTools defaults — read before changing):
 *
 * Every chat turn (POST /api/chat/turn) runs the user's own local `claude`
 * CLI as a subprocess (src/harness/claude-code.mjs) with the SAME rights
 * that CLI already has on this machine: Bash, Edit, Write, network access —
 * whatever the CLI's own permission system allows. There is NO sandbox
 * around it here; `cwd` is a dedicated <dataDir>/workspace directory, but
 * that only sets a starting directory, it does not fence off the rest of
 * the filesystem, and `claude -p` (non-interactive/headless mode) skips the
 * CLI's own workspace-trust dialog entirely.
 *
 * permissionMode defaults to 'default' (NOT 'bypassPermissions' or
 * 'acceptEdits') and allowedTools defaults to null (the CLI's own default
 * tool set, but set explicitly here rather than left implicit) so that, at
 * minimum, this server does not itself widen what the agent can already do.
 * That is a floor, not a fence: a real sandbox/policy layer (OS-level
 * confinement, an allowlist enforced independent of the CLI, approval UI)
 * is a prerequisite before this server is exposed to anyone other than the
 * single local user who already trusts their own CLI — see the "Zwingende
 * Sicherheitsgrenze" section of ccview-docs/codex-review-tag1.md and the
 * P0/P1 security recommendations in ccview-docs/grok-review-tag1.md.
 * ============================================================================
 */
export function startServer({
  port = 0,
  rootDir,
  redact = true,
  webDist,
  dataDir = getAppDir(),
  importSqlite,
  tmpRoot = path.join(os.tmpdir(), 'claude'),
  // An EXPLICITLY injected harness (tests hand a FakeAdapter here) runs
  // every chat regardless of the chat's stored engine; when these keep
  // their defaults, the chat's engine picks the harness from the registry
  // (see resolveChatHarness below).
  harness = DEFAULT_HARNESS,
  harnessName = DEFAULT_HARNESS_NAME,
  permissionMode = 'default',
  allowedTools = null,
  approvalTimeoutMs = APPROVAL_DEADLINE_INTERACTIVE_MS,
  unattendedApprovalTimeoutMs = APPROVAL_INBOX_TTL_MS,
  // The wall clock a CHAT turn runs under, and therefore the ceiling every
  // interactive deadline is capped to (see effectiveApprovalDeadline).
  // Overridable because that cap is only checkable end to end if a test can
  // make the clock the nearer of the two limits; the default is exactly what
  // the harness would have used anyway.
  chatAbsoluteTimeoutMs = CHAT_ABSOLUTE_TIMEOUT_MS,
  // How the relay finds its peer CLIs. Overridable so a test can hand it
  // stubs: a relay test that resolved the real drivers would spawn real,
  // billed CLIs, which is not something a test suite gets to do.
  getPeerDriver = getRegisteredPeerDriver,
  bundledAppsDir = DEFAULT_BUNDLED_APPS_DIR,
  // The engine registry behind /api/engines and per-chat harness selection.
  // Overridable so a test can hand it fake engines — a registry test that
  // resolved the real ones would spawn real, billed CLIs.
  engineRegistry = { getEngine, listEngines },
  // How a council peer is actually reached. Injected for the same reason the
  // engine registry is: a test must be able to exercise the automatic
  // council without spawning somebody's real CLI, and an automatic feature
  // that starts processes on its own is exactly the kind that must never do
  // so during a test run by accident.
  makeCouncilAskPeer = makeAskPeer,
  // Opt-in LAN access, off unless the CLI was started with --lan. Everything
  // else about the server is unchanged: the instance token is still required
  // on every /api/* request, and the Host check still only accepts this
  // machine's own addresses.
  lan = false,
  // Injected so a test can pretend to be on a network without having one.
  lanAddressOf = firstLanAddress,
  // Repoints all four /api/resume/* session stores at this home directory
  // instead of the real one. Used by tests, which must never scan the
  // machine's actual ~/.claude, ~/.codex, ~/.grok, ~/.kimi-code. Applied
  // before --dir below, so --dir's claudeProjects override still wins for
  // that one store.
  resumeHome = null,
} = {}) {
  const cache = createLruCache(DIGEST_CACHE_SIZE);
  // Set for real once listen() resolves below (port:0 means an OS-assigned
  // ephemeral port); the Host-header check needs the actual bound port, not
  // the requested one.
  let boundPort = port;

  // Read (or created on first ever start) before anything can serve a request.
  // registerSecret() makes it redactable everywhere redactSecrets() runs — the
  // chat store's write path included (see run.mjs::sanitizeText) — so a token
  // that ever ends up in a prompt, a tool input or a CLI reply is stored as
  // [REDACTED] instead of verbatim in a transcript on disk.
  const instanceToken = ensureInstanceToken(dataDir);

  // /api/resume/* reads all four agent CLIs' session stores and can open a
  // terminal tab for one of them (see src/resume/scan.mjs, src/resume/launch.mjs).
  // Wired once here, where dataDir is fixed, same as the getX() closures below.
  // resumeHome (tests) repoints all four stores; --dir/rootDir then overrides
  // claudeProjects on top of that, so the viewer and Claude-resume always
  // agree on which projects directory is "the" one — setStoreRoots() applies
  // home first and the named override second, in that order internally.
  setResumeStoreRoots({ home: resumeHome, claudeProjects: rootDir });
  setResumeCacheDir(path.join(dataDir, 'resume-cache'));
  const handleResumeRoutes = createResumeHandler({
    scanAll: (opts) => scanResumeSessions({ ...opts, dataDir }),
    resumeSession: (session, opts) => launchResumeSession(session, { ...opts, dataDir, launchDir: path.join(dataDir, 'resume-cache', 'launch') }),
    readJsonBody,
    sendJson,
  });

  // /api/handover: the account-switch protocol, and the button that starts
  // one fresh session per handover (see src/handover/service.mjs).
  const handleHandoverRoutes = createHandoverHandler({
    overview: (opts) => handoverOverview(dataDir, opts),
    startHandovers: (opts) => startHandovers({ ...opts, dataDir }),
    scanAll: (opts) => scanResumeSessions({ ...opts, dataDir }),
    confirmFromSessions: (sessions) => confirmFromSessions(dataDir, sessions),
    loginOrg: () => loginOrgFrom(),
    readJsonBody,
    sendJson,
  });

  // A SECOND token, for the phone, that may do exactly one thing.
  //
  // The QR was described as "answer approvals from your phone" and carried
  // the instance token, which authorises every route there is — including
  // PUT /api/notify, whose whole job is to run a command. Someone who
  // scanned that QR, or later picked up the phone, could point the notifier
  // at powershell and wait for the next question. Codex' review found this
  // and it is the worst thing in today's code.
  //
  // So the QR carries this instead: generated per run, never written to
  // disk, and accepted on the approval routes and nowhere else. Losing it to
  // a restart is the point — a token that outlives the evening it was shown
  // on a screen is a key under the doormat.
  const approvalToken = lan ? crypto.randomBytes(24).toString('base64url') : null;


  registerSecret(instanceToken);

  // Board is opened lazily on first access to a board route, not eagerly at
  // startup — most invocations of this server never touch the board, and
  // openBoard() replays the whole events.jsonl log.
  let board = null;
  function getBoard() {
    if (!board) board = openBoard(dataDir);
    return board;
  }

  // Missions, same lazy pattern as the board: only ever written through this
  // server's own routes, so one cached projection stays truthful.
  let missionStore = null;
  function getMissions() {
    if (!missionStore) missionStore = openMissions(dataDir);
    return missionStore;
  }

  // Plans are re-opened per call rather than cached, for the same reason
  // getChats() is (below): runTurn registers a plan through its OWN store
  // instance the moment an agent writes one, so a cached projection here
  // would miss it.
  //
  // The allowed roots are evaluated per access, never captured: a plan may
  // live in kaprek's own data dir or in a mission's working directory, and
  // missions come and go while the server runs. Everything else on the disk
  // is off limits — see openPlans' own doc comment for why that check also
  // runs on reads and writes, not just on registration.
  function getPlans() {
    return openPlans(dataDir, {
      allowedRoots: () => [dataDir, ...getMissions().list().map((mission) => mission.cwd).filter(Boolean)],
    });
  }

  // Unlike getBoard() above, this deliberately does NOT cache one openChats()
  // instance: src/orchestrator/run.mjs::runTurn() opens its OWN openChats()
  // instance internally to append a turn's events, entirely separate from
  // whatever instance this route handler holds. A cached instance here would
  // hold a stale in-memory projection the moment a turn (running through
  // runTurn's own instance) writes past it — the two would silently
  // disagree about what a chat contains. Re-opening (a full replay of
  // <dataDir>/chats/*/events.jsonl) on every call keeps this handler reading
  // the same source of truth runTurn just wrote to; the local, single-user,
  // JSONL-backed I/O involved makes that cost negligible.
  function getChats() {
    return openChats(dataDir);
  }

  // Consultations are re-opened per call for the same reason plans are: the
  // council runner writes through its own instance from a background job
  // that outlives the request which started it.
  function getConsultations() {
    return openConsultations(dataDir);
  }

  // The automatic council. Built once, because unlike the stores it holds
  // live state: which consultations this process is driving, and how to
  // abort them.
  let council = null;
  function getCouncil() {
    if (!council) {
      council = createCouncilRunner({
        getConsultations,
        readConfig: () => readCouncil(dataDir),
        availablePeerIds: () => availablePeerIds({ engineIds: engineRegistry.listEngines().map((engine) => engine.id) }),
        makeAskPeer: (options) => makeCouncilAskPeer({ ...options, dataDir }),
        timeoutMs: PEER_TURN_TIMEOUT_MS,
        log: (message) => console.log(message),
      });
    }
    return council;
  }

  // The apps installed right now, re-read per call rather than cached: an app
  // can be added or removed while the server runs, and both answers below are
  // authorization inputs — a stale one would either grant a trigger an app
  // that is gone or refuse one that was just installed. Each call reads a
  // handful of small JSON files (see loadApps()).
  function installedAppIds() {
    const { apps } = loadApps({ bundledDir: bundledAppsDir, dataDir });
    return new Set(apps.map((app) => app.manifest.id));
  }

  /** Which app truly provides a tool id, per the manifests on disk (see loader.mjs::resolveToolOwnership) — the trigger policy's authorization input, never the tool's name. */
  function appIdForTool(toolId) {
    const { apps } = loadApps({ bundledDir: bundledAppsDir, dataDir });
    return resolveToolOwnership(apps).owners.get(toolId) ?? null;
  }

  // Trigger registry, opened lazily like the board above (most invocations
  // never touch it either). `knownAppIds` is what makes an appScope entry
  // checkable: it may only name an app that is actually installed.
  let triggers = null;
  function getTriggers() {
    // `conditionBaseDir` (P7): a trigger condition's RELATIVE path is
    // resolved against the dedicated workspace at save time and stored
    // absolute — triggers have no missionId of their own, so the workspace
    // (the same cwd every trigger turn runs in) is the base here; see
    // src/triggers/condition.mjs.
    if (!triggers) triggers = openTriggers(dataDir, { knownAppIds: installedAppIds, conditionBaseDir: workspaceDir });
    return triggers;
  }

  // The durable approval inbox (see approval-store.mjs), opened lazily like
  // the board and the registry above — creating it reads, and possibly
  // rewrites, <dataDir>/approvals.json, which most invocations never need.
  // Once opened it is shared by BOTH approval paths: a chat turn's questions
  // and a trigger's. One store, one file, one place GET /api/approvals reads.
  let approvalStore = null;
  // The standing-grant log (see grants.mjs), same lazy one-per-data-dir
  // pattern as the approval inbox above.
  let grantStore = null;
  function getApprovalStore() {
    if (!approvalStore) approvalStore = createApprovalStore({ dataDir });
    return approvalStore;
  }

  // P6a: one grant store per data dir, opened lazily like the approval
  // store. Its salt file (grants.salt) is drawn once per installation and
  // survives restarts — a per-process salt would orphan every standing
  // grant at every restart, the opposite of "standing".
  function getGrantStore() {
    if (!grantStore) grantStore = createGrantStore({ dataDir });
    return grantStore;
  }

  /**
   * The reactivation answer (K2): a HUMAN reply to a grant's one owed
   * question. Allow confirms — the grant's binding posture moves to the
   * current ceiling and it acts again; deny discards — revocation as an
   * event, the record stays readable, reason says why. Called only from
   * handleApprovalDecision (never from a deadline or turn-end cleanup), so
   * an unanswered question is nobody's verdict.
   */
  function resolveStanding(chatId, standing, allow) {
    const grantStore = getGrantStore();
    if (!allow) {
      grantStore.revoke(standing.id, 'reactivation-discarded');
      return;
    }
    const policy = loadPolicyFailOpen(dataDir);
    let missionPosture = null;
    try {
      const missionId = getChats().get(chatId)?.missionId ?? null;
      missionPosture = missionId ? (getMissions().get(missionId)?.posture ?? null) : null;
    } catch {
      missionPosture = null;
    }
    const ceiling = effectivePosture({ global: policy.posture, mission: missionPosture });
    grantStore.reconfirm(standing.id, { posture: ceiling });
  }

  // Same dedicated workspace a chat turn's cwd already is (see
  // handleChatTurn) — a heartbeat trigger's checklistPath is read from here
  // (src/workspace/fs.mjs), and it's the harness's cwd for every trigger-
  // started turn too.
  const workspaceDir = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Resolved once at start. With --lan on a machine that has no network this
  // stays null, and the Host check keeps accepting loopback only — binding
  // wide with no address to name would be an open door nobody can find, and
  // pretending otherwise in the QR would be worse.
  const lanAddress = lan ? lanAddressOf() : null;

  /**
   * Delivers one approval frame for `chatId`: to the stream watching that
   * exact chat if there is one, otherwise to every open stream (see
   * `approvalStreams` below for why that is both safe and necessary). Resolves
   * even when nothing is listening — the approval still exists server-side and
   * still auto-denies on the timeout.
   */
  function deliverApprovalFrame(chatId, frame) {
    const dedicated = chatSseQueues.get(chatId);
    if (dedicated) return dedicated(frame);
    return Promise.all([...approvalStreams].map((enqueue) => enqueue(frame)));
  }

  /**
   * Where an approval question comes from, for the dialog's own "From trigger:
   * nightly-check" line (see web/src/lib/approvals.ts::approvalSourceLabel).
   * Best-effort: a chat that cannot be read yields null, and the dialog then
   * simply shows no origin rather than the request failing over a label.
   */
  function describeApprovalSource(chatId) {
    try {
      const chat = getChats().get(chatId);
      return {
        kind: chat.origin === 'trigger' ? 'trigger' : 'chat',
        triggerId: chat.triggerId ?? null,
        title: chat.title ?? null,
      };
    } catch {
      return null;
    }
  }

  // The trigger runner, opened lazily and started once listen() resolves
  // (see below), stopped when the server closes. `makeUiApprovalHandler`
  // reuses the SAME makeApprovalHandler() a normal chat turn uses — see the
  // module doc comment further down — so a question/review trigger's approval
  // reaches whichever client is currently streaming (see
  // deliverApprovalFrame). `hasApprovalClient` is the matching gate: with no
  // stream open at all, such a trigger does not fire in the first place
  // instead of raising a question into the void. A 'notify' trigger never
  // calls any of this — its own self-contained policy decider (see
  // runner.mjs::notifyPolicyHandler()) needs nothing from here.
  let runner = null;
  function getRunner() {
    if (!runner) {
      runner = createTriggerRunner({
        dataDir,
        triggers: getTriggers(),
        runTurn,
        harness,
        harnessName,
        cwd: workspaceDir,
        permissionMode,
        // The notify policy's authorization input: which app REALLY provides a
        // tool, read from the manifests rather than from the tool's name (see
        // runner.mjs::notifyPolicyHandler).
        resolveToolApp: appIdForTool,
        hasApprovalClient: () => approvalStreams.size > 0,
        // The inbox is what lets an unattended question/review trigger fire
        // at all (see runner.mjs::approvalCapability). `hasApprovalClient`
        // above stays wired: it is still the honest answer for a runner
        // asked what it would do WITHOUT one, and the SSE broadcast below is
        // still the fastest path to a browser that happens to be open.
        approvalStore: getApprovalStore(),
        // The deadline the handler below actually enforces, so the runner can
        // size the turn's never-pausing wall clock around THIS number rather
        // than around the default constant. Passing a longer
        // unattendedApprovalTimeoutMs used to move only the auto-deny and
        // leave the wall clock at 8h45m, which would kill the turn before its
        // own approval could ever lapse (panel Fix-Runde 1, M5).
        approvalDeadlineMs: unattendedApprovalTimeoutMs,
        releaseApprovals: (chatId) => cancelApprovalsForChat(pendingApprovals, chatId, getApprovalStore(), 'run-aborted'),
        makeUiApprovalHandler: uiApprovalHandlerFor,
        // A trigger turn is BACKGROUND. When the daily budget
        // is spent, this closure's verdict makes the runner SKIP the run
        // (runs.jsonl line with skipped: 'budget') — no question at 3am,
        // never a mid-run cap. Trigger runs have no mission binding, so only
        // the GLOBAL default (policy.json budget.defaultDailyUsd) can bound
        // them here.
        checkBudget: () => {
          const policyForBudget = loadPolicyFailOpen(dataDir);
          const verdict = dailyBudgetCheck({ dataDir, policy: policyForBudget, mission: null, chatList: getChats().list(), missions: getMissions().list() });
          if (!verdict.applies || !verdict.exceeded) return { allowed: true };
          return {
            allowed: false,
            reason: budgetStandText({ spentKnownUsd: verdict.knownUsd, budgetUsd: verdict.budgetUsd, unknownRuns: verdict.unknownRuns }),
            budgetUsd: verdict.budgetUsd,
            spentKnownUsd: verdict.knownUsd,
            unknownRuns: verdict.unknownRuns,
          };
        },
      });
    }
    return runner;
  }

  /**
   * The approval handler an unattended turn gets: trigger turns, and relay
   * steps that were given tools. One definition, two callers — a second copy
   * of this is a second place for the deferred/interactive distinction to
   * drift.
   */
  function uiApprovalHandlerFor(chatId, { turnDeadlineAt = null, mode = 'interactive', triggerId = null, approvalTimeoutMs: overrideTimeoutMs = null } = {}) {
    return makeApprovalHandler({
      chatId,
      mode,
      triggerId,
      // The instant this turn's wall clock kills it, handed down by the
      // runner because only it knows when the turn started. Caps every
      // deadline an INTERACTIVE handler publishes (see
      // effectiveApprovalDeadline); a deferred question outlives the turn by
      // design and is not capped to it.
      turnDeadlineAt,
      enqueue: (frame) => deliverApprovalFrame(chatId, frame),
      pendingApprovals,
      // Two different meanings behind one parameter. Deferred: how long the
      // filed question stays answerable in the inbox, nothing is waiting
      // (APPROVAL_INBOX_TTL_MS). Interactive, which for a trigger means
      // someone pressed "run now" and is watching the dialog: the ordinary
      // ten minutes a person gets.
      // A relay step is interactive AND unattended: its own process waits,
      // but no person is watching a dialog, so it gets the long window.
      approvalTimeoutMs: overrideTimeoutMs ?? (mode === 'deferred' ? unattendedApprovalTimeoutMs : approvalTimeoutMs),
      approvalStore: getApprovalStore(),
      describeSource: describeApprovalSource,
      onDeferred: ({ entry, request }) => {
        // The address a person can actually reach: the LAN one when --lan is
        // on, since a notification that points at 127.0.0.1 is useless on
        // the phone it just arrived on.
        const answerUrl = `${lanAddress ? `http://${lanAddress}:${boundPort}` : `http://127.0.0.1:${boundPort}`}/#/approvals`;
        const question = entry.description ?? request.description ?? `${request.toolName ?? 'An agent'} is waiting for a decision.`;
        void notify({
          dataDir,
          text: `${question}\n\nAnswer: ${answerUrl}`,
          context: { chatId: entry.chatId, toolName: entry.toolName, source: entry.source, url: answerUrl },
          log: (message) => console.log(message),
        });
      },
    });
  }

  // The relay dispatcher, opened lazily like everything else here. It is
  // wired to the SAME limits the triggers answer to: its turns count against
  // the shared unattended ceiling, and its chats count as busy, because a
  // relay turn spends the same money on the same account and writes into the
  // same transcripts. A second budget for a second kind of unattended turn
  // would be a ceiling with a door in it.
  let relay = null;
  function getRelay() {
    if (!relay) {
      relay = createRelayDispatcher({
        dataDir,
        getChats,
        approvalStore: getApprovalStore(),
        getPeerDriver,
        canStartTurn: () => {
          const runner = getRunner();
          return runner.canStartFollowUp('relay');
        },
        resolveCwd: relayCwdFor,
        onTurnStart: (chatId) => relayChatIds.add(chatId),
        onTurnEnd: (chatId) => relayChatIds.delete(chatId),
        // The relay's Claude turns run through the ordinary harness, with no
        // tools at all: in v1 Claude is here to READ the other agent's text
        // and say what is wrong with it. Anything that acts on the world goes
        // through the approval path, and an unattended review turn is not the
        // place to open that door.
        // One relay step that runs as a full harness turn — Claude or Codex,
        // resolved through the same registry an ordinary chat turn uses. The
        // engine is not a property of the relay, it is what the recipe's step
        // asked for.
        runHarnessTurn: async ({ chatId, prompt, signal, engine = DEFAULT_HARNESS_NAME, tools = 'none' }) => {
          let stepHarness = harness;
          let stepHarnessName = harnessName;
          // Unlike a chat turn, a relay step's engine is NAMED by the recipe
          // rather than defaulted from the chat. So anything other than the
          // default engine is resolved through the registry even when a
          // harness was injected: a recipe naming codex must never quietly
          // run on claude because codex was missing. An engine the registry
          // does not know is an error, never a fallback.
          if (engine !== DEFAULT_HARNESS_NAME) {
            const entry = engineRegistry.getEngine(engine);
            if (!entry) throw new Error(`this recipe asks for the engine "${engine}", which is not installed`);
            stepHarness = { startTurn: entry.startTurn };
            stepHarnessName = engine;
          }

          // Where the step works. A relay inside a mission runs in that
          // mission's directory, so an 'apply' step writes where the project
          // is rather than into kaprek's scratch workspace. The same path is
          // named in the prompt (see buildPeerPrompt), because "make the
          // change" is not actionable without knowing where.
          const cwd = relayCwdFor(chatId);

          const result = await runTurn({
            dataDir,
            chatId,
            text: prompt,
            harness: stepHarness,
            harnessName: stepHarnessName,
            cwd,
            permissionMode,
            // v1's rule, now per step: a step that did not ask for tools gets
            // none. A step that did gets the CLI's own default set, and every
            // action it takes goes through the approval handler below.
            allowedTools: tools === 'full' ? allowedTools : [],
            absoluteTimeoutMs: chatAbsoluteTimeoutMs,
            signal,
            origin: 'relay',
            silent: false,
            // A relay step's approval goes in the inbox and the step WAITS for
            // it — interactive, not deferred, with the unattended window.
            //
            // Deferred means "nobody is waiting": the turn ends, and an allow
            // is replayed later as a fresh turn. That is right for a trigger
            // and wrong here, twice over. Somebody IS waiting — the step's
            // own CLI process is blocked on the question — and the replay
            // runs on the default engine, so the live M2 run answered "yes"
            // to a codex file write and got three claude turns that failed
            // (`claude-code/trigger/error` in runs.jsonl). The step stays
            // parked on its question instead, and the answer reaches the
            // process that asked it.
            //
            // Honest limit: the question lives as long as the relay turn
            // does. An overnight batch waits for the wall clock, not for
            // 24 hours.
            ...(tools === 'full'
              ? {
                  onApprovalRequest: uiApprovalHandlerFor(chatId, {
                    mode: 'interactive',
                    approvalTimeoutMs: unattendedApprovalTimeoutMs,
                    turnDeadlineAt: Date.now() + chatAbsoluteTimeoutMs,
                  }),
                }
              : {}),
          });
          if (result.error) throw new Error(result.error.message);
          const text = lastAssistantText(chatId);
          return parseRelayAnswer(text, result);
        },
        log: (message) => console.log(message),
      });
    }
    return relay;
  }

  // Chats a relay turn is writing into right now. Same job as the runner's
  // own set: a chat is one conversation, so a typed turn must not land in the
  // middle of a handoff.
  const relayChatIds = new Set();

  /**
   * Where a relay step for this chat works: the mission's directory when the
   * chat belongs to one, the shared workspace otherwise. Fail-closed — a
   * mission this store cannot resolve gets the workspace, never someone
   * else's directory.
   */
  function relayCwdFor(chatId) {
    try {
      const missionId = getChats().get(chatId).missionId;
      if (missionId) return getMissions().get(missionId).cwd ?? workspaceDir;
    } catch {
      // Unknown chat or mission: the workspace is the safe answer.
    }
    return workspaceDir;
  }

  /**
   * The memory scope a chat writes and reads in.
   *
   * The tree is created on first use — mission:<id> under
   * project:<directory> under person:local — and the scope returned is the
   * PROJECT. Two missions in one codebase have to share what they learn, and
   * visibility only runs upwards.
   *
   * A chat with no mission gets NULL, and that is deliberate. Memory belongs
   * to a body of work; a one-off question in a scratch chat has no business
   * writing into a project's memory, and no business reading one either.
   */
  function memoryScopeForChat(chatId, mission = null) {
    // The mission first, because on a chat's FIRST turn there is no chat yet
    // to look one up from: runTurn creates it. Resolving through the chat
    // only worked from the second turn onwards, which meant the turn that
    // learns the most — the first — was the one turn with no memory at all.
    if (!mission) {
      try {
        const missionId = getChats().get(chatId).missionId;
        if (!missionId) return null;
        mission = getMissions().get(missionId);
      } catch {
        return null;
      }
    }
    if (!mission) return null;

    try {
      const memory = openMemory(dataDir);
      // 'local' rather than a name: kaprek does not know who is sitting
      // there, and inventing an identity to hang a tree off would be the
      // wrong kind of guess. M6's family setup is where a person gets a name.
      memory.addScope({ id: 'person:local' });
      const projectId = `project:${path.basename(mission.cwd ?? 'workspace')}`;
      memory.addScope({ id: projectId, parent: 'person:local' });
      // The mission exists in the tree as the place this turn is happening…
      memory.addScope({ id: `mission:${mission.id}`, parent: projectId });
      // …but what gets LEARNED belongs to the project, not to the errand.
      // Visibility runs upwards only, so a fact written into mission A would
      // be invisible to mission B in the same codebase — which is exactly
      // the case M3 exists to serve. A mission is a task; a project is where
      // knowledge stays.
      return projectId;
    } catch (err) {
      // A tree that cannot be built means a turn without memory, never a
      // turn that writes somewhere unintended.
      console.warn(`memory: could not resolve a scope for chat ${chatId} (${err.message})`);
      return null;
    }
  }

  /** The last thing the assistant said in this chat — a relay turn's actual output. */
  function lastAssistantText(chatId) {
    try {
      const events = getChats().events(chatId);
      const last = [...events].reverse().find((event) => event.kind === 'assistant');
      return last?.text ?? '';
    } catch {
      return '';
    }
  }

  // One AbortController per chat with an in-flight turn, keyed by chatId —
  // lets POST /api/chat/<id>/cancel reach across requests to interrupt the
  // SSE request currently streaming that chat's turn.
  const chatAbortControllers = new Map();

  // One entry per in-flight tool-use approval, keyed by
  // approvalKey(chatId, request_id) — server-WIDE (not per-chat), and the
  // key is composite because the CLI numbers requests from 1 per turn, so
  // bare request_ids collide across chats. POST /api/approvals/<id>
  // requires chatId in its body for the same reason; see
  // makeApprovalHandler()/handleApprovalDecision()/
  // cleanupApprovalsForChat() above.
  const pendingApprovals = new Map();

  // One live SSE enqueue() function per chatId currently being streamed by
  // the trigger fire route below (POST /api/triggers/<id>/fire) — lets
  // getRunner()'s makeUiApprovalHandler find "is anyone actually watching
  // this trigger-started chat right now" without the runner needing to know
  // anything about HTTP/SSE itself.
  const chatSseQueues = new Map();

  // EVERY open SSE stream, whatever opened it (a chat turn or a manual trigger
  // fire). Two jobs, both for the unattended-approval problem (see
  // runner.mjs::approvalCapability):
  //
  //  1. `approvalStreams.size > 0` is the runner's hasApprovalClient() — the
  //     gate that keeps a tick-driven question/review trigger from starting a
  //     turn whose approval nobody could ever answer.
  //  2. It is where an approval for a chat NOBODY is streaming gets delivered.
  //     A background trigger creates its own fresh chat, so `chatSseQueues`
  //     never has an entry for it and the question used to go to a no-op. It
  //     is now broadcast to whatever streams are open instead.
  //
  // Broadcasting is safe because an approval frame carries its own `chatId`
  // and the answer must send that same chatId back (see approvalKey() and
  // web/src/lib/approvals.ts::buildApprovalAnswer) — a client can therefore
  // answer a question about a chat it is not itself watching, and cannot
  // accidentally answer for the wrong one. It is deliberately NOT a new
  // protocol: same `{type:'approval', chatId, …}` frame, more recipients.
  const approvalStreams = new Set();

  const server = http.createServer((req, res) => {
    handleRequest(req, res, {
      rootDir,
      redact,
      webDist,
      cache,
      port: boundPort,
      dataDir,
      importSqlite,
      getBoard,
      getMissions,
      getPlans,
      getCouncil,
      getConsultations,
      handleResumeRoutes,
      handleHandoverRoutes,
      memoryScopeForChat,
      lanAddress,
      approvalToken,
      tmpRoot,
      getChats,
      harness,
      harnessName,
      engineRegistry,
      chatAbortControllers,
      permissionMode,
      allowedTools,
      pendingApprovals,
      approvalTimeoutMs,
      chatAbsoluteTimeoutMs,
      getApprovalStore,
      getGrantStore,
      resolveStanding,
      getRelay,
      isRelayChatRunning: (chatId) => relayChatIds.has(chatId),
      getTriggers,
      getRunner,
      chatSseQueues,
      approvalStreams,
      describeSource: describeApprovalSource,
      instanceToken,
      bundledAppsDir,
    }).catch((err) => {
      // The message stays out of the response body: an internal error can
      // carry filesystem paths or whatever a dependency put in its throw,
      // and this is the one route where ANY unhandled error surfaces. Log
      // locally, answer generically (launch review, low finding).
      console.error('[kaprek] internal error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
  });

  // The shutdown work below is asynchronous (the approval store's write, the
  // council and relay recording how their runs ended), while 'close' and
  // server.close()'s callback fire synchronously, before any of it lands.
  // `closed` settles once it has: whoever deletes the data directory after a
  // close (every test's afterEach) awaits it, or races the store's temp-file
  // write — on Windows that surfaced as a sporadic ENOTEMPTY. Never rejects.
  let settleClosed;
  const closed = new Promise((resolve) => {
    settleClosed = resolve;
  });

  // The runner's own tick timer is unref()'d (see runner.mjs::start()), so
  // it never keeps this process alive on its own — but it must still be
  // stopped when the server closes, so a test's afterEach (which always
  // closes the server) leaves no dangling interval behind either.
  server.on('close', () => {
    if (runner) runner.stop();
    const shutdownWork = [];
    // A consultation is a pair of CLI processes reading a repo. Left alone
    // they outlive the server that started them, invisibly — so the shutdown
    // aborts them and each records how it ended.
    if (council) shutdownWork.push(council.stopAll('kaprek is shutting down').catch(() => {}));
    // Same for a relay mid-handoff. Without this it kept dispatching after
    // the server closed — in the suite that showed up as a run writing its
    // gate question into a directory the test had already deleted, which is
    // the same bug wearing a test's clothes.
    if (relay) shutdownWork.push(relay.stopAll('kaprek is shutting down').catch(() => {}));
    // P1: a graceful shutdown withdraws every question still open, over the
    // store's own list of pending ids — with `cancelled/shutdown` on the
    // record instead of a pending entry that only the NEXT start could
    // mark dead. That next-start marking (interactive pending -> expired
    // 'process gone' in loadFromDisk) stays exactly as it is: it is what a
    // CRASH leaves behind, where no shutdown code ran. Not awaited here —
    // 'close' is synchronous; the store queues the write and logs if it
    // fails, and `closed` is how a caller waits for it.
    if (approvalStore) shutdownWork.push(approvalStore.cancelOpen({ reason: 'shutdown' }).catch(() => {}));
    Promise.all(shutdownWork).then(() => settleClosed());
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Bound to the world only when there is an address to name. --lan on a
    // machine with no network printed "still listening on localhost only"
    // and then listened everywhere anyway — the message was right and the
    // socket was not, which is the worse half to get wrong. (Grok's review.)
    server.listen(port, lanAddress ? '0.0.0.0' : '127.0.0.1', () => {
      const addr = server.address();
      boundPort = addr.port;
      getRunner().start();
      // Anything still marked running belongs to a process that is gone. It
      // is marked interrupted and never re-asked: nobody knows whether those
      // peers answered, and asking again spends real turns on a question
      // that may already have one. Same rule the relay follows for a
      // dispatch that was in flight at a crash.
      try {
        const stranded = getConsultations().interruptRunning();
        if (stranded.length > 0) console.log(`[kaprek] ${stranded.length} consultation(s) were interrupted by a restart`);
      } catch (err) {
        console.warn(`[kaprek] could not check for interrupted consultations: ${err.message}`);
      }
      // `token` is returned for the process that STARTED the server (the CLI,
      // a test) — it is deliberately not printed anywhere by default; see
      // token.mjs on why it never goes into a log line. `runner` comes back
      // for the same caller: a test needs to reach fireTrigger() the way a
      // background tick does (no HTTP route does that — POST .../fire is
      // always cause.origin 'user'), and waiting on a real 60-second timer is
      // not a test.
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        // What a phone would have to open. Null without --lan, which is what
        // the CLI keys its QR code and its warning line off.
        lanUrl: lanAddress ? `http://${lanAddress}:${addr.port}` : null,
        token: instanceToken,
        // What the QR should carry: enough to answer a question, and nothing
        // else. Null without --lan, because there is no phone to give it to.
        approvalToken,
        runner: getRunner(),
        // Settles after a close once the shutdown's own writes have landed
        // (see the 'close' handler above) — the point after which the data
        // directory is safe to delete.
        closed,
      });
    });
  });
}
