// The environment of a turn kaprek starts.
//
// Claude Code prefers an API key or bearer token over the subscription login.
// One variable left in the shell that started kaprek would bill every chat and
// trigger turn to an API account, and nobody would see it. So no turn inherits
// one. CLAUDE_CODE_OAUTH_TOKEN stays: `claude setup-token` makes it from a
// subscription, and src/accounts/session.mjs decides which account's token a
// turn gets once accounts.json exists.
export const API_CREDENTIALS = Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);

/** A copy of `env` without `names`. Windows ignores case in variable names, a copied env object does not. */
export function withoutVars(env, names, platform = process.platform) {
  const key = (name) => (platform === 'win32' ? name.toUpperCase() : name);
  const removed = new Set(names.map(key));
  const out = { ...env };
  for (const name of Object.keys(out)) {
    if (removed.has(key(name))) delete out[name];
  }
  return out;
}

/**
 * The search path in a Windows environment. The variable is usually spelled
 * `Path`: process.env finds it under any spelling, a copy only under that one.
 * With both `PATH` wins, as it does when Node starts a process.
 */
export function windowsPath(env) {
  return env.PATH ?? env[Object.keys(env).find((name) => name.toUpperCase() === 'PATH')] ?? '';
}

/** What a Claude Code turn may inherit from `env`: everything except API credentials. */
export function turnEnv(env = process.env, platform = process.platform) {
  return withoutVars(env, API_CREDENTIALS, platform);
}

/**
 * What any other CLI (codex, grok, …) may inherit: no Claude credential at
 * all. `tokenVars` are the token variables accounts.json names.
 */
export function foreignEnv(env = process.env, tokenVars = [], platform = process.platform) {
  return withoutVars(env, [...API_CREDENTIALS, 'CLAUDE_CODE_OAUTH_TOKEN', ...tokenVars], platform);
}
