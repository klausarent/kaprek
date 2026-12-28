# Changelog draft

For the release after 0.11.0. Not released, no version number yet.

## If you sign in with an API key

Turns and reopened sessions no longer inherit `ANTHROPIC_API_KEY` or
`ANTHROPIC_AUTH_TOKEN`. If you only use an API key or a gateway token, sign in
with `/login` before you chat in kaprek.

## If you have an `accounts.json`

- A Claude session stays on the account it started on. Sessions from before this
  version have no note. Open them with plain `claude --resume <id>`.
- After `/clear` and `/branch`, the SessionStart hook notes the account for the
  new session id. It needs `kaprek hooks install`, and Claude Code 2.1.214 or
  later for `/branch`.
- `kaprek claude` refuses whatever continues a session without naming it by its
  id: `--continue`, `--fork-session`, `--from-pr`, `--teleport`, `--cloud` and
  `--resume` without an id. Run plain `claude` for those.
- `kaprek accounts exec` refuses the same, a shell command line it cannot read
  (`cmd /c …`, `sh -c …`), and a request that writes a session id into the name
  of an extra argument (`extraArgs: {"resume=<id>": null}`).
- `kaprek accounts exec` no longer starts the command on the `/login` when every
  account is full (exit 4) or none is usable (exit 5).
- An ACP client that loads a session of another account gets an error for that
  request. The agent stays on the account it was started with.
- While `accounts.json` cannot be read or names no valid account, no chat turn,
  `kaprek claude` or `kaprek accounts exec` starts. `kaprek accounts` says so.
- Give token accounts their `org` in `accounts.json`. Without it kaprek cannot
  tell when the variable holds another subscription's token. Once sessions are
  noted with an `org`, leave it in: without it they are refused.

## If you have no `accounts.json`

Your sessions run on the `/login` as before, and kaprek writes no account notes.
`kaprek claude` and `kaprek accounts exec` hand every switch on as before.
`kaprek accounts exec` now stops with exit 4 when the last reading says the
`/login` is full, the way `kaprek claude` already did.
