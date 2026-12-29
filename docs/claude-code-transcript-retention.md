<!--
slug: claude-code-transcript-retention
meta-description: Claude Code removes old local transcripts. Learn what cleanupPeriodDays controls, how kaprek indexes sessions, and how to switch on its own copies.
-->


# Claude Code Transcript Retention and kaprek

![On a dark background, the headline “File gone. Search hit gone.” appears above an abstract file card with a green dot and a horizontal line that stops before an empty area marked by four corners.](claude-code-transcript-retention-cover.jpg)

A Claude Code session is a file on your machine. Claude Code stores local session transcripts under `~/.claude/projects/` in `.jsonl` files.

Claude Code's current documentation says that local transcripts are kept for 30 days by default. The `cleanupPeriodDays` setting controls that period. The minimum is 1. A value of `0` fails validation. See the [Claude Code settings reference](https://code.claude.com/docs/en/settings-reference#cleanupperioddays) and the [application data documentation](https://code.claude.com/docs/en/claude-directory.md#cleaned-up-automatically).

A public [issue about transcript deletion](https://github.com/anthropics/claude-code/issues/62476) records users finding older local sessions gone. It concerns Claude Code behavior, not kaprek.

The boundary: Claude Code controls how long the source file exists. kaprek makes that existing file searchable. Since 0.12.0 it can also keep a redacted copy, if you switch that on.

kaprek is an unofficial, open-source tool. It has no connection to Anthropic.

## The 30-day deletion is the default, and it is quiet

### Where the transcripts live

A local transcript has a path shaped like this:

```text
~/.claude/projects/<project-slug>/<session-id>.jsonl
```

The project slug and session ID are placeholders. The file records the conversation and related turn data Claude Code writes locally.

### `cleanupPeriodDays` controls retention

`cleanupPeriodDays` belongs to Claude Code. It sets the number of days for local retention cleanup. The official documentation describes the settings locations, scopes, and precedence.

Changing this value controls Claude Code's cleanup. kaprek does not change the period or write that setting. If a session matters beyond the configured period, choose a retention method before cleanup reaches it. A longer Claude Code setting is one option. Keeping your own copy is another, and [kaprek can make one](#let-kaprek-keep-a-redacted-copy). Follow your local storage and privacy rules for that copy.

### Why `--resume` cannot find an old session

When the source file exists, Claude Code can use it to resume an older session. When it is removed, `--resume` cannot load that transcript. A session name or another history entry does not recreate the missing JSONL.

## What kaprek indexes while a session file exists

kaprek reads the Claude Code project directory and presents sessions as threads. It also builds a local full-text search index with SQLite FTS5. The index uses redacted content.

### A searchable thread per session

When kaprek scans a session file, it parses the JSONL and builds data for the thread view. The search index stores the session title and user and assistant text. Each indexed event is limited to its first 4,000 characters. Tool output, thinking blocks, and subagent transcripts are excluded.

A term can exist in a tool result and still produce no search hit. The thread view can show other parsed parts while its source file is available.

### The digest runs before the index

kaprek applies built-in secret redaction before it builds a digest and writes searchable content. The parser recognizes patterns for common keys, bearer values and URL credentials, and the value after a name in capitals that contains `TOKEN`, `SECRET`, `API_KEY` or `PASSWORD`. Redaction cannot identify every secret a user could write. The README lists [what stays readable](../README.md#what-redaction-leaves-readable).

The `--no-redact` flag changes digest redaction. The default keeps redaction enabled. Copies in `preserved/` are always redacted.

### Why the JSONL format can change

The JSONL format written by Claude Code is undocumented and can change. kaprek's parser skips malformed lines and well-formed lines with an unknown `type`. Those lines do not become thread events. `kaprek doctor` includes a `transcript-drift` check that samples recent transcripts and reports broken and unknown-type lines.

That diagnostic can show when the parser missed part of a transcript. It cannot recover an absent line or repair a deleted file.

## After the file is deleted

### By default, kaprek keeps nothing after the JSONL is deleted

Unless you switch on [its own copies](#let-kaprek-keep-a-redacted-copy), kaprek indexes a session while its file exists. When the file is deleted, the next reindex drops it.

During `buildSearchIndex`, kaprek scans the configured root directory and compares found sessions with its index. Orphan cleanup removes entries whose files are no longer under that root. It removes the session from the full-text and metadata tables. The search result disappears.

The thread route also needs the session file. After deletion, the old thread cannot be reconstructed from the search database. kaprek does not put back a file Claude Code removed, and `claude --resume` does not find kaprek's copies.

This article concerns the transcript itself. The separate [scratchpad article](keeping-scratchpad-files.md) describes temporary work products such as scripts, data, and images. Those files follow a different lifecycle and a different kaprek mechanism.

### A synthetic example

Consider this invented setup, with the copies switched off: a terminal user works on `shop-api`, and a made-up session ID is `sess-demo-7f3c`. While the JSONL file exists, kaprek can show it as a thread and include redacted user and assistant text in search. A reindex can find a phrase from that session.

Later, Claude Code's cleanup removes the JSONL because its configured period has elapsed. The next kaprek reindex sees that `sess-demo-7f3c` is gone. Orphan cleanup removes its search rows. The session disappears from search and the thread view. This example uses invented names and data.

## How to keep the original transcripts around

### Raise `cleanupPeriodDays` in `settings.json`

Set `cleanupPeriodDays` in the Claude Code settings scope that matches your need. Use the [official settings documentation](https://code.claude.com/docs/en/settings.md) to check file locations and precedence. The value affects Claude Code's cleanup. It does not instruct kaprek to copy files.

Check the setting on every machine where you use Claude Code. A setting on one machine does not change files on another.

### Let kaprek keep a redacted copy

Since 0.12.0 kaprek can copy transcripts itself. This part is unfinished and off by default. Create `retention.json` in kaprek's data directory (`~/.kaprek`, or the one `KAPREK_DATA_DIR` points to) with this content:

```json
{"enabled": true}
```

From then on "Build index" in the search view (`#/search`) first copies every transcript it finds, with its subagent transcripts, to:

```text
~/.kaprek/preserved/<project-slug>/<session-id>.jsonl
```

What to know before you rely on it:

- Copies are made only when you run "Build index". A transcript deleted before that is not copied.
- After Claude Code deletes the original, search still finds the session through the copy. The thread view cannot open it yet.
- The copy holds the whole conversation, tool output included. Secrets kaprek recognizes are replaced with `[REDACTED]`; everything else stays readable. Lines that are not valid JSON are left out.
- kaprek never deletes a copy, so the folder grows. Delete what you no longer need by hand.
- With `{"enabled": false}`, or without the file, kaprek makes no new copies, and the next "Build index" drops sessions that exist only as a copy from search. The copies stay on disk until you delete `preserved/`.
- Deleting kaprek's data directory deletes the copies too.

### Use `--dir <path>` for an existing copy

The `--dir <path>` option directs kaprek's transcript scan to the path you provide. The index and thread view read from that directory. This is useful when you already maintain a separate copy of the Claude Code projects directory.

The option changes what kaprek reads. It does not create the copy, monitor another machine, or restore gone files.

## Limits

### Local only

kaprek runs without its own account, API key, or hosted server. Search reads the directory you provide and stores its index in kaprek's data directory. Transcript indexing is local, not cloud retention. Copies in `preserved/` stay on the same machine and are no backup against a broken disk.

### Redaction is text-pattern based

Redaction covers patterns the parser knows. A sensitive value can pass through if it does not match: `password=…` in lowercase, a value of fewer than 6 characters, or one that reads as code or as a sentence. The README has [the list](../README.md#what-redaction-leaves-readable). Redaction is on by default.

### Unknown JSONL lines are skipped

Malformed and unknown-type lines are skipped. Search covers indexed title and conversation text within the limits above. An index shows that kaprek read a file at that time. It is not a transcript archive.

[kaprek](https://kaprek.com) is free and open source. Decide retention with Claude Code's setting, your own copy or kaprek's.

## FAQ

### Does kaprek keep my transcript after Claude Code deletes it?

Not by default. When the `.jsonl` file is deleted, the next reindex removes the session from search, and its thread can no longer be opened. With `{"enabled": true}` in `retention.json`, kaprek keeps a redacted copy in `preserved/` that search still finds. Only transcripts that existed at the last "Build index" have one.

### Can kaprek change Claude Code's retention period?

No. `cleanupPeriodDays` is a Claude Code setting. Change it in the appropriate settings file, keep a separate copy of the project directory, or switch on kaprek's copies.

### Can I search an older copy of my project transcripts?

Yes, if the copy still contains `.jsonl` files. Pass it with `--dir <path>`. kaprek reads that directory for its index and thread view.

### Does kaprek index the complete transcript?

No. Search indexes the title and redacted user and assistant text within its per-event limit. It excludes tool output, thinking blocks, and subagent transcripts. The thread view depends on what the parser can read.

### What if the transcript format changes?

Run `kaprek doctor` and inspect `transcript-drift`. The parser skips malformed and unknown-type lines. A copy in `preserved/` keeps unknown-type lines and drops malformed ones.

### Is this the same as preserving scratchpad files?

No. Scratchpad preservation concerns temporary work products such as scripts, data, and images. This article covers the session transcript in the project directory.
