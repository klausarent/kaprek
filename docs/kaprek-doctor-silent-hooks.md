<!--
slug: kaprek-doctor-silent-hooks
meta-description: Use kaprek doctor to inspect four managed hook entries, read its ten checks, and understand the two changes available through --fix. Unofficial tool.
-->

# Checking a silent hook with kaprek doctor

![Cover text: “Entry, marker, file inspected.” and “Execution unchecked.” A mint outline encloses a schematic hook entry, its managed marker and a script file. A separate dashed circle represents execution left unchecked by kaprek doctor.](kaprek-doctor-silent-hooks-cover.jpg)

A hook stays quiet after a terminal session. You expected a session-end ledger entry, yet you have no clear sign that the hook ran. Before changing the installation, inspect the files with `kaprek doctor`.

The command checks the four kaprek-managed hook entries. It reads their settings and checks the script paths. It does not execute those hooks or establish whether Claude Code calls them. A clean result leaves that runtime question open.

## Start with the terminal report

Run the inspection without repair flags:

```sh
kaprek doctor
```

Without `--fix`, doctor reads local files and leaves the inspected configuration unchanged. It opens no network connection. The terminal report identifies the data directory and transcript scan root, then prints the checks with any detail lines.

For a shorter look at the installed hooks, `kaprek hooks status` shows one line per hook and the active policy mode. Doctor adds checks of the surrounding local state. Both commands belong to kaprek, which is free and open source.

### Read the hooks result closely

The four managed events are `Stop`, `SessionStart`, `SessionEnd`, and `UserPromptSubmit`. Doctor inspects their entries in the user-level `~/.claude/settings.json`. It finds managed entries by their `--managed-by` marker and checks whether each recorded command yields a script path. The referenced file must exist.

An unreadable settings file produces a warning. A partial installation can also warn, including when one entry points at a missing script. If no kaprek-managed hooks are installed, the result is `ok` with a message saying there is nothing to verify. Read that message before treating `ok` as evidence of an installation.

Here is a synthetic terminal excerpt. It shows only the hooks result from an invented installation; the path is fictional.

```text
hooks [ok] All four hook entries are installed, carry the --managed-by marker, and point at existing script files.
    Stop: installed, script present (C:/kaprek-demo/package/src/policy/hook-stop.mjs)
```

That line establishes a file-level fact about `Stop`. Doctor has not launched the script through the shell. It has not checked a hook execution log or counted successful calls.

### Investigate a missing SessionEnd entry

In this fictional example, a developer uses a demo workspace called `sample-notes`. After a session ends, the expected ledger entry is absent. They run `kaprek doctor` and read the hooks result. If `SessionEnd` points at a missing file, they have an installation problem to address. If all four entries pass, they record that finding and continue investigating actual hook execution. Repeating the same static check cannot establish whether the session-end event reached the script.

## Read the other nine checks

Doctor runs ten checks in total, including `hooks`. Each returns a status and a message. Several inspect data that may explain a separate symptom, such as missing transcript content or an inconsistent session ledger.

### Transcript samples and search schema

`transcript-drift` samples the ten most recently written transcripts. It counts broken JSON and lines with unknown types. The combined share warns from 1 percent and fails from 10 percent. This sample can help investigate a session that renders with missing content; it does not cover every transcript on disk.

`search-index` compares the stored schema version with the version this kaprek understands. A newer schema warns. An older schema receives `ok` with a note that kaprek drops and rebuilds it on the next open. The inspection itself does not trigger that rebuild.

### Policy loading and preset files

The `policy` result describes loading `policy.json`. It reports a fail-closed fallback to posture `ask` with a warning and a reason. A readable policy with an `ask` ceiling is stated explicitly. This check does not prove that individual policy rules produce the intended decisions.

`presets` parses the JSON files under `<dataDir>/presets/`. Broken files are named in a warning. Valid files are counted, giving you a specific filename to inspect when a saved preset is missing from the catalog.

### Session ledger and context state

The `ledger` check examines recent session events. An `end` event without a `start` warns, as does a second `end` for the same session. Those findings concern the recorded ledger. They do not establish why a hook failed to write an event.

`context-state` examines per-session working-directory state files. It counts files older than the seven-day sweep age and flags unreadable or malformed state. Without `--fix`, those files remain in place.

### Grants and trigger conditions

`grants` counts active grants and names those unused for over 30 days as cleanup candidates. Their idle age is information for the operator. Grants never expire on their own, and doctor does not revoke them.

`triggers-degraded` reads condition-error streaks from `runs.jsonl` and warns about degraded triggers. This check and `grants` can return `ok` with a skipped message when the corresponding feature is absent. A skipped check provides no evidence about a feature that was not inspected.

### Local proxy routing

`proxy-route` checks whether `ANTHROPIC_BASE_URL` points at the local kaprek proxy. It reads the settings environment block first, then the process environment. A missing proxy process or a different port produces `fail`; missing login startup can produce a warning when the route is set in settings.

This check reads local process metadata and probes process liveness. It opens no socket and does not start or repair the proxy.

## Choose a repair for the reported problem

The `--fix` flag performs exactly two kinds of change. It deletes orphaned context-state files using the same seven-day age condition as the automatic sweep. It also triggers the existing search-index rebuild path when the stored schema is equal to or older than the current schema.

A newer search schema is never rebuilt or deleted by this flag. The output reports fix steps as performed or skipped. It is not an advance confirmation screen.

Doctor does not repair hooks through `--fix`. For the documented hook repair sequence, use:

```sh
kaprek hooks uninstall
kaprek hooks install
```

Installation adds the four managed entries. It backs up an existing settings file first and leaves other hooks untouched. Afterward, inspect the entries again. Successful installation still leaves actual event delivery to be checked separately.

## Use JSON when another script reads the report

`kaprek doctor --json` prints a document containing `checks`, `fix`, and `summary`. Read the individual statuses or summary counts when another script needs to react to findings.

Doctor always returns exit code 0, including reports containing `fail`. A shell condition based only on that exit code cannot detect a failed check. The same caution applies when a check says it was skipped.

## Continue investigating hook execution

Doctor reads user-level hook settings. It does not inspect project-local `.claude/settings.json` files, validate third-party hooks, or test event matchers. It cannot establish whether hooks load from the intended working directory.

A shell can fail to execute a command whose recorded script file exists. Doctor does not test that shell behavior. Keep the file-level finding separate from any runtime evidence you collect afterward, especially when a hook remains silent after reinstallation.

## FAQ

### My hook never fires. Will kaprek doctor tell me why?

It checks the four managed settings entries, their `--managed-by` markers, and existing script paths; it does not execute hooks or establish whether Claude Code invokes them.

### Does kaprek doctor --fix repair my hooks?

No. It only sweeps orphaned context-state files and triggers an eligible search-index rebuild. The documented hook repair sequence is `kaprek hooks uninstall` followed by `kaprek hooks install`.
