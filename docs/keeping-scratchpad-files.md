# Keeping Claude Code scratchpad files with kaprek

![Headline "Keeping scratchpad files" on a dark background; on the right, two identical file icons on trays, joined by a green arrow pointing from left to right.](keeping-scratchpad-files-cover.jpg)

You return to a terminal session. The transcript mentions a script in the scratchpad. Opening that file fails because its directory is gone. The conversation still describes work you can no longer inspect on disk.

Two public reports describe scratchpad loss: [a Windows report about an active session](https://github.com/anthropics/claude-code/issues/102003) and [a Linux report after a reboot](https://github.com/anthropics/claude-code/issues/92166). They are the starting point for this article. They do not establish a common cause or a trend.

kaprek copies eligible scratchpad files at two sweep points. A successful copy can survive later scratchpad cleanup. The timing matters: a file must still exist when the sweep reaches it. kaprek is an unofficial tool with no affiliation to the makers of Claude Code.

## The scratchpad is temporary by design

### Where Claude Code writes work products

The layout kaprek looks for is `<os.tmpdir()>/claude/<projectSlug>/<sessionId>/scratchpad/`. Scripts, data files, and images can live there. The project and session directories identify which scratchpad the sweep should read.

### Why the OS cleans it up

A scratchpad under the OS temporary directory has no promise of permanent storage. Cleanup and reboots are reasons to treat it as disposable. The Windows report mentions a parallel instance, but that observation alone does not prove which process removed the directory. The copy mechanism does not diagnose the cause.

### What survives and what does not

A transcript entry that names a generated CSV is separate from the CSV itself. Keeping the conversation does not keep the bytes in that file. Artifact preservation concerns those files. Transcript retention belongs to a separate part of kaprek.

## What kaprek does: copy before cleanup

### Two sweep moments: Stop hook and reindex

When the configured Stop hook fires for a session, kaprek attempts a small sweep of its scratchpad. Stop is a turn boundary; it does not mean the whole session has closed. This sweep is best-effort and has a smaller byte budget.

A search-index rebuild also triggers a full sweep, subject to the file and session caps. The README names `POST /api/search/reindex` and the rebuild button at `#/search`. Neither trigger provides continuous monitoring between sweeps.

### Per-session manifest for idempotent re-runs

Copies go under `<dataDir>/artifacts/<projectSlug>/<sessionId>/`. Each session has a `manifest.json`. On another sweep, kaprek checks the recorded size and modification time. Unchanged files are neither hashed again nor copied again. Rebuilding the index therefore need not copy the same unchanged script repeatedly.

### Caps: 25 MB per file, 100 MB per session

The default full-sweep caps are 25 MB per file and 100 MB per session. The constants use `1024 * 1024` bytes per MB. A file above the individual cap is skipped. A file that would exceed the session budget is skipped too. A full sweep still has these limits.

**Synthetic example:** A terminal session creates `demo-summary.csv` from invented measurements and writes `plot-demo.py` beside it. Both files fit the caps. While they still exist, a search-index rebuild copies them into the corresponding artifact directory. Later, the scratchpad disappears. You inspect the copied CSV and script there. If cleanup had happened before that sweep, this example would have no saved files to inspect.

## What is preserved and what is not

### Files yes, redaction no

Preserved scratchpad files are copied verbatim. A text replacement inside an image or script could damage it, so this mechanism does not redact their contents. Treat a saved CSV as containing exactly the data it held in the scratchpad. Preservation is no evidence that a file is safe to share.

### Symlinks never followed

The scratchpad walker skips symbolic links to files and directories. A symlink pointing at another folder does not make that folder part of the sweep. This traversal rule limits which files kaprek considers; it does not inspect a copied file for sensitive content.

### Excluded directories: node_modules, .git, dist, __pycache__

The walker skips directories named `node_modules`, `.git`, `dist`, and `__pycache__`. An output inside `dist` is excluded even if you care about it. Keep that exclusion in mind when checking a missing artifact. The session budget is only one possible reason a file was left out.

## How to check what was saved

### Thread view: the Artifacts section

The README places preserved artifacts under an **Artifacts** section on the session's thread view. Start with the session whose transcript mentions the missing file. The section is a place to inspect what was preserved, rather than proof that every scratchpad file was copied.

### Triggering a full sweep: POST /api/search/reindex

From a terminal, the relevant API operation is `POST /api/search/reindex` on your running local instance. It rebuilds the search index and runs the full artifact sweep. Use your instance's actual address. The operation can only visit scratchpads still present in the directory tree it scans.

### Reading the manifest on disk

Look for `manifest.json` under `<dataDir>/artifacts/<projectSlug>/<sessionId>/`. Successful entries include the relative path, size, SHA-256 hash, and preservation time. Skipped entries can carry `too-large` or `session-budget`. A skipped entry records a reason, not a successful copy. The manifest describes the sweep's view of the scratchpad; it is not a version history. If a file disappears from the scratchpad while the directory remains, the next sweep drops its manifest entry. The copied file stays in the artifact directory.

## Limits stated plainly

### Only Claude Code scratchpads

This mechanism scans the Claude Code scratchpad layout described above. It does not preserve scratchpads from other agent CLIs. A file outside that layout is outside this sweep, even if an agent created it during the same terminal session.

### Best-effort at Stop hook time

The smaller Stop-hook sweep is an attempt to save eligible files at that boundary. It is not a guarantee that everything fits or can be read. Use the saved files and manifest to check the outcome before relying on a copy.

### A file gone before the sweep is gone

kaprek cannot copy a source file that has already disappeared. It does not prevent OS cleanup or reconstruct missing file contents from a transcript. Keep essential outputs in a location you deliberately retain. Artifact preservation is a bounded copying feature, not a backup system.

## FAQ

### Does kaprek preserve every file Claude Code creates in the scratchpad?

No. The full sweep has default caps of 25 MB per file and 100 MB per session. The Stop-hook sweep has a smaller budget. Symlinks and the four excluded directory names are also skipped.

### When exactly does kaprek copy scratchpad files?

It attempts a session sweep when the configured Stop hook fires. A search-index rebuild runs the full sweep within its caps. There is no promise of a copy between those events, and neither event can recover a file already gone.
