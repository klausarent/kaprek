// Streaming digest parser for Claude Code session transcripts (JSONL, up to 110 MB).
// Reads line-by-line via node:readline/fs.createReadStream — never loads the
// whole file into memory as a string.
import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import os from 'node:os';

const PERSISTED_OUTPUT_RE = /Full output saved to:\s*(.+)/;
const GIT_COMMIT_RE = /git commit/g;

// Secret redaction (SECURITY): tool inputs/results and text can contain real
// API keys from live sessions. Every known secret format is replaced BEFORE
// truncation, otherwise a key could get cut off right at the truncation
// boundary and become "accidentally" unrecognizable (not a reliable
// protection) — redaction must always precede truncation, never follow it.
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{20,}/g, // Anthropic/OpenAI/Stripe secret keys
  /sk_(test|live)_[A-Za-z0-9]{16,}/g, // Stripe sk_test_/sk_live_
  /cf[a-z]{1,3}_[A-Za-z0-9_-]{20,}/g, // Cloudflare
  /GOCSPX-[A-Za-z0-9_-]+/g, // Google OAuth client secret
  /1\/\/[A-Za-z0-9_-]{20,}/g, // Google refresh tokens
  /re_[A-Za-z0-9_-]{15,}/g, // Resend
  /ghp_[A-Za-z0-9]{20,}/g, // GitHub personal access token
  /github_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained PAT
  // Added after both peer reviews independently listed what slipped through.
  // Only shapes specific enough to never match prose or code: what is
  // redacted here is PERSISTED redacted, so a false positive does not cost a
  // warning, it permanently mangles a transcript. The fuzzier lowercase
  // key=value heuristic deliberately lives in the workflow EXPORT check
  // instead, where a false positive is a refusal someone can rephrase.
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack bot/app/legacy tokens
  /npm_[A-Za-z0-9]{30,}/g, // npm access tokens (npm_ + 36)
  /AKIA[0-9A-Z]{16}/g, // AWS access key id (exactly 20 chars)
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT (three base64url segments, both starting {")
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // PEM block, even when cut off
];

// Credentials inside a URL: `https://user:pass@host`. Kept out of
// SECRET_PATTERNS because the replacement preserves the username — losing
// WHICH account a transcript talked about would make it useless for the
// person rereading it, and the password is the secret half.
const URL_CREDENTIALS_RE = /(\/\/[^\s/:@]+):[^\s/@]+@/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g;

// NAME=value, NAME: value, "NAME": "value". Here the NAME gives the secret
// away, so it only counts in capitals: lowercase `token = …` is ordinary code
// (see the note on false positives above). Whatever stands in front of the
// keyword (GITHUB_TOKEN, X-API-KEY) needs no matching, it is kept either way.
// The suffix is capped so that a megabyte of TOKENTOKENTOKEN… stays linear.
//
// What stays readable on purpose is listed in the README under Privacy. Keep
// the two together: a gap that is not named there is a broken promise.
const SECRET_NAME = '(?:TOKEN(?!IZ)|SECRET(?!AR)|API[_-]?KEY|PASSWORD(?!LESS)|PASSWD)[A-Z0-9_-]{0,40}';
const SECRET_NAME_END_RE = new RegExp(`${SECRET_NAME}$`);
const BLANKS = '[ \\t\\u00a0]*';
// const TOKEN: string = "…", TOKEN: str = "…", var TOKEN string = "…"
// The blanks before it belong to the sign: twice in a row they are quadratic.
const TYPE = "(?:(?::[ \\t]*)?&?(?:'static )?(?:Optional\\[str\\]|Final(?:\\[str\\])?|SecretStr|[Ss]tring|str|any|bytes)(?: ?\\| ?(?:null|undefined|None))?[ \\t]*(?==(?!=)))?";
// Name and value as two entries: "name": "TOKEN", "value": "…", in YAML too.
const VALUE_KEY = `(?:,|\\r?\\n|\\\\{1,7}[rn])(?:\\s|\\\\{1,7}[nrt]){0,40}\\\\{0,7}["']?[Vv]alue\\\\{0,7}["']?[ \\t]*:`;
// Groups: name, quote after the name, blanks, sign, blanks, line break (after
// the | or > of a YAML block, too). Quotes may carry backslashes: JSON inside
// JSON inside a transcript.
const ASSIGNMENT_RE = new RegExp(
  `(${SECRET_NAME})(\\\\{0,7}["'\`]\\]?|\\*\\*)?(${BLANKS})${TYPE}(=>|={1,3}|:=|(?:\\?\\??|\\|\\||&&|\\+)=|\\?:|:(?!:)|${VALUE_KEY})((?:\\*\\*)?${BLANKS})((?:[|>][-+\\d]{0,2}[ \\t]*)?\\r?\\n[ \\t]*|[|>][-+\\d]{0,2}(?:\\\\{1,7}r)?\\\\{1,7}n[ \\t]*)?`,
  'g',
);
const OPENING_QUOTE_RE = /(\\{0,7})(["'`])/y;
// What can follow the quote that ends a string around the value …
const AFTER_QUOTE_RE = /[\s,;:)\]}]|\\{1,8}[nrt]|$/y;
// … and, more narrowly, what follows it in JSON or code. Decides when the
// value before the quote would be too short: pa",ss1 is a password.
const NEXT_ENTRY_RE = /(?:[)\]};,]*(?:\s|\\{1,8}[nrt]|$)|[)\]};,]+\\{0,7}["'`]|[)\]}]*[,:](?:\\{0,7}["'`]|[[{]|-?\d[\d.eE+-]*(?=[,}\]\s]|$)|(?:true|false|null)\b|[A-Za-z_]\w*[=:])|[)\]};,]*\??\.[A-Za-z]{2,60}\()/y;
const JSON_NUMBER_RE = /-?\d{1,40}(?:\.\d{1,40})?(?=[,}\]])/y;
// Points at a secret without being one.
const REFERENCE_RE = /^(?:\$[A-Z_][A-Z0-9_]*[,;)]*|\$\{\w+\}|\$\{\{[^{}]*\}\}|\$env:\w+|%[A-Z_][A-Z0-9_]*%|<[\p{L}_][\p{L}_ .:/-]*>|(?:process\.env|import\.meta\.env)\.\w+[,;)]*)$/u;
const COMMAND_RE = /\$\([A-Za-z][\w./-]{0,60}(?:[ \t][^\r\n]{0,200}?)?\)(?=[\s;,"'`\\)]|$)/y;
const NO_VALUE_RE = /^(?:undefined|required|optional|disabled|enabled|string|number|boolean)[.,;:!?)]*$/i;
// A count: MAX_TOKENS=200000000, TOKEN_LIMIT: 12_000_000.
const COUNT_NAME_RE = /^TOKEN(?:S|S?_(?:COUNT|LIMIT|BUDGET|USAGE|TTL))$/;
const COUNT_RE = /^\d[\d.,_]*[;)}\]]*$/;
const WORD_RE = /^\p{L}[\p{L}-]*[.,;:!?)]*$/u;
// The three below only count after a bare name with blanks around the sign.
//
// "SECRET: Zugangsdaten liegen im Tresor": two more words, or one that ends
// the sentence. `PASSWORD: Sommerferien # prod` is none.
const SENTENCE_RE = /\p{L}[\p{L}-]*[.,;:!?)]*[ \t]+\p{L}[\p{L}'-]*(?:[.!?]+(?=[\s"'`\\]|$)|[,;]?[ \t]+\p{L}[\p{L}'-]*[.,;:!?)]*(?=[\s"'`\\]|$))/uy;
// TOKEN = readToken(file), TOKEN = os.getenv("X"). A password holds a ( as
// well, so the first argument has to look like one and the call has to end.
const CALL_END = '\\)(?=[;,.)\\]}]{0,4}(?:[\\s"\'`\\\\]|$)|\\??\\.[A-Za-z_$][\\w$]{0,60}[(;,)\\s])';
const NAME_IN_CODE = '[A-Za-z_$][\\w$]{0,60}';
const CALL_RE = new RegExp(
  `(?:[A-Za-z_$][\\w$]{2,60}|${NAME_IN_CODE}(?:\\??\\.${NAME_IN_CODE}){1,8})\\((?:${CALL_END}|(?:\\\\{0,7}["'\`][^"'\`\\\\\\r\\n]{0,200}\\\\{0,7}["'\`]|${NAME_IN_CODE}(?:\\??\\.${NAME_IN_CODE}){0,8}|\\d{1,9}|[[{])(?:${CALL_END}|[,([{:+][^\\s]{0,200}?${CALL_END}|,?[ \\t][^\\r\\n]{0,200}?\\)))`,
  'y',
);
// TOKEN = config.token. `sommer.ferien` is a password.
const PROPERTY_RE = /(?:this|self|process|config|cfg|conf|settings|options|opts|params|props|args|env|ctx|context|req|request|res|response|secrets|vars|credentials|creds)(?:\??\.[A-Za-z_$]{1,60}){1,8}[.,;)]{0,3}(?=[\s"'`\\]|$)/y;
// Behind const, let and the like nothing unquoted is a password.
const DECLARED_RE = /(?:^|[^\w$])(?:const|let|var|val|final)\s+(?:[\w<>[\].]+\s+)?[\w$]*$/;
const DECLARED_CODE_RE = /[A-Za-z_$][\w$]{0,60}(?:\??\.[A-Za-z_$][\w$]{0,60}){0,8}(?:\(|(?<=\.[A-Za-z_$]{1,60})[.,;)]{0,3}(?=[\s"'`\\]|$))/y;

const NAME_BEFORE_RE = /[\w.-]*$/;

/** Does the sticky regex `re` match at `i`? */
function matchesAt(re, str, i) {
  re.lastIndex = i;
  return re.test(str);
}

/** True for what a secret's name can hold without it being a secret: a reference, a count, a type name. */
function isHarmlessValue(name, value) {
  return REFERENCE_RE.test(value) || NO_VALUE_RE.test(value) || (COUNT_NAME_RE.test(name) && COUNT_RE.test(value));
}

const QUOTES = '"\'`';

/**
 * Bit for a quote behind `slashes` backslashes. JSON escaping turns " into \"
 * into \\\": the level is the number of ones at the end of the count, and the
 * pairs before them belong to the text.
 */
function quoteBit(quote, slashes) {
  let level = 0;
  for (; slashes & 1; slashes >>= 1) level += 1;
  return 1 << (QUOTES.indexOf(quote) * 5 + Math.min(level, 4));
}

/**
 * Which quotes are open in the current line. Only an open one can end
 * something AROUND a value; any other belongs to the value (pa"ss). Moves
 * forward only, so a long line is read once.
 */
class OpenQuotes {
  open = 0;
  pos = 0;
  constructor(str) {
    this.str = str;
  }
  /** Reads up to `end`, starting at `from` if that is further: what lies between belongs to a value. */
  read(end, from = this.pos) {
    const { str } = this;
    let slashes = 0;
    for (let i = Math.max(from, this.pos); i < end; i++) {
      const c = str.charCodeAt(i);
      if (c === 92) {
        slashes += 1;
        continue;
      }
      if (c === 10 || c === 13) this.open = 0;
      // The apostrophe of a word ("don't") opens nothing.
      else if (c === 34 || c === 96 || (c === 39 && !(/\p{L}/u.test(str[i - 1] ?? '') && /\p{L}/u.test(str[i + 1] ?? '')))) this.open ^= quoteBit(str[i], slashes);
      slashes = 0;
    }
    this.pos = Math.max(end, this.pos);
  }
}

/**
 * End of the unquoted value starting at `start`: the next blank, or the quote
 * that closes something around it. `from` is the place to look from on, when
 * the value began before with a string.
 */
function runEnd(str, start, open, from = start) {
  let slashes = 0;
  for (let i = from; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c <= 32 || c === 160) return i;
    if (c === 92) {
      slashes += 1;
      continue;
    }
    if ((c === 34 || c === 39 || c === 96) && open & quoteBit(str[i], slashes)) {
      let own = 0; // backslashes that escape the quote; the pairs before them are the value's
      for (let rest = slashes; rest & 1; rest >>= 1) own = own * 2 + 1;
      const end = i - own;
      if (matchesAt(end - start < 6 ? NEXT_ENTRY_RE : AFTER_QUOTE_RE, str, i + 1)) return end;
    }
    slashes = 0;
  }
  return str.length;
}

/**
 * Index where the string ends that was opened by `quote` behind `depth`
 * backslashes, or -1 when it does not: the line ends first, or something
 * around it does (`open`). Every level of JSON escaping
 * turns \" into \\\", so more backslashes than the opening quote had mean a
 * quote inside the value, unless they are pairs belonging to the value.
 */
function closingQuote(str, i, quote, depth, open) {
  let slashes = 0;
  for (; i < str.length; i++) {
    const c = str[i];
    if (c === '\\') {
      slashes += 1;
      continue;
    }
    if (c === '\n' || c === '\r') return -1;
    if (c === quote && (slashes === depth || (slashes > depth && ((slashes - depth) / (depth + 1)) % 2 === 0))) return i - depth;
    if ((c === '"' || c === "'" || c === '`') && open & quoteBit(c, slashes) && matchesAt(NEXT_ENTRY_RE, str, i + 1)) return -1;
    slashes = 0;
  }
  return -1;
}

/**
 * Start and end of the secret in the assignment `m` (a match of
 * ASSIGNMENT_RE), or null when it holds none. Every null that depends only on
 * how the value BEGINS comes before runEnd(): the search then goes on inside
 * the value, and measuring the same megabyte again each time is quadratic.
 */
function secretSpan(str, m, quotes) {
  const [whole, name, nameQuote, before, sign, after] = m;
  const colon = sign.endsWith(':');
  const twoEntries = sign.length > 3; // "name": "TOKEN", "value": …
  let at = m.index + whole.length;
  let newline = m[6];
  const block = colon && newline !== undefined && /^[|>]/.test(newline);
  if (newline !== undefined && !colon && !/^\r?\n/.test(newline)) {
    at -= newline.length; // PASSWORD=|\n1x: only YAML has blocks
    newline = undefined;
  }
  OPENING_QUOTE_RE.lastIndex = at;
  const open = OPENING_QUOTE_RE.exec(str);
  // An empty variable: the next line is not its value, unless it is a string
  // (wrapped code). "TOKEN:" on a line of its own does have it there.
  if (newline && !colon && !open) return null;
  quotes.read(at);
  if (open) {
    const start = at + open[0].length;
    // `TOKEN=` in prose, "TOKEN=" + value in code: the quote ends what began
    // before the name. Shell can still glue the value on: 'TOKEN='abc.
    const from = NAME_BEFORE_RE.exec(str.slice(Math.max(0, m.index - 60), m.index))[0].length;
    if (!nameQuote && str.slice(Math.max(0, m.index - from - open[0].length), m.index - from) === open[0]) {
      if (open[2] === '`' || !/\w/.test(str[start] ?? '')) return null;
      quotes.read(start);
      const end = runEnd(str, start, quotes.open);
      return end - start >= 6 ? [start, end] : null;
    }
    const close = closingQuote(str, start, open[2], open[1].length, quotes.open);
    if (close < 0) {
      quotes.read(start, start); // opened nothing
      const end = runEnd(str, start, quotes.open);
      return end - start >= 6 ? [start, end] : null;
    }
    const next = close + open[0].length;
    // Shell glues "ab"cd together. Whatever ends a value does not, unless the
    // value were too short then: "a",b1cd is a password that begins with a quote.
    const goesOn = close - start < 6 ? !matchesAt(NEXT_ENTRY_RE, str, next) : next < str.length && !/[\s,;:)\]}&|<>.\\]/.test(str[next]);
    if (goesOn) {
      const end = runEnd(str, start, quotes.open, next);
      if (end > next && end - at >= 8) return [at, end];
    }
    const value = str.slice(start, close);
    if (value.length < 6 || isHarmlessValue(name, value) || /^\$\([A-Za-z].*\)$/.test(value)) return null;
    return [start, close];
  }

  if (matchesAt(COMMAND_RE, str, at)) return null;
  if (nameQuote && nameQuote !== '**') {
    // JSON: a nested object is searched on its own, a number ends at the comma.
    if (str[at] === '[' || str[at] === '{') return null;
    JSON_NUMBER_RE.lastIndex = at;
    const number = JSON_NUMBER_RE.exec(str)?.[0];
    // It becomes a string, in the quotes its name has.
    if (number) return number.length < 8 || isHarmlessValue(name, number) ? null : [at, at + number.length, nameQuote.replace(']', '')];
  }
  const blanks = before + after !== '';
  const bare = !/[A-Z0-9_]/.test(str[m.index - 1] ?? '');
  if (!twoEntries && !block && (newline || (bare && blanks))) {
    if (matchesAt(CALL_RE, str, at) || matchesAt(PROPERTY_RE, str, at)) return null;
    if (colon && matchesAt(SENTENCE_RE, str, at)) return null;
    if (matchesAt(DECLARED_CODE_RE, str, at) && DECLARED_RE.test(str.slice(Math.max(0, m.index - 80), m.index))) return null;
  }
  const end = runEnd(str, at, quotes.open);
  if (end - at < 6) return null;
  const value = str.slice(at, end);
  // "PASSWORD: secure" may be a sentence, "PASSWORD: hunter2" is not.
  if (end - at < 8 && blanks && WORD_RE.test(value)) return null;
  return isHarmlessValue(name, value) ? null : [at, end];
}

/** Redacts the values assigned to a secret's name. Name, sign and quotes stay, so JSON stays JSON. */
function redactAssignments(str) {
  let out = '';
  let done = 0;
  const quotes = new OpenQuotes(str);
  ASSIGNMENT_RE.lastIndex = 0;
  for (let m; (m = ASSIGNMENT_RE.exec(str)); ) {
    const span = secretSpan(str, m, quotes);
    if (!span) continue;
    const [start, end, quote = ''] = span;
    out += `${str.slice(done, start)}${quote}[REDACTED]${quote}`;
    done = end;
    quotes.read(start);
    quotes.read(end, end);
    ASSIGNMENT_RE.lastIndex = done;
  }
  return done === 0 ? str : out + str.slice(done);
}

// Secrets registered at RUNTIME by the code that owns them — currently the
// per-installation instance token (see src/server/token.mjs). Its format (64
// hex characters) is indistinguishable from a harmless sha256 hash, of which
// real transcripts are full, so no pattern above can catch it without
// redacting every commit hash and content digest in every session. Registering
// the one live value instead is exact: it can never over-redact, and it cannot
// be forgotten at a single call site the way "remember to redact the token
// here too" could.
const registeredSecrets = new Set();

/** Registers a literal secret value to be redacted from every string redactSecrets() touches. Values shorter than 16 chars are ignored — too short to replace without mangling ordinary text. */
export function registerSecret(value) {
  if (typeof value !== 'string' || value.length < 16) return;
  registeredSecrets.add(value);
}

/** Clears the registered-secret set. For tests, so one test's registered value cannot influence another's expectations. */
export function clearRegisteredSecrets() {
  registeredSecrets.clear();
}

/** Replaces known secret formats in `str` with [REDACTED]. Non-strings/empty stay unchanged. */
export function redactSecrets(str) {
  if (typeof str !== 'string' || str.length === 0) return str;
  let out = str;
  // Registered literals first: a plain substring replacement, so no escaping
  // question ever arises about a value that was never a pattern.
  for (const secret of registeredSecrets) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  out = out.replace(BEARER_RE, 'Bearer [REDACTED]');
  out = redactAssignments(out);
  out = out.replace(URL_CREDENTIALS_RE, '$1:[REDACTED]@');
  return out;
}

/**
 * redactSecrets() for a parsed JSON value: every string in it, the keys too,
 * the shape stays. A string under a secret's name ({"API_KEY": "…"} or
 * {"name": "API_KEY", "value": "…"}) goes as well, although name and value are
 * two strings here.
 */
export function redactJson(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value === null || typeof value !== 'object') return value;
  const entryName = value.name ?? value.Name ?? value.key;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => {
    const long = typeof v === 'string' ? v.length >= 6 : typeof v === 'number' && String(v).length >= 8;
    const name = long ? SECRET_NAME_END_RE.exec(/^value$/i.test(key) ? entryName : key)?.[0] : undefined;
    return [redactSecrets(key), name && !isHarmlessValue(name, String(v)) ? '[REDACTED]' : redactJson(v)];
  }));
}

/**
 * Truncates a string to `limit` characters; appends the ORIGINAL length.
 * Exported so other persistence paths (see src/orchestrator/run.mjs) can
 * apply the exact same truncation as a reloaded/historical digest, instead
 * of re-implementing it.
 */
export function truncate(str, limit) {
  if (typeof str !== 'string' || str.length <= limit) return str;
  return `${str.slice(0, limit)} …[truncated, ${str.length} chars]`;
}

/** Extracts the readable text from tool_result content (string or block array). */
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : block?.text ?? ''))
      .join('\n');
  }
  return '';
}

/**
 * Streams a JSONL transcript file in and returns the raw data needed for
 * event mapping and meta computation.
 */
async function collect(jsonlPath) {
  const rl = readline.createInterface({
    input: fs.createReadStream(jsonlPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  const events = []; // raw events, sorted by ts at the end
  const pendingToolUses = new Map(); // tool_use.id -> {msgId, name, input, ts}
  const messageIdsSeen = new Set();
  let toolCalls = 0;
  let gitCommits = 0;
  let firstCwd = null;
  let firstVersion = null;
  const models = new Set();
  let title = null; // the last ai-title line wins
  let lastPromptLeafUuid = null; // title fallback: last-prompt points at the final user prompt
  const userPromptsByUuid = new Map();
  let firstUserPrompt = null;
  let brokenLines = 0;
  let minTs = null;
  let maxTs = null;

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      brokenLines += 1;
      continue; // skip the broken line, parser keeps going
    }

    if (firstCwd === null && typeof obj.cwd === 'string') firstCwd = obj.cwd;
    if (firstVersion === null && typeof obj.version === 'string') firstVersion = obj.version;
    // Determine the time window across ALL lines with a timestamp, including
    // skipped ones (e.g. system/local_command) — reflects the actual session duration.
    if (typeof obj.timestamp === 'string') {
      if (minTs === null || obj.timestamp < minTs) minTs = obj.timestamp;
      if (maxTs === null || obj.timestamp > maxTs) maxTs = obj.timestamp;
    }

    // Marker lines without uuid/timestamp: ai-title carries the title,
    // last-prompt points at the final user prompt (title fallback), rest skipped.
    if (obj.type === 'ai-title') {
      title = obj.aiTitle ?? title;
      continue;
    }
    if (obj.type === 'last-prompt') {
      lastPromptLeafUuid = obj.leafUuid ?? lastPromptLeafUuid;
      continue;
    }
    if (!obj.timestamp || !obj.uuid) {
      // mode, permission-mode, queue-operation,
      // file-history-snapshot, file-history-delta, atis-latch,
      // custom-title, agent-name, cost-state, ...
      // (keep in step with KNOWN_TYPES in src/doctor/checks.mjs)
      continue;
    }

    const ts = obj.timestamp;

    if (obj.type === 'system') {
      if (obj.subtype === 'compact_boundary') {
        events.push({
          kind: 'compact',
          ts,
          preTokens: obj.compactMetadata?.preTokens ?? null,
          postTokens: obj.compactMetadata?.postTokens ?? null,
        });
      }
      // other subtypes (stop_hook_summary, turn_duration, local_command, ...) skipped
      continue;
    }

    if (obj.type === 'attachment') {
      continue; // no event mapping for hook attachments
    }

    if (obj.type === 'assistant' && obj.message) {
      const msg = obj.message;
      if (typeof msg.model === 'string') models.add(msg.model);
      if (typeof msg.id === 'string') messageIdsSeen.add(msg.id);

      for (const block of msg.content ?? []) {
        if (block.type === 'text') {
          events.push({ kind: 'assistant', ts, msgId: msg.id, text: block.text ?? '' });
        } else if (block.type === 'thinking') {
          // Claude Code often persists thinking as signature-only with an empty
          // text field — skip those instead of rendering empty accordions.
          const thinkingText = typeof block.thinking === 'string' ? block.thinking : '';
          if (thinkingText.trim() !== '') {
            events.push({ kind: 'thinking', ts, msgId: msg.id, text: thinkingText });
          }
        } else if (block.type === 'tool_use') {
          toolCalls += 1;
          if (block.name === 'Bash' && typeof block.input?.command === 'string') {
            // Only count within the actually executed command, not in
            // description/other input fields (which can mention "git commit"
            // in passing without one actually running).
            const matches = block.input.command.match(GIT_COMMIT_RE);
            if (matches) gitCommits += matches.length;
          }
          if (block.name === 'Agent') {
            const input = block.input ?? {};
            events.push({
              kind: 'subagent',
              ts,
              agentId: null, // still unknown at spawn time
              name: input.name ?? null,
              agentType: input.subagent_type ?? null,
              model: input.model ?? null,
              description: input.description ?? null,
            });
          } else {
            // Wait for the matching tool_result; remember a placeholder.
            pendingToolUses.set(block.id, { msgId: msg.id, name: block.name, input: block.input ?? {}, ts });
          }
        }
      }
      continue;
    }

    if (obj.type === 'user' && obj.message) {
      const msg = obj.message;
      const content = msg.content;

      // tool_result line? A single user line can carry SEVERAL tool_result
      // blocks (parallel tool calls answered in one message) — process all.
      const resultBlocks = Array.isArray(content) ? content.filter((b) => b?.type === 'tool_result') : [];
      if (resultBlocks.length > 0) {
        for (const resultBlock of resultBlocks) {
          const pending = pendingToolUses.get(resultBlock.tool_use_id);
          const resultText = toolResultText(resultBlock.content);
          let resultRef = null;
          if (resultText.includes('<persisted-output>')) {
            const match = PERSISTED_OUTPUT_RE.exec(resultText);
            resultRef = match ? match[1].trim() : null;
          }
          events.push({
            kind: 'tool',
            ts: pending ? pending.ts : ts,
            msgId: pending ? pending.msgId : null,
            name: pending ? pending.name : null,
            input: pending ? pending.input : null,
            result: resultText,
            resultRef,
          });
          if (pending) pendingToolUses.delete(resultBlock.tool_use_id);
        }
        continue;
      }

      // Real user prompt: content is a string or text blocks, not isMeta.
      if (!obj.isMeta) {
        let text = null;
        if (typeof content === 'string') {
          text = content;
        } else if (Array.isArray(content)) {
          const textBlock = content.find((b) => b?.type === 'text');
          if (textBlock) text = textBlock.text;
        }
        if (text !== null) {
          events.push({ kind: 'user', ts, text });
          if (typeof obj.uuid === 'string') userPromptsByUuid.set(obj.uuid, text);
          if (firstUserPrompt === null) firstUserPrompt = text;
        }
      }
      continue;
    }
    // other type values (e.g. unknown future markers) are ignored.
  }

  // Leftover tool_use calls without a matching tool_result (e.g. the session
  // was interrupted mid-tool-call) must NOT be silently dropped — surface
  // them as a tool event with result:null/resultRef:null instead.
  for (const pending of pendingToolUses.values()) {
    events.push({
      kind: 'tool',
      ts: pending.ts,
      msgId: pending.msgId,
      name: pending.name,
      input: pending.input,
      result: null,
      resultRef: null,
    });
  }

  // Title fallback for sessions without an ai-title marker (Claude Code does
  // not always generate one, e.g. headless runs): the final user prompt via
  // last-prompt.leafUuid, else the first user prompt. Capped for list views.
  if (title === null) {
    const fallback = (lastPromptLeafUuid && userPromptsByUuid.get(lastPromptLeafUuid)) ?? firstUserPrompt;
    if (typeof fallback === 'string' && fallback.trim() !== '') {
      const oneLine = fallback.trim().replace(/\s+/g, ' ');
      title = oneLine.length > 100 ? `${oneLine.slice(0, 100)}…` : oneLine;
    }
  }

  return {
    events,
    toolCalls,
    gitCommits,
    firstCwd,
    firstVersion,
    models,
    title,
    turns: messageIdsSeen.size,
    brokenLines,
    minTs,
    maxTs,
  };
}

/** Truncates a raw event's input/text/result fields per maxTextLen/maxToolLen. */
function truncateEvent(event, maxTextLen, maxToolLen, redact) {
  const applyRedact = redact ? redactSecrets : (str) => str;
  switch (event.kind) {
    case 'assistant':
    case 'thinking':
    case 'user':
      return { ...event, text: truncate(applyRedact(event.text), maxTextLen) };
    case 'tool':
      return {
        ...event,
        input: event.input !== null ? truncate(applyRedact(JSON.stringify(event.input)), maxToolLen) : null,
        result: event.result !== undefined ? truncate(applyRedact(event.result), maxToolLen) : event.result,
      };
    case 'subagent':
      // Agent-spawn name/description come straight from tool_use input, the
      // same untrusted source as any other tool input — must go through the
      // same redaction as everything else that reaches the digest.
      return {
        ...event,
        name: applyRedact(event.name),
        description: applyRedact(event.description),
      };
    default:
      return event;
  }
}

/**
 * Digests a session transcript file (and recursively its subagents) into a
 * compact, viewer-ready form.
 */
export async function digestSession(jsonlPath, { maxTextLen = 4000, maxToolLen = 1500, redact = true } = {}) {
  const stat = await fs.promises.stat(jsonlPath);
  const raw = await collect(jsonlPath);

  const events = raw.events
    .slice()
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
    .map((e) => truncateEvent(e, maxTextLen, maxToolLen, redact));

  const startedAt = raw.minTs;
  const endedAt = raw.maxTs;

  const transcriptDir = path.dirname(jsonlPath);
  const sessionId = path.basename(jsonlPath, '.jsonl');
  const subagentsDir = path.join(transcriptDir, sessionId, 'subagents');

  let subagents = [];
  let hasSubagents = false;
  if (fs.existsSync(subagentsDir)) {
    const entries = fs.readdirSync(subagentsDir).filter((f) => f.endsWith('.jsonl'));
    hasSubagents = entries.length > 0;
    subagents = await Promise.all(
      entries.map(async (fileName) => {
        const agentId = fileName.replace(/^agent-/, '').replace(/\.jsonl$/, '');
        const subJsonlPath = path.join(subagentsDir, fileName);
        const metaPath = path.join(subagentsDir, `agent-${agentId}.meta.json`);
        let meta = {};
        if (fs.existsSync(metaPath)) {
          try {
            meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
          } catch {
            meta = {};
          }
        }
        // .meta.json is written by Claude Code itself, not by this parser —
        // name/description can carry the same kind of freeform text as any
        // tool input, so it needs the same redaction before it reaches the digest.
        if (redact) {
          if (typeof meta.name === 'string') meta.name = redactSecrets(meta.name);
          if (typeof meta.description === 'string') meta.description = redactSecrets(meta.description);
        }
        const subDigest = await digestSession(subJsonlPath, { maxTextLen, maxToolLen, redact });
        return { agentId, meta, events: subDigest.events };
      }),
    );
  }

  return {
    meta: {
      sessionId,
      projectSlug: path.basename(transcriptDir),
      cwd: raw.firstCwd,
      // ai-title is a marker line from Claude Code, not something this
      // parser already filtered — it can carry secrets in the title text
      // just like any other free-text field, so it needs the same redaction
      // gate before it reaches the digest (API, meta cache, search index).
      title: redact ? redactSecrets(raw.title) : raw.title,
      startedAt,
      endedAt,
      models: [...raw.models],
      version: raw.firstVersion,
      machine: os.hostname(),
      turns: raw.turns,
      toolCalls: raw.toolCalls,
      rawBytes: stat.size,
      hasSubagents,
      gitCommits: raw.gitCommits,
    },
    events,
    subagents,
  };
}
