// Orchestrator — translates one chat turn into a harness call and a chat-
// store transcript. There is NO turn loop here: a harness's startTurn()
// (see src/harness/adapter.mjs) already runs a full CLI turn end to end and
// resolves once; the orchestrator's job is to feed it a prompt, fan its
// normalized events out into src/chats/store.mjs (in the exact shape
// src/parser/parse.mjs::digestSession() produces, so the existing chat UI
// renders a live turn with zero new components), and log cost/usage to
// runs.jsonl (see runs.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChats } from '../chats/store.mjs';
import { appendRun } from './runs.mjs';
import { redactSecrets, truncate } from '../parser/parse.mjs';
import { EXTERNAL_RULE, hasExternal } from '../parser/external.mjs';
import { writeMcpConfig, cleanupMcpConfig } from '../apps/mcp-config.mjs';
import { writeHarnessSettings, mergeAskList, PROFILE_CLI_MODE } from '../harness/settings.mjs';
import { readKnownTools, learnTools } from '../harness/knownTools.mjs';
import { buildModePrompt, PLAN_MODES } from '../plans/prompt.mjs';
import { parseQuiz } from '../plans/quiz.mjs';
import { parseFindings } from '../plans/findings.mjs';
import { openPlans } from '../plans/store.mjs';
import { openMemory } from '../memory/store.mjs';
import { buildMemoryPrompt, parseRemember } from '../memory/protocol.mjs';
import { buildCheckpoint, buildRehydrationPrompt, readCheckpoint, shouldCheckpoint, wasCompacted, writeCheckpoint } from '../memory/checkpoint.mjs';
import { buildRulesPrompt, openPolicy } from '../memory/policy.mjs';
import { loadPolicyFailOpen } from '../policy/policy.mjs';
import { evaluateHardDenials, hardDenialsOf, cliDenyRules } from '../policy/guards.mjs';
import { loadAccounts } from '../accounts/config.mjs';
import { chooseSession, bindSessionAccount } from '../accounts/session.mjs';
import { snapshotFromRateLimit } from '../harness/probe-account.mjs';
import { writeQuota } from '../proxy/store.mjs';

// Same defaults as src/parser/parse.mjs::digestSession() — a live chat turn
// must never persist or stream more content, or leak a secret a reloaded
// historical transcript would already have redacted (see
// truncateEvent()/redactSecrets() there). Kept as separate constants (not
// re-exported from parse.mjs) since they're runTurn()'s own defaults, only
// coincidentally identical.
const DEFAULT_MAX_TEXT_LEN = 4000;
const DEFAULT_MAX_TOOL_LEN = 1500;

// This file lives at <packageRoot>/src/orchestrator/run.mjs — derived here
// (not passed in) so callers that already know dataDir don't also have to
// pass packageRoot/the MCP server's own script path just to get the apps
// MCP server wired up (see writeMcpConfig()'s call below).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
const MCP_SERVER_SCRIPT_PATH = path.join(PACKAGE_ROOT, 'src', 'apps', 'mcp-server.mjs');

/** Redacts (if enabled) then truncates one text field — mirrors parse.mjs::truncateEvent(). */
function sanitizeText(str, maxLen, redact) {
  if (typeof str !== 'string') return str;
  return truncate(redact ? redactSecrets(str) : str, maxLen);
}

/**
 * Redacts secrets inside a tool-call input object's own string values while
 * leaving its shape as an object — used only for the LIVE 'tool-start' event
 * forwarded to onEvent (see web/src/lib/api.ts's ChatStreamEvent, whose
 * `input` stays `Record<string, unknown>`; the client JSON.stringifies it
 * itself for display). Not truncated here: the call is still in flight, with
 * no final persisted size yet — sanitizeToolInput() below applies the actual
 * length limit once the matching tool-end lands.
 */
function redactInputObject(input, redact) {
  if (!redact || input === null || typeof input !== 'object') return input;
  try {
    return JSON.parse(redactSecrets(JSON.stringify(input)));
  } catch {
    return input; // non-JSON-serializable input (rare) — forward unredacted rather than crash the turn
  }
}

/**
 * Turns a tool call's input into the shape actually persisted in the chat
 * store — mirrors src/parser/parse.mjs::truncateEvent()'s 'tool' case
 * exactly: JSON.stringify BEFORE redaction, redaction BEFORE truncation (a
 * secret must never get cut in half by truncation and become "accidentally"
 * unrecognizable — see the comment on SECRET_PATTERNS in parse.mjs). The
 * result is a string, same as a reloaded/historical digest's tool.input —
 * src/chats/store.mjs's EVENT_SHAPES places no type constraint on `input`.
 */
function sanitizeToolInput(input, maxToolLen, redact) {
  if (input === null || input === undefined) return null;
  return sanitizeText(JSON.stringify(input), maxToolLen, redact);
}

/**
 * Sums a harness-agnostic usage object into runs.jsonl's single at-a-glance
 * `tokens` field (the full object is still logged verbatim under `usage`).
 * Different harnesses' CLIs name their usage fields differently — Anthropic:
 * input_tokens/output_tokens/cache_creation_input_tokens/
 * cache_read_input_tokens; an OpenAI-style CLI: prompt_tokens/
 * completion_tokens; some report only a pre-summed total_tokens and nothing
 * else. Rather than hardcode one vendor's field list (which silently sums to
 * null for every other harness), every numeric key ending in `_tokens` or
 * otherwise containing "tokens" is summed. `total_tokens` itself is excluded
 * from that sum and used only as a fallback when no individual field was
 * found — summing it together with the fields it is itself the total of
 * would double-count.
 */
function sumTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  let total = 0;
  let found = false;
  let totalTokensValue = null;
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value !== 'number') continue;
    if (key === 'total_tokens') {
      totalTokensValue = value;
      continue;
    }
    if (key.endsWith('_tokens') || key.includes('tokens')) {
      total += value;
      found = true;
    }
  }
  return found ? total : totalTokensValue;
}

function harnessMetaPath(dataDir, chatId) {
  return path.join(dataDir, 'chats', chatId, 'harness.json');
}

/**
 * Reads a chat's `{harness, cliSessionId, updatedAt}` sidecar file, or null
 * if it doesn't exist / is corrupt. Deliberately NOT stored as a chat-store
 * event: src/chats/store.mjs validates every event against a fixed
 * `EVENT_SHAPES` map (user/assistant/thinking/tool) that mirrors the
 * parser's digest output 1:1, and a harness-session pointer isn't a
 * conversation turn — smuggling it in as one would either fail validation
 * or, worse, pass validation and then render as a bogus turn in the chat UI.
 * A parse failure here must not block a turn — it just means we start a
 * fresh CLI session instead of resuming one, same as no sidecar at all.
 */
export function readHarnessMeta(dataDir, chatId) {
  const metaPath = harnessMetaPath(dataDir, chatId);
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Atomic write (tmp file + rename), matching src/cli/hooks.mjs::writeSettings. */
function writeHarnessMeta(dataDir, chatId, meta) {
  const metaPath = harnessMetaPath(dataDir, chatId);
  const dir = path.dirname(metaPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.harness.json.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, metaPath);
}

/**
 * Runs one chat turn: creates or reuses a chat, sends `text` through
 * `harness.startTurn()`, and mirrors every normalized event into the chat
 * store as it arrives.
 *
 * @param {object} options
 * @param {string} options.dataDir
 * @param {string} [options.chatId] - resumes an existing chat; a new one is
 *   created (titled from the first 80 chars of `text`) when omitted
 * @param {string} options.text - the user's prompt for this turn
 * @param {{startTurn: Function}} options.harness - e.g. src/harness/claude-code.mjs or fake.mjs
 * @param {string} [options.harnessName] - label stored alongside the chat's
 *   cliSessionId and in the run log (e.g. 'claude-code', 'fake'); `harness`
 *   itself carries no name, see run.test.mjs for why this is a separate arg
 * @param {string} [options.cwd] - working directory passed through to the harness
 * @param {string} [options.permissionMode] - passed straight through to
 *   harness.startTurn() (see adapter.mjs's StartTurnOptions); the CALLER
 *   (src/server/server.mjs::startServer()) owns the actual default, this
 *   layer only forwards whatever it is given, undefined included — see the
 *   SECURITY comment at startServer() for why that default matters
 * @param {string[]} [options.allowedTools] - passed straight through to
 *   harness.startTurn(), same caveat as permissionMode above
 * @param {number} [options.absoluteTimeoutMs] - passed straight through to
 *   harness.startTurn() too, and omitted entirely when undefined so the
 *   harness's own default still applies. This layer holds no opinion on the
 *   value: which wall clock a turn needs depends on what the CALLER knows
 *   about it (see adapter.mjs's TurnResult.timeoutClock doc comment on the
 *   two regimes, and runner.mjs::UNATTENDED_ABSOLUTE_TIMEOUT_MS for the one
 *   caller that overrides it). Added for task 3 for the same reason task 2
 *   had to add `timeoutClock` on the way back: the option died at this
 *   boundary, so a caller could not size the clock at all.
 * @param {(event: import('../harness/adapter.mjs').NormalizedEvent) => void} [options.onEvent] -
 *   called for every adapter event, in order, in addition to the chat-store writes
 *   (e.g. an SSE route forwarding the live turn to a browser); events carry
 *   the SAME redacted/truncated content the chat store persists, see
 *   maxTextLen/maxToolLen/redact below
 * @param {(request: import('../harness/adapter.mjs').ApprovalRequest) => Promise<import('../harness/adapter.mjs').ApprovalDecision>} [options.onApprovalRequest] -
 *   answers a tool-use approval prompt (see src/server/server.mjs's SSE
 *   question/answer route). NOT forwarded to the harness as-is: this layer
 *   wraps it to persist BOTH the request and the decision as 'approval' chat
 *   events first — redaction-before-truncation, same chain as tool input/
 *   result (SECURITY: an approval request carries the proposed tool input,
 *   which can itself contain a secret) — then calls the caller's handler
 *   with the SANITIZED request (never the raw one), so a caller that also
 *   streams the request out over SSE (as server.mjs does) can never leak an
 *   unredacted secret to the browser either. Omitted entirely means no
 *   onApprovalRequest option reaches the harness at all, which is itself
 *   fail-closed (see adapter.mjs/claude-code.mjs: no handler configured -> deny).
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxTextLen] - cap on assistant/thinking/user text, see parse.mjs::digestSession()
 * @param {number} [options.maxToolLen] - cap on tool input/result, see parse.mjs::digestSession()
 * @param {boolean} [options.redact] - redact known secret formats before persisting/streaming (default true)
 * @param {'user'|'trigger'} [options.origin] - who started this turn (default
 *   'user'); only affects a NEWLY created chat (see chatId above) and every
 *   runs.jsonl line this turn appends — see src/triggers/runner.mjs, the
 *   only caller that passes 'trigger'
 * @param {string|null} [options.triggerId] - which trigger, when origin is
 *   'trigger'; ignored (forced null) otherwise
 * @param {string|null} [options.replayOf] - the approval key this turn is
 *   replaying, for a follow-up turn started by an approval (see
 *   runner.mjs::fireFollowUp). Written to runs.jsonl and nowhere else: it is
 *   what makes a replay identifiable as one rather than as a second ordinary
 *   run of the same trigger.
 * @param {boolean} [options.silent] - initial value of a newly created
 *   chat's `silent` flag (see src/chats/store.mjs::createChat) — ignored
 *   when resuming an existing chatId, since that chat already has one
 * @param {(chatId: string) => void} [options.onChatResolved] - called ONCE,
 *   synchronously, the moment chatId is known (created or resumed) — always
 *   before `harness.startTurn()` runs, so before any approval request could
 *   possibly fire. Lets a caller that didn't supply `chatId` itself (e.g.
 *   src/triggers/runner.mjs, which lets THIS function auto-create the chat)
 *   still learn the id early enough to bind a chatId-scoped approval handler
 *   or stream a bootstrap SSE frame, without needing to pre-create the chat
 *   itself and duplicate this function's own title/origin/triggerId/silent logic.
 * @returns {Promise<{chatId: string, cliSessionId: string|null, costUsd: number|null, stopReason: string, timeoutClock: string|null, error: {message:string}|null}>}
 *   `timeoutClock` (panel review Fix-Runde 2, important — outside this
 *   task's original file list, see task-2-report.md's Bedenken for the
 *   minimal-footprint scope of this change) names which of
 *   src/harness/timeout.mjs's four clocks fired when stopReason is
 *   'timeout' (see adapter.mjs's TurnResult.timeoutClock doc comment for
 *   the full contract); null otherwise. Passed through verbatim from the
 *   harness's own TurnResult — this function does not itself decide it.
 */
export async function runTurn({
  dataDir,
  chatId,
  text,
  harness,
  harnessName = null,
  cwd,
  permissionMode,
  // The approval stance a human picked for THIS turn: 'ask' (default,
  // everything write-shaped asks), 'edits' (edits run free), 'auto'
  // (nothing asks — CLI bypassPermissions). Only meaningful for a chat
  // turn; a trigger turn always runs the strict trigger profile below.
  approvalMode = 'ask',
  // Reasoning effort for this turn ('low'..'max'); undefined leaves the
  // CLI's own default alone.
  effort,
  // A guided mode for this turn ('brainstorm' | 'plan'), and the absolute
  // path its plan must be written to. Both come from the caller: the path is
  // decided BEFORE the turn so the agent is told where to write rather than
  // asked afterwards where it wrote (see src/plans/prompt.mjs).
  mode = null,
  // Which scope this turn reads and writes memory in. Null means no memory
  // at all: a chat outside any mission must not silently write into a
  // project's memory, and must not read one either.
  memoryScopeId = null,
  planPath = null,
  allowedTools,
  absoluteTimeoutMs,
  onEvent,
  onApprovalRequest,
  // P6a: hashes the RAW (pre-redaction) tool input for the standing-grant
  // path — sha256(salt ‖ canonical(input)) built by the caller, which owns
  // the salt. Only the hash travels with the sanitized request; a chat turn
  // passes this so a grant can match, a trigger/relay turn leaves it off so
  // grants never apply there.
  computeInputHash = null,
  // P6b: derives the SHAPE pattern from the RAW (pre-redaction) tool input
  // under the versioned derivation rule (grants.mjs, DERIVATION_VERSION).
  // Like the hash, only derived data crosses the redaction boundary — a
  // directory prefix under the mission cwd or a command head, never the
  // values themselves. Null (triggers, relay): no pattern, shape grants
  // never apply there.
  computeInputPattern = null,
  signal,
  maxTextLen = DEFAULT_MAX_TEXT_LEN,
  maxToolLen = DEFAULT_MAX_TOOL_LEN,
  redact = true,
  origin = 'user',
  triggerId = null,
  replayOf = null,
  // P7 (onConditionError: 'run'): why the trigger's skip-if condition could
  // not be judged even though this turn went ahead anyway. Written to this
  // turn's runs.jsonl line and nowhere else (see runs.mjs).
  conditionError = null,
  silent = false,
  onChatResolved,
} = {}) {
  const chats = openChats(dataDir);
  const startedAt = Date.now();

  let effectiveChatId = chatId;
  if (!effectiveChatId) {
    const title = text.slice(0, 80).trim();
    const chat = chats.createChat({ ...(title.length > 0 ? { title } : {}), origin, triggerId, silent });
    effectiveChatId = chat.id;
  }

  // Throws ChatNotFoundError for a caller-supplied chatId that doesn't
  // exist — a usage error on the caller's side, not an adapter-level
  // failure, so it is not folded into the {error} result below. Same
  // redact-then-truncate pipeline as every other persisted text field below
  // (parse.mjs::truncateEvent() treats 'user' identically to 'assistant'/
  // 'thinking' — a pasted secret in the user's own prompt is still a secret).
  chats.appendEvent(effectiveChatId, { kind: 'user', text: sanitizeText(text, maxTextLen, redact) });
  // Fired only once the chat is confirmed to exist (the appendEvent() above
  // would have thrown ChatNotFoundError for a bad caller-supplied chatId
  // otherwise) — see the onChatResolved param doc comment above.
  onChatResolved?.(effectiveChatId);

  const priorMeta = readHarnessMeta(dataDir, effectiveChatId);
  // A session id belongs to the harness that issued it. The sidecar has
  // always recorded which one that was; nobody checked, which was harmless
  // only while a chat meant exactly one engine for its whole life.
  //
  // A relay recipe breaks that: grok drafts, claude reviews, codex applies —
  // all in one chat, on purpose. Codex was handed claude's thread id and
  // answered "no rollout found for thread id …", killing the step that was
  // supposed to do the actual work. Resuming only your own session turns
  // that into a fresh thread, which is what a relay step wants anyway: the
  // prompt carries everything the step is allowed to know.
  const priorSessionId = priorMeta && priorMeta.harness === harnessName ? (priorMeta.cliSessionId ?? undefined) : undefined;

  // tool-start is buffered here (id -> {name, input, ts}) instead of written
  // immediately: the chat store's 'tool' event carries both the call and its
  // result as ONE event (matching the parser's digest shape), so a
  // matching tool-end is what actually triggers the store write.
  const pendingTools = new Map();
  let toolCallCount = 0;
  const assistantText = [];
  let cliSessionId = priorSessionId ?? null;
  let model = null;
  let rateLimit = null;

  // A session kaprek could not note would go on under an account nobody can
  // look up. Noting it fails inside the harness's event callback, which
  // swallows exceptions: the turn is stopped here and reported below.
  let noteError = null;
  const noteStop = new AbortController();
  const noteSession = (sessionId) => {
    // The turn is over for this session, even if a later attempt would work.
    if (noteError) return false;
    if (accountId) {
      try {
        bindSessionAccount(dataDir, sessionId, accountId, accountIdentity);
      } catch (err) {
        noteError = err;
        return false;
      }
    }
    cliSessionId = sessionId;
    return true;
  };

  // Every event forwarded to onEvent below (the SSE live-view path) carries
  // the SAME sanitized content just written to the chat store — never the
  // raw adapter event — so the live stream can never leak a secret or an
  // oversized blob the store itself would have filtered (SECURITY).
  const handleEvent = (event) => {
    switch (event.type) {
      case 'init':
        if (event.sessionId) {
          if (!noteSession(event.sessionId)) noteStop.abort();
          else if (accountId) writeHarnessMeta(dataDir, effectiveChatId, { harness: harnessName, cliSessionId, accountId, updatedAt: new Date().toISOString() });
        }
        if (event.model) model = event.model;
        onEvent?.(event);
        break;
      case 'text': {
        const sanitized = sanitizeText(event.text, maxTextLen, redact);
        chats.appendEvent(effectiveChatId, { kind: 'assistant', text: sanitized });
        // Kept for the quiz parser below. The SANITIZED text, so a quiz can
        // never carry through something the store itself would have redacted.
        assistantText.push(sanitized);
        onEvent?.({ ...event, text: sanitized });
        break;
      }
      case 'thinking': {
        const sanitized = sanitizeText(event.text, maxTextLen, redact);
        // Current CLIs redact thinking to an empty string plus a signature
        // (verified live against claude-fable-5 AND opus, including
        // --include-partial-messages deltas). The stream still forwards the
        // event — the agent panel uses it as an activity signal — but an
        // empty husk is never persisted: Klaus' first recorded run stored 50
        // thinking events with no text, rendered as 50 empty blocks.
        if (sanitized.trim() !== '') {
          chats.appendEvent(effectiveChatId, { kind: 'thinking', text: sanitized });
        }
        onEvent?.({ ...event, text: sanitized });
        break;
      }
      case 'tool-start':
        pendingTools.set(event.id, { name: event.name, input: event.input, ts: new Date().toISOString() });
        // A working note at 20, 40 and 80 calls. What survives a compaction
        // is whatever was written somewhere the compaction cannot reach.
        toolCallCount += 1;
        if (shouldCheckpoint(toolCallCount)) {
          try {
            writeCheckpoint(dataDir, buildCheckpoint({ chatId: effectiveChatId, events: openChats(dataDir).events(effectiveChatId), toolCalls: toolCallCount }));
          } catch {
            // Best-effort by design: a note that cannot be written must not
            // take the turn with it.
          }
        }
        onEvent?.({ ...event, input: redactInputObject(event.input, redact) });
        break;
      case 'tool-end': {
        const started = pendingTools.get(event.id);
        pendingTools.delete(event.id);
        const sanitizedResult = sanitizeText(event.result, maxToolLen, redact);
        // The chat-store 'tool' shape (src/chats/store.mjs::EVENT_SHAPES) has
        // no isError field — it deliberately mirrors src/parser/parse.mjs's
        // historical digest shape 1:1, and adding one there would either
        // fail validation for every reloaded/historical tool event or (worse)
        // silently diverge the two shapes. Rather than break that parser
        // compatibility, an error result gets a plain-text prefix instead, so
        // it still reads as an error in a reloaded transcript. The LIVE SSE
        // event below is unaffected: it forwards `isError` as-is (`...event`
        // already carries it, per adapter.mjs's tool-end contract).
        const storedResult =
          event.isError && typeof sanitizedResult === 'string' ? `[tool error] ${sanitizedResult}` : sanitizedResult;
        chats.appendEvent(effectiveChatId, {
          kind: 'tool',
          ts: started?.ts,
          name: started?.name ?? 'unknown',
          input: sanitizeToolInput(started?.input ?? null, maxToolLen, redact),
          result: storedResult,
        });
        onEvent?.({ ...event, result: sanitizedResult });
        break;
      }
      case 'rate-limit':
        rateLimit = event.info;
        onEvent?.(event);
        break;
      case 'result':
        if (event.sessionId && noteSession(event.sessionId) && accountId) {
          writeHarnessMeta(dataDir, effectiveChatId, { harness: harnessName, cliSessionId, accountId, updatedAt: new Date().toISOString() });
        }
        onEvent?.(event);
        break;
      case 'approval':
        // Intentionally dropped, not forwarded to onEvent: this is the
        // harness's OWN raw, unsanitized NormalizedEvent (see
        // claude-code.mjs's handleApprovalRequest — 'requested' carries the
        // full request, including tool input, exactly as the CLI proposed
        // it, no redaction applied). The wrappedOnApprovalRequest below is
        // the actual persistence/forwarding path for approvals — it runs
        // BEFORE the caller's own handler and hands out only the sanitized
        // request. Forwarding this raw event here as well (the `default`
        // case used to do exactly that) would (a) leak an unredacted secret
        // straight onto the SSE wire and (b) duplicate the approval prompt
        // the client already gets from the sanitized path (SECURITY,
        // task-6a review Critical #2).
        break;
      default:
        onEvent?.(event); // 'error' — nothing to store, still forwarded
        break;
    }
  };

  // Wraps the caller's onApprovalRequest (if any) so every request/decision
  // is persisted as an 'approval' chat event BEFORE the caller ever sees it
  // — see the SECURITY note on the onApprovalRequest param above. Passed to
  // harness.startTurn() only when the caller actually configured a handler:
  // an always-present-but-no-op wrapper would make claude-code.mjs think a
  // handler exists (it decides `--permission-prompt-tool stdio` from
  // presence alone) and start a control-channel nobody answers.
  // The policy this turn runs under — its hard denials answer approval
  // requests below and become the CLI's own deny rules in the settings file
  // (writeHarnessSettings further down). Fail-open load: a broken
  // policy.json means the built-in denials, never no denials.
  const hardDenials = hardDenialsOf(loadPolicyFailOpen(dataDir));

  const wrappedOnApprovalRequest = onApprovalRequest
    ? async (request) => {
        const sanitizedInput = sanitizeToolInput(request.input, maxToolLen, redact);
        const sanitizedDescription = sanitizeText(request.description, maxToolLen, redact);
        const sanitizedReason = sanitizeText(request.reason, maxToolLen, redact);

        // toolName/displayName are ordinarily short enum-like names (e.g.
        // 'Bash') with nothing to redact, but `suggestions`
        // (permission_suggestions) is derived FROM the tool call — a CLI
        // can suggest an allow-rule string like `Bash(curl -H "Authorization:
        // Bearer …")` that embeds the very secret input carries (task-6a
        // review Important #7) — so every field that can possibly echo the
        // call's arguments goes through the same sanitize chain, not just
        // `input`.
        const sanitizedToolName = sanitizeText(request.toolName, maxToolLen, redact);
        const sanitizedDisplayName = sanitizeText(request.displayName, maxToolLen, redact);
        const sanitizedSuggestions = redactInputObject(request.suggestions, redact);

        chats.appendEvent(effectiveChatId, {
          kind: 'approval',
          phase: 'requested',
          requestId: request.id,
          toolName: sanitizedToolName,
          displayName: sanitizedDisplayName,
          input: sanitizedInput,
          description: sanitizedDescription,
          agentId: request.agentId,
          toolUseId: request.toolUseId,
          reasonType: request.reasonType,
          reason: sanitizedReason,
          suggestions: sanitizeToolInput(request.suggestions, maxToolLen, redact),
        });

        // The caller (e.g. server.mjs, streaming this over SSE) gets the
        // SANITIZED request, never `request` itself — redaction must happen
        // before the data reaches ANY new write site, SSE included.
        //
        // P6a: the hash of the RAW input travels beside the redacted copy —
        // a standing grant matches (and mints) on sha256(salt ‖ canonical
        // raw input), because the redacted input would either never match or
        // match a different secret (K1). Only the hash crosses the boundary,
        // never the raw input itself. Null when the caller passed no hasher
        // (triggers, relay — grants never apply there) or the input cannot
        // honestly be hashed (unserialisable, or over the store's cap: an
        // over-cap form mints nothing and matches nothing, mirroring the
        // truncated approval record exactly).
        const rawInputHash = computeInputHash ? computeInputHash(request.input) : null;
        // P6b: the shape pattern, derived beside the hash from the same raw
        // input (null when the rule declines — see derivePattern: only what
        // is safely generalisable gets a pattern at all).
        const rawInputPattern = computeInputPattern ? computeInputPattern(request.toolName, request.input) : null;
        const sanitizedRequest = {
          ...request,
          toolName: sanitizedToolName,
          displayName: sanitizedDisplayName,
          input: redactInputObject(request.input, redact),
          description: sanitizedDescription,
          reason: sanitizedReason,
          suggestions: sanitizedSuggestions,
          ...(rawInputHash ? { inputHash: rawInputHash } : {}),
          ...(rawInputPattern ? { inputPattern: rawInputPattern } : {}),
        };

        // Hard denials first: what no turn may do on this machine is not a
        // question for anyone, and it is answered the same way in a chat, a
        // trigger, a relay step and a deferred inbox. Recorded like any
        // other decision, so the transcript shows what was refused and why.
        const denial = evaluateHardDenials(request, hardDenials);
        if (denial.denied) {
          const message = `kaprek hard denial (${denial.rule.id}): ${denial.rule.why}`;
          chats.appendEvent(effectiveChatId, { kind: 'approval', phase: 'resolved', requestId: request.id, toolName: request.toolName, behavior: 'deny', message });
          return { behavior: 'deny', message };
        }

        let decision;
        try {
          decision = await onApprovalRequest(sanitizedRequest);
        } catch (err) {
          chats.appendEvent(effectiveChatId, {
            kind: 'approval',
            phase: 'resolved',
            requestId: request.id,
            toolName: request.toolName,
            behavior: 'error',
            message: sanitizeText(err?.message ?? String(err), maxToolLen, redact),
          });
          // Re-thrown so the harness's own onApprovalRequest catch (see
          // adapter.mjs's contract) still turns this into a control-channel
          // 'error' response instead of silently allowing/denying the tool.
          throw err;
        }

        chats.appendEvent(effectiveChatId, {
          kind: 'approval',
          phase: 'resolved',
          requestId: request.id,
          toolName: request.toolName,
          // 'granted', not 'allow': a standing grant redeemed this call
          // without a question. Visibility of grant uses must not hang on
          // the 7-day approval log (H2) — grants.jsonl carries its own use
          // events — but the transcript still says what happened, and it
          // did NOT happen the ordinary way.
          behavior: decision?.granted ? 'granted' : (decision?.behavior ?? 'deny'),
          message: sanitizeText(decision?.message, maxToolLen, redact),
        });

        return decision;
      }
    : undefined;

  // Wired up once per turn: --mcp-config points the CLI at kaprek's own apps
  // MCP server (see mcp-config.mjs), --settings neutralizes the user's own
  // hooks AND permissions.allow list for a deterministic, sandboxed headless
  // turn (see settings.mjs). Both are written under dataDir (mcpConfigPath
  // under a dedicated 'mcp' tmpDir, not the real OS temp dir) so a test's
  // own tmpDir cleanup also removes them — see mcpConfigPath's
  // cleanupMcpConfig() call below for the mcp-config file specifically
  // (settings.json is a stable, idempotently-rewritten path — see
  // settings.mjs's own doc comment for why that closes the concurrent-turn
  // race a naive overwrite-every-time would hit on Windows).
  //
  // SECURITY (task-6a review Critical #3): a failed write here is NOT
  // swallowed and the turn allowed to proceed without --settings — without
  // it, the CLI falls back to reading the user's OWN ~/.claude/settings.json
  // (their real permissions.allow list AND hooks, verified empirically to be
  // used in place of, not merged with, ours), which can silently be far more
  // permissive than kaprek's own fail-closed default. Fail the turn instead.
  // 'trigger' origin (see src/triggers/runner.mjs) gets the STRICTER
  // settings profile — nobody is watching, so every built-in tool (read-only
  // included) is forced through kaprek's own approval handler. A plain user
  // chat turn gets the lighter 'chat' profile (write/outward-effect tools
  // only) so a human isn't asked to approve every Read/Grep. See
  // settings.mjs's own doc comment for why `permissions.ask` is what makes
  // this actually work against the CLI's own auto-approval at the 'Mode'
  // stage (task-7a Fix-Runde 2).
  const CHAT_PROFILES = { ask: 'chat', edits: 'chat-edits', auto: 'chat-auto' };
  const settingsProfile = origin === 'trigger' ? 'trigger' : (CHAT_PROFILES[approvalMode] ?? 'chat');
  // A NON-default stance overrides the caller's permissionMode — the
  // settings file's defaultMode and the --permission-mode flag must tell
  // the CLI the same story, or the stricter of the two silently wins and
  // the picker lies. The 'ask' stance (and every trigger turn) keeps the
  // caller's permissionMode untouched: that passthrough is an existing
  // contract (see the run.test.mjs tests named after it).
  const effectivePermissionMode =
    origin === 'trigger' || approvalMode === 'ask' ? permissionMode : (PROFILE_CLI_MODE[settingsProfile] ?? permissionMode);
  // Self-learning ask-coverage (task-7a Fix-Runde 3): a hand-maintained
  // ASK_TOOLS_* list goes stale the moment the CLI ships a new built-in
  // tool — readKnownTools() is whatever THIS dataDir has already learned
  // from a previous turn's coverage gap (fails closed to [] if missing/
  // corrupt, see knownTools.mjs), merged on top of the static floor by
  // mergeAskList() so both the --settings file's `ask` array AND this
  // turn's own coverage check (requireAskCoverage below) agree on the exact
  // same list — they can never drift apart.
  const learnedTools = readKnownTools(dataDir);
  const requireAskCoverage = mergeAskList(settingsProfile, learnedTools);

  let mcpConfigPath;
  let settingsPath;
  try {
    const mcpConfigDir = path.join(dataDir, 'mcp');
    fs.mkdirSync(mcpConfigDir, { recursive: true }); // writeMcpConfig() itself does not create tmpDir
    mcpConfigPath = writeMcpConfig({
      dataDir,
      packageRoot: PACKAGE_ROOT,
      serverScriptPath: MCP_SERVER_SCRIPT_PATH,
      tmpDir: mcpConfigDir,
    });
    settingsPath = writeHarnessSettings({ dataDir, profile: settingsProfile, learnedTools, denyRules: cliDenyRules(hardDenials) });
  } catch (err) {
    const message = `failed to prepare harness config (mcp-config/settings): ${err?.message ?? String(err)}`;
    if (mcpConfigPath) cleanupMcpConfig(mcpConfigPath); // best-effort — writeMcpConfig() itself may have succeeded before writeHarnessSettings() threw
    try {
      appendRun(dataDir, {
        chatId: effectiveChatId,
        harness: harnessName,
        model: null,
        costUsd: null,
        usage: null,
        tokens: null,
        durationMs: Date.now() - startedAt,
        stopReason: 'error',
        rateLimit: null,
        error: { message },
        origin,
        triggerId,
        conditionError,
      });
    } catch {
      // best-effort — see appendRun()'s own call further down for the same caveat
    }
    return { chatId: effectiveChatId, cliSessionId, costUsd: null, stopReason: 'error', timeoutClock: null, error: { message } };
  }

  // A mode the harness does not know about must not silently degrade into an
  // ordinary turn the user believes is guided.
  const guidedMode = PLAN_MODES.includes(mode) ? mode : null;
  const guidedPrompt = guidedMode ? buildModePrompt({ mode: guidedMode, planPath }) : '';
  // What earlier turns — possibly on another engine — wrote down about this
  // work. Read BEFORE the turn so the agent starts with it instead of
  // rediscovering it, and layered so the profile survives any trimming.
  // The chat's own start is the freeze line: a profile written after this
  // conversation began waits for the next one, so the prompt's head stays
  // byte-identical across the turns of one chat.
  const frozenSince = chatStartedAt(chats, effectiveChatId);
  const memoryPrompt = memoryScopeId ? buildMemoryPrompt(recallForScope({ dataDir, scopeId: memoryScopeId }), { frozenSince }) : '';
  // Only after a compaction: before that the model still has the
  // conversation, and handing it back would spend context on something that
  // is already in context.
  const rehydration = wasCompacted(chats.events(effectiveChatId)) ? buildRehydrationPrompt(readCheckpoint(dataDir, effectiveChatId)) : '';
  // Rules a PERSON accepted, so they are phrased as instructions — unlike
  // the memory block, which is explicitly what previous turns wrote down. A
  // proposal nobody has answered reaches no prompt at all.
  const rulesPrompt = buildRulesPrompt(activeRules(dataDir));
  // Foreign text in THIS prompt (a clipboard trigger, a relay handoff)
  // arrives as a labelled <external> block; the rule that says what the
  // label means travels with it and only with it, so a turn without such a
  // block keeps its prompt exactly as before.
  const externalPrompt = hasExternal(text) ? EXTERNAL_RULE : '';
  const combined = [rulesPrompt, externalPrompt, guidedPrompt, memoryPrompt, rehydration].filter((part) => part !== '').join('\n\n');
  const appendSystemPrompt = combined === '' ? undefined : combined;

  // Choose only for a new session; continuations must retain their account.
  let accountEnv = null;
  let accountId = null;
  let accountIdentity = null;

  let turnResult;
  try {
    if (harnessName === 'claude-code' && ((priorSessionId && priorMeta.accountId) || loadAccounts(dataDir).configured || fs.existsSync(path.join(dataDir, 'accounts.json')))) {
      const session = chooseSession({ dataDir, sessionId: priorSessionId });
      if (!session.env) throw new Error('Claude session account unavailable or exhausted; start refused');
      accountEnv = session.env;
      // No identity without accounts.json: an earlier note was read, none is written.
      if (session.identity) accountId = session.pick.account.id;
      accountIdentity = session.identity;
      if (accountIdentity?.kind === 'login' && !accountIdentity.org) throw new Error('Claude login identity unknown; start refused');
    }
    turnResult = await harness.startTurn({
      cwd,
      // Any engine but Claude keeps these variables from its child process.
      ...(accountEnv ? { env: accountEnv } : { tokenVars: loadAccounts(dataDir).stripEnv }),
      prompt: text,
      sessionId: priorSessionId,
      permissionMode: effectivePermissionMode,
      effort,
      ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
      allowedTools,
      // Spread, not passed as `absoluteTimeoutMs: undefined`: claude-code.mjs
      // reads it as a defaulted destructuring parameter, so an explicit
      // undefined would be indistinguishable from "not given" today but is
      // exactly the kind of thing that stops being true when a harness starts
      // checking `'absoluteTimeoutMs' in options`.
      ...(absoluteTimeoutMs === undefined ? {} : { absoluteTimeoutMs }),
      mcpConfigPath,
      settingsPath,
      onEvent: handleEvent,
      onApprovalRequest: wrappedOnApprovalRequest,
      signal: accountId ? AbortSignal.any([signal, noteStop.signal].filter(Boolean)) : signal,
      requireAskCoverage,
      // Fail-closed for a trigger turn: an unrecognized built-in tool means
      // this file's ASK_TOOLS_* lists are stale against a newer CLI, which
      // would otherwise let a tool call skip kaprek's own ask-forced gate
      // silently (see settings.mjs's doc comment) — abort rather than run
      // ungated. A plain chat turn only warns (a human is right there).
      strictAskCoverage: origin === 'trigger',
      // Self-heals the NEXT turn for this dataDir even though THIS one still
      // fails closed on a gap (see requireAskCoverage's comment above and
      // claude-code.mjs's learnUnknownTools doc comment) — additive only,
      // never touches `allow` (see knownTools.mjs's own SECURITY note).
      learnUnknownTools: (toolNames) => learnTools(dataDir, toolNames),
    });
  } finally {
    if (mcpConfigPath) cleanupMcpConfig(mcpConfigPath);
  }

  // Robustness (Goose's conversation/mod.rs::fix_conversation): a tool-start
  // whose tool-end never arrived (turn aborted or errored mid-call) must not
  // leave the store silently missing that call — close it out with a null
  // result instead of dropping it.
  for (const started of pendingTools.values()) {
    chats.appendEvent(effectiveChatId, {
      kind: 'tool',
      ts: started.ts,
      name: started.name,
      input: sanitizeToolInput(started.input, maxToolLen, redact),
      result: null,
    });
  }
  pendingTools.clear();

  if (turnResult.sessionId) noteSession(turnResult.sessionId);
  if (noteError) {
    turnResult = { ...turnResult, stopReason: 'error', error: { message: `Claude session account could not be noted (${noteError.message}); the session cannot go on` } };
  }

  // The windows this turn saw are the freshest reading of its account. Filed
  // here, the next turn does not start blind on a full account when no proxy
  // runs (a running proxy has filed the same numbers already).
  if (accountId && rateLimit) {
    try {
      const snap = snapshotFromRateLimit(rateLimit, { seenAt: new Date().toISOString(), source: 'turn' });
      if (snap) writeQuota(dataDir, snap, undefined, accountId);
    } catch {
      // best-effort, like appendRun() below
    }
  }

  if (cliSessionId) {
    writeHarnessMeta(dataDir, effectiveChatId, {
      harness: harnessName,
      cliSessionId,
      ...(accountId ? { accountId } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  // A logging failure must never fail the turn itself — the chat-store
  // writes above already succeeded and are what the user actually sees.
  try {
    appendRun(dataDir, {
      chatId: effectiveChatId,
      harness: harnessName,
      model,
      costUsd: turnResult.costUsd,
      usage: turnResult.usage,
      tokens: sumTokens(turnResult.usage),
      durationMs: Date.now() - startedAt,
      stopReason: turnResult.stopReason,
      // Panel review Fix-Runde 2, important: see this function's own
      // @returns doc comment above — timeoutClock (the brief step-9
      // requirement) died at this exact boundary before this fix.
      timeoutClock: turnResult.timeoutClock ?? null,
      rateLimit,
      error: turnResult.error,
      origin,
      triggerId,
      replayOf,
      conditionError,
    });
  } catch {
    // best-effort — see appendRun()'s own call further down for the same caveat
  }

  return {
    chatId: effectiveChatId,
    cliSessionId,
    costUsd: turnResult.costUsd,
    stopReason: turnResult.stopReason,
    timeoutClock: turnResult.timeoutClock ?? null,
    error: turnResult.error,
    guided: guidedMode ? summarizeGuidedTurn({ dataDir, cwd, chatId: effectiveChatId, mode: guidedMode, planPath, text: assistantText.join('\n') }) : null,
    // Anything the agent asked to keep. Written AFTER the turn, with the
    // owner attached here rather than by the agent — a step that could name
    // its own scope could write into one it may not read.
    remembered: memoryScopeId ? rememberFromTurn({ dataDir, scopeId: memoryScopeId, chatId: effectiveChatId, text: assistantText.join('\n') }) : [],
  };
}

/** When this chat began — the line a profile change has to be older than to count. */
function chatStartedAt(chats, chatId) {
  try {
    return chats.get(chatId).createdAt ?? null;
  } catch {
    return null;
  }
}

/** The rules that were accepted. Never throws: no policy file means no rules. */
function activeRules(dataDir) {
  try {
    return openPolicy(dataDir).activeRules();
  } catch {
    return [];
  }
}

/**
 * What this scope already knows, for the system prompt.
 *
 * Never throws: a memory store that cannot be read is a turn without memory,
 * not a failed turn.
 */
function recallForScope({ dataDir, scopeId }) {
  try {
    return openMemory(dataDir).recall({ scopeId, limit: 20 });
  } catch {
    return [];
  }
}

/**
 * Writes down what the agent asked to keep.
 *
 * The scope comes from the caller, the text from the agent, and neither can
 * supply the other's half. Failures are swallowed for the same reason as
 * above — an unwritten memory must not lose a finished turn.
 */
function rememberFromTurn({ dataDir, scopeId, chatId, text }) {
  const wanted = parseRemember(text);
  if (wanted.length === 0) return [];
  const written = [];
  try {
    const memory = openMemory(dataDir);
    for (const entry of wanted) {
      // P4b: the provenance travels with the line — sourceKind 'turn' plus
      // the chat it was learned in, so the UI can link back to the thread.
      written.push(memory.remember({ scopeId, text: entry.text, kind: entry.kind, confidence: entry.confidence, origin: `chat:${chatId}`, sourceKind: 'turn', chatId }));
    }
  } catch (err) {
    console.warn(`memory: could not write what this turn learned (${err.message})`);
  }
  return written.map((entry) => ({ id: entry.id, text: entry.text, kind: entry.kind }));
}

/**
 * What a guided turn produced: the quiz to show, the plan that appeared, or
 * neither.
 *
 * `protocolBroken` is the honest answer to a real risk both peer reviews
 * named: the mode is a request, not a guarantee. If an agent ignores it, the
 * old behaviour is all the user gets — and without saying so, a guided turn
 * that quietly produced nothing looks identical to one that was never
 * guided. The UI shows this rather than hiding it.
 */
function summarizeGuidedTurn({ dataDir, cwd, chatId, mode, planPath, text }) {
  if (mode === 'converge') return summarizeConvergeTurn({ dataDir, cwd, chatId, planPath, text });
  const quiz = parseQuiz(text);
  let plan = null;
  let planError = null;
  if (planPath) {
    try {
      plan = openPlans(dataDir, { allowedRoots: () => (cwd ? [dataDir, cwd] : [dataDir]) }).register({
        path: planPath,
        kind: mode === 'brainstorm' ? 'spec' : 'plan',
        chatId,
      });
    } catch (err) {
      // The expected case is "the agent has not written it yet", which is
      // normal for every brainstorming turn before the last one.
      planError = err?.name === 'PlanFileMissingError' ? null : (err?.message ?? String(err));
    }
  }
  return { mode, planPath, quiz, plan, planError, protocolBroken: quiz === null && plan === null };
}

/**
 * What a converge turn produced: the findings, written into the plan file
 * as new steps, and the verdict recorded on the plan. A clean check marks
 * the plan done (store.mjs::recordConverge) — that is the gate being passed.
 *
 * An agent that answered in prose is `protocolBroken`, exactly like a
 * guided turn without a quiz: nothing is recorded, and the plan's status
 * does not move, because "the agent said it looked fine" is not a check.
 */
function summarizeConvergeTurn({ dataDir, cwd, chatId, planPath, text }) {
  const findings = parseFindings(text);
  let plan = null;
  let planError = null;
  if (findings && planPath) {
    try {
      const plans = openPlans(dataDir, { allowedRoots: () => (cwd ? [dataDir, cwd] : [dataDir]) });
      plan = plans.register({ path: planPath, chatId });
      const round = (plan.converge?.round ?? 0) + 1;
      if (findings.findings.length > 0) plans.appendFindings(plan.id, findings.findings, { round });
      plan = plans.recordConverge(plan.id, { chatId, findings: findings.findings.length, converged: findings.converged });
    } catch (err) {
      planError = err?.message ?? String(err);
    }
  }
  return { mode: 'converge', planPath, quiz: null, plan, planError, findings, protocolBroken: findings === null };
}
