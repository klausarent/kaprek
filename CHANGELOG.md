# Changelog

## 0.12.0

### If you sign in with an API key

No turn kaprek starts and no session it reopens inherits `ANTHROPIC_API_KEY` or
`ANTHROPIC_AUTH_TOKEN` any more. Claude Code prefers them over your login, so a
key left in the shell was billed for every turn. If you only use an API key or a
gateway token, sign in with `/login` before you chat in kaprek. There is no
switch to keep the key. `kaprek claude` and the tabs of a handover already
dropped both in 0.11.0. Viewing transcripts needs no sign-in.

### If you have an `accounts.json`

- A Claude session stays on the account it started on: the next turn in the same
  chat, `kaprek claude --resume <id>`, `kaprek accounts exec` and `kaprek resume`
  go on there. They refuse and say why when that account is full, its token is
  missing, or the machine is logged in to another organization.
- Sessions from before this version have no note. Open them with plain
  `claude --resume <id>`.
- After `/clear` and `/branch`, the SessionStart hook notes the account for the
  new session id. It needs `kaprek hooks install`, and Claude Code 2.1.214 or
  later for `/branch`.
- `kaprek claude` refuses whatever continues a session without naming it by its
  id: `--continue`, `--fork-session`, `--from-pr`, `--teleport`, `--cloud`,
  `claude attach`, `claude respawn` and `--resume` without an id. Run plain
  `claude` for those. Where `claude` is a `.cmd` file other than the one an npm
  install writes, it also refuses a prompt that holds such a switch, a line break
  or one of `& | < > ^ % !`. Type the prompt inside Claude Code, or point
  `KAPREK_CLAUDE_PATH` at a `claude.exe`.
- `kaprek accounts exec` refuses the same, a shell command line it cannot read
  (`cmd /c …`, `sh -c …`), and a request that writes a session id into the name
  of an extra argument (`extraArgs: {"resume=<id>": null}`) or a switch into its
  value (`{"verbose": "--resume=<id>"}`), which claude-agent-acp up to 0.59 handed
  on as a switch of its own. A switch in `executableArgs` that continues a session
  is refused too.
- `kaprek accounts exec` no longer starts the command on the `/login` when every
  account is full (exit 4) or none is usable (exit 5).
- An ACP client that loads a session of another account gets an error for that
  request. The agent stays on the account it was started with. The error says
  whether the session is on another account or its own one is full. A session
  request behind a byte order mark or a no-break space is checked like any other,
  and one that is not valid JSON gets an error.
- While `accounts.json` cannot be read or names no valid account, no chat turn,
  `kaprek claude` or `kaprek accounts exec` starts. `kaprek accounts` says so.
- `kaprek accounts` names every entry it leaves out with the reason, a misspelled
  `org` for example. Going on with a session of such an account says the same.
- Give token accounts their `org` in `accounts.json`. Without it kaprek cannot
  tell when the variable holds another subscription's token. Once sessions are
  noted with an `org`, leave it in: without it they are refused.
- The Claude peer of the council runs on one of your accounts. With no room left
  on any of them it reports that and does not answer.
- A tab kaprek reopens no longer carries the account of the session kaprek itself
  was started from.
- `"probeModel"` in `accounts.json` sets the model for measuring an account's
  windows. The default stays haiku.

### If you have no `accounts.json`

Your sessions run on the `/login` as before, and kaprek writes no account notes.
`kaprek claude` and `kaprek accounts exec` hand every switch on as before.
`kaprek accounts exec` now stops with exit 4 when the last reading says the
`/login` is full, the way `kaprek claude` already did. An ACP client whose agent
is running by then gets an error when it loads an older session, with the time
the account is free again. New sessions and those already open go on.

### For everyone

New:

- `kaprek --version` (`-v`) prints the installed version.
- `kaprek update --help` (`-h`) prints the help. It used to look for a newer
  version and install it.
- An archive for transcripts Claude Code deletes, unfinished and off. With
  `{"enabled": true}` in `retention.json` in kaprek's data folder, "Build index"
  first copies every transcript to `preserved/` there, so a deleted session can
  still be found by search. The copies keep the whole text; only secrets kaprek
  recognizes by their pattern are blacked out. kaprek never deletes them. The
  thread view cannot open an archived session yet.
- `kaprek doctor` checks the proxy route: it fails when Claude Code is routed to a
  local kaprek proxy that is not running or listens on another port, and warns
  when the proxy does not start at login.
- The README has an Uninstall section and lists the exit codes of
  `kaprek council`. It now also describes correctly what the proxy changes on a
  request, what the Stop hook can and cannot stop, and which open questions the
  SessionStart hook counts.
- Five walk-throughs in `docs/`: the plan window before a session, transcripts
  Claude Code deletes, scratchpad files, a silent hook, and standing grants with
  answers from the phone.

Changed:

- Codex, Grok and GLM get no Claude credentials: no API key, no
  `CLAUDE_CODE_OAUTH_TOKEN`, none of the token variables from `accounts.json`.
- `--dir` refuses an empty value and one that starts with `--`. It used to take
  the next flag for a path.
- `kaprek update` refuses arguments it does not know or that contradict each
  other, with exit 1, before it asks the npm registry. It used to ignore them
  and update.
- The browser UI runs on React 19.

Fixed:

- Redaction covers the value after `TOKEN=`, `SECRET=`, `API_KEY=` and
  `PASSWORD=`, with or without a prefix like `MY_`, in quotes, after a colon, in
  JSON and in YAML (`TOKEN: |`, `name: TOKEN` with `value:`). The bare names used
  to stay readable, and so did `"MY_TOKEN": "…"`. The quotes around a value now
  stay. It still goes by patterns: names in lowercase, values under 6 characters
  (under 8 for some plain words), references like `$TOKEN`, counts like
  `MAX_TOKENS=…`, and what reads as code or a sentence after a bare name
  (`TOKEN = readToken(file)`, `PASSWORD: ask me for it`) stay readable. The README
  lists the known exceptions under "What redaction leaves readable".
- A tool call shown while it runs is redacted even when the secret stands before
  another field. It used to be passed on to the browser unredacted then.
- Sessions already in the search index keep the text they were indexed with. To
  redact them again, stop kaprek, delete `search.db` in its data folder and run
  "Build index".
- On Windows, a `claude.cmd` in a folder with a blank in its name starts. kaprek
  starts the program behind the `claude.cmd` of an npm install itself, so prompts
  arrive unchanged there. Other `.cmd` and `.bat` files get their arguments
  quoted: an `&` or `|` in one no longer runs as a command. An argument with a
  `%` or a line break is refused for those, and so is one the file itself would
  change (`^` with `call`, `!` with delayed expansion, quotes with `"%1"`).
- If a request cannot be passed on, the proxy answers 502 for it and keeps
  running.
- An action you approved for a trigger goes back to the inbox when its turn fails
  before it got to ask.
- `kaprek doctor` says so when the Claude Code settings cannot be read. It used to
  report that no hooks were installed.
- After an update, `kaprek update` names the right steps for an instance that is
  still running: `kaprek stop`, then `kaprek`.
- On Windows, `kaprek claude`, `kaprek accounts --probe` and the Grok peer find a
  CLI installed through npm (`claude.cmd`, `grok.cmd`) when the search path is
  spelled `Path`, as it is in PowerShell. They used to fail, `kaprek claude` with
  `spawn claude ENOENT`.
- Council consultations that start in the same millisecond are listed newest
  first.
- Every measurement of an account runs in its own new, empty directory. Before,
  all of them shared one fixed directory in the temp folder.
- The SessionStart hook speaks of "your memory files". It used to name the author
  of kaprek.
