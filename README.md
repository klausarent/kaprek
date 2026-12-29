# kaprek

Your Claude Code sessions never die — you just can't see them.

kaprek is a local supervision layer around the Claude Code
and Codex CLIs you already have. It keeps every session as a
searchable thread, runs scheduled triggers through that CLI,
and files approval questions to an inbox that survives a restart.

No API key. No account. No server of its own.

Status: early preview. Windows has the most real use.
macOS/Linux should work; issues welcome. Node 22+.

![kaprek's thread view — a session rendered as a conversation, with tool calls](docs/screenshot.png)

*The screenshot shows synthetic demo data, not a real session.*

## Quickstart

```
npx kaprek
# → opens http://127.0.0.1:4900 — all projects, all sessions, thread view
```

No install and no config for kaprek itself, and it has no account of its own. Ctrl+C stops the server.

Viewing transcripts needs nothing else. Chat and triggers need the `claude` CLI installed and signed in — kaprek runs your CLI and never asks for an API key. It also takes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` out of every turn it starts and every session it reopens: Claude Code prefers them over your login, so a key left in the shell would be billed for every turn.

## How you work with it: zero steps

With the hooks installed (`kaprek hooks install`, once), the daily loop needs no kaprek command at all. You work in your terminal as before; kaprek runs underneath:

- Your first Claude Code session of the day **starts the server itself** — no command, no browser tab ([Starting and stopping](#starting-and-stopping)).
- Every session start **injects what kaprek knows** about that directory — mission, project memory — and **syncs your memory files** into the store ([SessionStart](#sessionstart-what-kaprek-knows-about-this-directory)).
- If the session then wanders to a different directory — you open Claude Code in `~` and only `cd` into a project afterward — **the context follows it**: the next prompt you send re-checks the working directory and, if it changed, injects what kaprek knows about the new one ([UserPromptSubmit](#userpromptsubmit-context-that-follows-the-directory)).
- Every session end **updates the ledger** and **harvests remember blocks** ([Stop](#stop-what-the-hook-writes), [SessionEnd](#sessionend-closing-the-ledger-entry)).
- A big change that ends without a peer review **gets one automatic council nudge** ([Council as a gate](#council-as-a-gate)).

The only two commands worth remembering are for the exceptional moments: `kaprek resume` after a terminal crash, and `kaprek council "<question>" --diff` for a second opinion on demand. The browser at `http://127.0.0.1:4900` is for looking things up, not for operating anything.

## Updating

```
kaprek update          # look, and install if there is something newer
kaprek update --check  # only look
```

This is the one command that talks to the internet, and it says so before it
does. There is no check on start: a tool that phones home every time it boots
is a tool nobody can reason about.

What it does depends on how kaprek got onto the machine, because only one of
those can be updated by npm:

| Installed as | `kaprek update` |
| --- | --- |
| global (`npm i -g kaprek`) | installs the new version |
| through `npx` | tells you to run `npx kaprek@latest` — nothing is installed to update, and without `@latest` npx reuses its cache |
| a project's dependency | tells you to update it in that project |
| a git checkout | tells you to `git pull` — npm would overwrite your working tree; with uncommitted changes it says so first, because `git pull` is not allowed to overwrite them |

After a successful install, `kaprek update` asks the running instance which
version it actually carries (the same local question the single-instance lock
answers on start). If an older kaprek is still running, it says so and notes
that the running server picks up the new version at the next `kaprek stop`.

When anything goes wrong — npm missing, no permission to write the global
install, the registry not answering — the message ends with the line that
works from all of those anyway:

```
npx kaprek@latest
```

kaprek reads data directories written by older versions without complaint —
a missing field means the old behavior, never a crash. The fixtures pinning
those older formats live in `src/testdata/legacy-datadir/`, and every change
to a file format extends them.

## Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--port <n>` | `4900` | Port to listen on. If taken, tries up to 10 higher. |
| `--dir <path>` | `~/.claude/projects` | Root directory to scan for sessions. |
| `--no-redact` | off | Disable secret redaction in session digests. |
| `--no-open` | off | Don't open the default browser automatically. |
| `-h, --help` | — | Show usage and exit. |
| `-v, --version` | — | Print the version and exit. |

## Features

- Lists every project and session found under `~/.claude/projects`, sorted by recency.
- Thread view per session: user/assistant turns, tool calls, subagent transcripts.
- Streaming parser handles multi-hundred-MB JSONL files without loading them whole into memory.
- Secret redaction on by default, applied before any truncation.
- Zero runtime dependencies. The web UI ships as a prebuilt static bundle.
- Preserves a session's scratchpad work products (scripts, data, images) before OS temp cleanup deletes them — see [Artifact preservation](#artifact-preservation).
- Missions: name a goal once, point it at a real project directory, and every chat, task, and pending question of that work hangs together — see [Missions](#missions).
- Two engines: chats run on your Claude Code CLI by default, or on your Codex CLI — picked per chat, same approval flow, same inbox — see [Engines](#engines).
- Guided planning: say what you want to build and answer a few cards instead of a wall of questions; the plan lands at a path kaprek chose and shows up under [Plans](#plans) — with its full path, so you never go hunting through folders for it.
- Council: put your engines in four roles (lead, thinker, worker, peer) and ask the ones you are not using for a second opinion — kaprek shows where they disagree rather than smoothing it over. See [Council](#council).
- Recipes: a relay run's shape is a file, not code — who takes part, which handoff asks you first, which step may touch files. See [Relays and recipes](#relays-and-recipes).
- Memory with scopes: what one agent learned is there for the next one, and a scope that is not on your path upwards is invisible — see [Memory](#memory). Every entry carries its provenance (turn, file, import, manual) as a link; imported facts start unconfirmed.
- Standing grants: answer a question with **Always for this form** and kaprek stops asking for that one exact call — bound to the authorities you saw when you confirmed, reactivation asked once when those change, no expiry, revocable — see [Standing grants](#standing-grants).
- Approval history: every filed question that is no longer waiting shows what became of it — decision, who answered, how long it waited — and a run that died cancels its open questions instead of leaving them looking answerable — see [Approvals](#approvals).
- Skip-if conditions on triggers: a schedule whose precondition is false skips without a turn, a cost, or a notify; a broken condition skips too, loudly, and says `degraded` after five errors in a row.
- Morning digest per mission: one Markdown page of what ran at night, what is asking, and what it cost — numbers only, no model call — see [Missions](#missions).
- `kaprek doctor`: one command that checks transcript drift, hook installs, search-index and policy versions, presets, the ledger, and standing grants — and fixes only the two things that are safe to fix — see [kaprek doctor](#kaprek-doctor).
- Setup page (`#/setup`): which agent CLIs are installed and signed in on this machine, where their config lives, which MCP servers they have, which keys your `.env` defines — paths and names only, never a value — and how many standing grants are active.

## Missions

A mission (`#/missions`) is what you're trying to get done: a title, a goal,
and optionally the project directory the work lives in. Chats started inside a
mission are linked to it, board tasks can be linked to it, and the mission's
detail page shows what is waiting on you — the same durable inbox questions,
grouped by the work they belong to. There is only one interface: the same
missions page serves a weekend project and a client codebase alike.

**The working-directory rule, stated plainly:** by default every chat turn
runs in a jailed `<dataDir>/workspace` directory, so an agent never edits
whatever directory kaprek happened to be started from. A mission may point at
a real project directory instead. That is the one deliberate door out of the
jail, and it is bound to an explicit human act: you type the absolute path
once when creating the mission, it is checked to exist right there, and it is
re-checked on every turn — if the directory is gone the turn fails with an
error rather than silently falling back to the workspace. Every turn of that
mission (including follow-ups addressed by chat id alone) runs in the
mission's directory, with the same permission flow as any other turn.

Presets pre-fill a new mission: two generic ones ship built in (`blank` and
`guided-feature`), and you can add your own as JSON files under
`<dataDir>/presets/` — `{id, title, description, goalTemplate, firstPrompt}`.
A user preset with a builtin's id replaces it; an invalid file is skipped with
a warning, never a crash.

**Morning digest.** A mission's detail page has a digest card, and
`GET /api/missions/<id>/digest?since=&until=` builds the same thing: a
Markdown report of one window — the trigger runs of the night (ran / skipped
because the skip-if condition was false / skipped because the condition could
not be judged, with the short cause / failed, each with duration), the open
deferred questions with the time they have left against their 24-hour
deadline, costs and tokens, and the files the run records themselves name.
The digest is **numbers only, deliberately** — no model call, no engine, no
network anywhere behind the route — because kaprek's promise is "no network
except the update check", and a morning report that spends a turn to say what
the log already says would break both that promise and the rule that a digest
must never cost more than what it reports. A missing value stays `unknown`:
it is never written as 0 and never silently swallowed by a sum — the header
counts coverage ("Kosten bekannt für 3 von 5 Läufen"), and sums are labelled
as the known part. A mission with no runs in the window still gets its
digest, with the 0-line, not an absence. The window is the interval between
two local midnights as real time points, so a DST day is honestly 23 or 25
hours and the header states the actual span; the default window (no
`since`/`until`, epoch-ms or ISO) is yesterday's local day. Each build is
stored as `<dataDir>/missions/<id>/digests/<datum>.md` (the local date of the
window's end — for the morning default, today) and building again on the same
day **overwrites that one file**: the digest is a report, not a store; history
lives in `runs.jsonl`. `GET /api/missions/<id>/digests` lists the files on
disk. Delivery is kaprek's usual single command (`notify.json`), and the
digest's header names the window when you pipe it there. You wire that up
yourself with a schedule trigger whose command fetches the digest route and
feeds it to your notifier — for example, a trigger whose prompt is one line
that runs:

```
curl -s -H "x-kaprek-token: <token>" -H "x-app-request: 1" \
  "http://127.0.0.1:<port>/api/missions/<id>/digest" | ntfy publish my-morning-topic
```

No digest trigger is created for you — kaprek does not send anything you did
not ask it to send.

**Daily budget.** A mission can carry a daily budget in dollars
(`budgetUsd` on the mission, a number field on its detail page — empty means
no mission budget), and `policy.json` can carry a global default under
`"budget": {"defaultDailyUsd": …}`. Same posture semantics as the posture
dial: the policy default is a **ceiling**, and a mission may only ever
tighten it — the budget in effect is the **minimum** of the two set values
(`$5` on the mission under a `$10` default spends under `$5`; `$20` on the
mission under a `$10` default still spends under `$10`). With no value set
anywhere there is no limit, and the UI says exactly that instead of showing
a fake `$0.00 of $0.00`.

What counts is money, honestly: the sum of the cost figures the harnesses
actually reported for today's runs of the mission's chats (the same local-day
window as the digest — a DST day is 23 or 25 hours, the boundary is still
local midnight). Runs whose cost is unknown count on neither side of the
comparison: they are never treated as money, but they are not hidden either —
wherever a budget is shown the unknown count rides along, as in
"$3.40 von $10.00 · 2 Läufe ohne Kostendaten". A day with only unknown costs
cannot exhaust the budget, and the display says so instead of claiming $0.00.

The check runs **before a turn starts**, on the same path as the posture
ceiling, for every origin — never mid-run (a hard cap in flight would leave
half a turn's state behind). What happens past the budget depends on who is
asking (the I2 rule — direct requests always have priority, background work
pauses first):

- **Interactive (you typed it):** the turn is not started and not silently
  dropped either — kaprek files a deferred question to the inbox ("Tagesbudget
  der Mission erreicht — bekannt: $X von $Y, N Läufe ohne Kostendaten. Heute
  weiterfahren?"), answerable for 24 hours. **Allow** grants a grace day: until
  the next local midnight this mission is not asked again (the decision is
  recorded with its date; the day boundary — not a timer — retires it, and the
  mission's page shows "Budget überschritten, heute freigegeben"). **Deny**
  keeps the mission capped; the turn is refused with the budget and the stand
  named.
- **Triggers (background):** no question — nobody should be woken at 3 a.m.
  for a background check. The run is not started at all; it is recorded as
  `skipped: 'budget'` in the run log, shows up as "übersprungen (Budget)" in
  the trigger's run history and the digest, and does **not** count towards the
  trigger's degraded streak — this is normal scarcity, the same stance as the
  skip-if condition being false, not a fault.

Triggers have no mission binding in the data model, so their runs (and any
turn of a chat no mission owns) fall under the **global** default alone: with
`budget.defaultDailyUsd` set in policy.json they are bounded by it, without it
they sit under no budget at all. The run-count limits of the unattended
runner (count per hour, concurrent turns) are unchanged and sit beside this —
one counts runs, the other money. Changing `budget` in policy.json changes the
policy fingerprint (`policyVersion`), so receipts signed under it record the
cap they ran under, exactly as for a posture change.

## Advanced

The systems in this section are the advanced layer. They are in the app and they are not going away —
they are just not the headline: guided plans, the council, second engines, relays and recipes,
hierarchical memory, phone access on the LAN, the task board, and signed receipts.

### Plans

Say something like "let's build a small line counter" and kaprek offers to
work through it as a quiz: a few questions, each with two to four options and
a description of what choosing it means, plus a box for the answer nobody
listed. Answering sends the next turn with each question quoted next to your
answer.

When there is enough to design with, the agent writes the plan — to a path
kaprek decided BEFORE the turn started, not one it reports afterwards. That
inversion is the point. `#/plans` lists every plan, shows its absolute path
with a copy button, ticks steps straight into the file (so your editor and
your git see the same truth), and starts a chat that works through it.

A guided turn where the agent answered in prose anyway says so. The mode is
an instruction to a model, not a guarantee, and a quiet failure would leave
you with the old wall of text wearing a new label.

### Done is a claim — the convergence check

"Check the work against this plan" on `#/plans` starts a third guided mode,
`converge`: the agent reads the plan, looks only at the files and places the
plan itself names, and reports every gap as a fenced ` ```kaprek-findings `
block — `missing`, `partial`, `contradicts`, or `unrequested` (work nobody
asked for is reported, never removed), each with a severity, the evidence,
and the remaining work. kaprek appends the findings to the plan file as new
unchecked steps under a `## Convergence round N` heading, so they are
ticked off like any other step. Zero findings marks the plan done; that is
the only way past the gate without a name on it. Marking a plan done without
a clean check needs the name of the person who decided, and that override
is recorded on the plan and in every task receipt whose session the plan's
chat belongs to — a receipt with `converge` in its payload seals the plan's
state at signing time, so a later check or override invalidates it, like an
edited doc does. The gap taxonomy is spec-kit's (`/speckit-converge`); the
prompt, the fence, and the gate are kaprek's own.

**Edited outside kaprek.** Every plan carries a fingerprint of the file as kaprek last saw it — at registration, at a tick, at a converge round. A read that finds the file different says so: a badge in the list, a line in the detail with the time of that last sighting. Nothing is blocked by it; it is the one thing a reader needs to know before trusting the checkboxes, and the next tick or check brings kaprek's view up to date.

### Council

Four jobs, and whichever engines you have doing them:

| Role | Does |
| --- | --- |
| `lead` | Splits the work and puts the answers back together. |
| `thinker` | Architecture, algorithms, the analysis worth paying for. |
| `worker` | Boilerplate, tests, mechanical edits. |
| `peer` | Independent second opinion. Several are fine. |

No model name is wired into kaprek. Running Codex as the lead with Claude on
the peer bench is two dropdowns on `#/council`, and the suggestion you start
from is built from what is actually installed on your machine.

A consultation sends every peer the same package — the question, the files
worth reading, the constraints, what was already ruled out — in parallel and
read-only. A peer never sees your conversation: an investigation's thread
does not survive being handed over, and a peer answering from half the
context answers confidently and wrongly.

Peers answer with a verdict (`agree` / `concerns` / `disagree`), so one
dissenter means no consensus and you see the disagreement in the peer's own
words. If only one engine is installed, kaprek says there is no second
opinion to get instead of asking one model to review itself.

`off` / `plans` / `decisions` / `always` govern what kaprek asks **unasked**.
The "Second opinion" button in a chat works at every level, including `off`.
At `always` an ordinary turn gets one too, which is the expensive,
indiscriminate end of the setting and behaves like it says.

A peer that fails to answer twice in a row is skipped for a quarter of an
hour instead of being waited on for ten minutes again — and it is reported as
skipped, with the reason, because a quietly dropped peer would turn "two
engines agreed" into a sentence about one. That memory is per session: a cold
start tries everything once, since the CLI that was broken yesterday is
usually the one that was updated overnight.

One honest gap: `decisions` currently behaves exactly like `plans`. The
moment exists and is respected, but nothing in kaprek can truthfully report
"that was an architecture decision" yet, and guessing it from the text would
give you a setting that fires on the word "decided".

At `plans` and above, writing a plan is the moment that fires by itself: the
peers get the plan's path and read the file. That consultation does **not**
hold the turn open — it takes minutes, it runs beside the chat, and its
result lands in `#/chat` when it is done, whether or not the tab stayed open.
One consultation per chat at a time, two in total. A verdict about a plan you
edited afterwards is marked as stale rather than shown as review, and one
interrupted by a restart says so instead of being quietly asked again.

### From the terminal (`kaprek council`)

`kaprek council "<question>" [--file <path>]... [--cwd <dir>] [--constraint <text>]... [--diff [<ref>]] [--json]` asks the configured peers blind and in parallel, from any terminal — no browser turn needed. Files go out as the same redacted snapshots the web council uses; a secrets file is refused. The verdicts are printed and saved under `<dataDir>/council/cli/<timestamp>.json`.

Exit codes for the terminal command:

- **0:** a consultation result was returned, including an empty result where no peer answered. Dissent, unreachable peers and refused files do not change this code. A failure to save the result prints a warning and still exits 0. Read the result to assess the review.
- **1:** argument parsing failed, building the diff reported an error, or an exception was caught while preparing or running the consultation.
- **2:** no council is possible because no engine is set up yet or there is no peer distinct from the lead engine.

`kaprek council` without arguments, or with `-h` / `--help` as its first argument, prints usage and exits 0. These command exit codes are separate from the Stop hook's signals below.

`--diff [<ref>]` adds the working tree's changes against `<ref>` (default `HEAD`) as one more snapshot — `git diff --stat`, `git diff`, and the untracked files, combined into a virtual `git-diff.patch` and put through the same redaction as `--file`, at hunk granularity: a secrets file's own hunk is removed and named as `[redacted: <path>]` rather than the whole diff being refused. Capped at 200,000 characters; past that the snapshot is cut with a note. `--diff` and `--file` combine freely. Outside a git repo, or with nothing to diff, it prints why and exits 1.

### Engines

A new chat picks which already-installed, already-authenticated CLI runs its
turns: `claude` (the default) or `codex`. The choice is fixed at chat
creation — one conversation is one CLI session, and handing a resume id from
one CLI to another is not a thing — and shows as a badge afterwards; the
default engine deliberately shows nothing.

The Codex engine speaks JSON-RPC to `codex app-server`, spawned per turn the
same way `claude -p` is. Approvals work identically from your side: with the
default permission mode, Codex runs in a read-only sandbox, so every write it
wants becomes a question — in the live approval dialog or the durable inbox,
wherever the turn is running. Honest differences, declared by the registry
(`GET /api/engines`) rather than discovered mid-turn: Codex reports token
usage but **no dollar figure** (cost shows as unknown, never as a made-up
number), an approval cannot rewrite the proposed input on allow, and
Claude-specific options (allowed tools, MCP config, settings files) do not
apply.

A chat's own engine is still fixed at creation. A **relay recipe** is the one
place where several engines work inside one chat on purpose — see below.

### Relays and recipes

A relay is a controlled handoff between agents: each step is an event in the
chat log, under a budget, with a human gate. A **recipe** says who takes part
and in what order — it is data, and `<dataDir>/recipes/*.json` is yours to
add to. `GET /api/recipes` lists what is available; the relay panel picks one.

```json
{
  "id": "write-review-apply",
  "title": "Draft, review, then apply",
  "steps": [
    { "id": "write",  "agent": "grok" },
    { "id": "review", "agent": "claude" },
    { "id": "apply",  "agent": "codex", "tools": "full" }
  ],
  "edges": [
    { "from": "write",  "to": "review" },
    { "from": "review", "to": "apply", "requiresHuman": true },
    { "from": "apply",  "to": "write" }
  ],
  "budgets": { "maxRounds": 2, "hardMaxTurns": 12, "retriesPerDispatch": 1 },
  "escalation": { "onPeerFailure": "stop", "onBudget": "question" }
}
```

- **Edges carry the policy.** `requiresHuman` asks *before* the step on the
  far side runs, which is the only moment the answer can still change
  anything. The approval buys exactly one passage of that edge and no extra
  round; the same edge asks again next time round.
- **Two text peers ship today.** `grok` (Grok Build CLI) and `glm` (ZCode
  CLI, GLM-5.3 via the GLM Coding Plan) both speak the same one-turn, no-tools
  contract — a step names either the same way it names `claude` or `codex`.
  `glm` needs a one-time `zcode login`; kaprek looks for `zcode.cjs` at
  ZCode's default install path and reads `KAPREK_ZCODE_PATH` to override that
  if it lives somewhere else.
- **Tools are per step and fail-closed.** A step gets none unless it says
  `"tools": "full"`, and only `claude` and `codex` steps can — a text peer has
  no tools to give. A step that has them runs in the mission's own directory,
  and every action it takes goes through the approval inbox with the same
  24-hour window a trigger's question gets. That is what lets an overnight
  batch park on a question instead of being auto-denied.
- **Retries are budgeted**, with 15s then 30s of backoff, each attempt in the
  log under its own dispatch id. When they are spent, `escalation` decides:
  `stop`, `question` (ask you), or `notify` (carry on past the broken step and
  say so).
- **The deferred inbox is the only human gate.** Round gates, edge gates and
  peer-failure questions all land there — as does every approval a step with
  tools asks for. A relay step *waits* on its question rather than ending and
  being replayed later, so the answer reaches the process (and the engine)
  that asked it. The honest limit: that question lives as long as the relay
  turn does, not for 24 hours.

Refusals happen before a run starts, not three handoffs in: an unknown agent,
an unknown recipe id, a duplicate step id, or a step no edge leads to.

Starting a relay from a trigger stays deliberately closed — an unattended
loop that starts itself is the one thing on the kill list.

### Memory

What was learned while working, kept per scope, so the next agent starts
with it instead of rediscovering it.

A scope is `person:` → `project:` → `mission:`, and **visibility runs
upwards, never down**. A mission sees its project sees its person; a person
does not see into their missions, and two trees that do not share a parent
see nothing of each other. That single rule is both halves of what memory
has to do: what Codex learned about a project is there for Claude, and a
scope belonging to somebody else's work is not readable from yours. Both are
tests, not assurances.

A turn inside a mission is given what its scope knows — profile first, then
facts, evidence only on request — and can add to it by answering with a
fenced block:

````
```kaprek-remember
{"text": "the deploy token lives in the CI settings, not in .env", "kind": "fact"}
```
````

The agent supplies the text; kaprek attaches the owner. An agent that could
name its own scope could write into one it may not read. A chat outside any
mission has no scope and neither reads nor writes.

The profile is frozen for the length of a conversation: a profile line
written while a chat is running takes effect in the next one. It sits at the
head of every prompt in that chat, which is exactly what a provider's prefix
cache keys on — changing it mid-conversation would throw away every cached
token for the rest of it. Facts are not frozen; they arrive as they are
learned.

Every statement carries an origin and an age. Past 90 days without a verify
it still comes back, marked stale — an agent that forgets on a schedule is
one nobody can reason about. Forgetting is an event with a reason, and
evidence is a pointer into a session, never a copied excerpt. `#/memory`
shows one scope at a time; there is deliberately no "everything" view.

Every memory also carries its **origin**: a turn names the chat it was
learned in, a sync names the memory file, an import names its source file —
and `#/memory` renders each as a link back to that source. Import entries
start *unconfirmed* (`lastVerifiedAt` stays empty until a person presses
"Still true"): an import that wrote its assumptions down as checked facts
would poison the memory faster than anyone could correct it. Entries written
before origins were recorded are marked "ohne Herkunft" — shown, never
hidden.

When the same failure pattern shows up three times, kaprek writes down the
rule it would add and asks. Until someone accepts it, that proposal reaches
no prompt at all — a system that turns its own observations into active rules
re-educates itself out of sight. Accepted rules go into the prompt as
instructions; a rejected one is not proposed again.

Not built, deliberately: vector search, embeddings, automatic summarizing of
raw transcripts, syncing between machines.


**Confirmed, not duplicated.** An agent that learns something another agent already wrote down in the same scope confirms it: the entry's count goes up, its sources grow, and its stale clock resets — a fact that three sessions learned carries that on its face (`confirmed 3× by 2 sources`), and the 90-day clock stops nagging about what work keeps re-learning. Same text, same scope, same kind; a withdrawn fact is a new entry again.
### Answering from a phone (`--lan`)

kaprek listens on `127.0.0.1`. `kaprek --lan` also listens on this machine's
network address and prints a QR code:

```
http://127.0.0.1:4900

Also reachable at http://192.168.1.42:4900 — anyone on this network who has
the token can answer your questions.
The token is in the QR code below. Scan it with your phone:

  █▀▀▀▀▀█ ▀▄█▀▄ █▀▀▀▀▀█
  ...
```

Scan it and the phone lands on the approvals inbox, where allow and deny are
full-width buttons a thumb can hit. An overnight batch parks on its question
and the answer reaches the turn that is waiting for it.

What holds either way:

- **The QR carries a second, narrower token.** It may read the inbox and
  answer one question. That is the whole list — it cannot start a chat, read
  a transcript, or change a setting, and `PUT /api/notify` is refused
  outright, which matters because that route's job is to run a command. The
  token is generated per run and never written to disk, so it dies when
  kaprek stops.
- **In LAN mode the served page never carries the instance token** — not
  even to loopback. A reverse proxy or an `ssh -L` tunnel on this machine
  connects as `127.0.0.1` while forwarding for someone else, so trusting the
  socket would hand it the admin token. The browser on this computer gets the
  token from the URL fragment when kaprek opens it (a fragment never reaches
  the server or a proxy log); if you run with `--no-open`, the terminal
  prints that URL. Without `--lan`, kaprek binds to loopback only and the
  page is bootstrapped the usual way.
- **The Host check gains exactly one address**, this machine's own. A
  hostname pointed at that IP is still refused, so DNS rebinding gets no
  further than it did before.
- **`--lan` is a flag, not a setting.** Opening a port to a network should
  not be something you can switch on once and forget.
- On a machine with no network address, `--lan` stays on loopback and says
  so rather than printing a QR for an address that does not exist.
### Task board

A local task board (`#/board`) for tracking work against these sessions.

The core rule: a task can only be marked done once it carries a complete 7-field completion record — what triggered it, the outcome, the approach taken, the course including any detours or failures, how it was verified, the effort spent, and what's still open. All seven fields are required and enforced server-side, not just suggested by the UI. It's the discipline your future self wants but never keeps on its own.

### Receipts

A receipt is an ed25519-signed snapshot of a completed task: its doc plus its linked sessions, signed at the moment you ask for one. It proves that a given key signed this exact state at this time — it does not prove the work is good, and the agent name is self-declared, not a verified identity. The verify view shows valid/invalid; editing the doc after signing invalidates the receipt, because verification always re-checks against the task's current state, not a stored snapshot.

## Start (the Leitstand)

`#/start` is the landing page once kaprek is already running: a dark operations console showing what the machine is doing RIGHT NOW — turns in flight (with an abort button where the server can actually reach the run), the questions waiting on you with inline Allow/Deny, the runs since local midnight grouped by mission with their costs (summed only over the values the harnesses actually reported — an unreported figure counts as `unknown`, never as 0), degraded triggers, stale grants, and the last few answered questions. The page only reads and aggregates one route, `GET /api/leitstand` — nothing is stored, nothing is invented, and the only write paths it offers are the same `POST /api/approvals/<id>` answer and `POST /api/chat/<id>/cancel` abort the rest of the UI uses. The navigation is down to five entries (Start, Chat, Inbox, Missions, Sessions) with everything else behind "more"; `#/home` stays what it was — the guided assistant for a first visit — and an empty address bar lands on the Leitstand.

## Make something (`#/home`)

Four things you might want, three questions each, and a result you can point
at:

- **Build a small game** — one file you double-click, and it plays
- **Plan a city trip** — a plan per day you can print or put on your phone
- **Build a small tool** — something that does one job and runs again tomorrow
- **Make a reel with a teleprompter** — a script you read off the screen while filming

There is no second product behind this. Each one becomes an ordinary mission
with an ordinary preset, run by the same engines through the same approval
inbox. What differs is what gets asked and what gets shown: no engine picker,
no permission mode, no token count, nothing on screen that only means
something to someone who already knows how this works.

At most three questions, because a fourth is a sign the first three were
vague. Then it works, and tells you where the result is and what it
remembered for next time.

## Sharing a way of working

A workflow is one file that carries how a recurring job is done: the preset
that starts it, the relay recipe that runs it, the council level it wants,
and the handful of facts a newcomer to that work needs. `POST /api/workflows`
writes one; `POST /api/workflows/preview` shows what taking someone else's
would change *before* anything is written, since a workflow sets the council
level and adds a recipe.

Absolute paths and anything naming a secret are refused at export rather than
stripped out. A file with a hole where a path used to be still looks
complete, and the person receiving it finds out at run time — the person
exporting is the one who can fix it.

## Running it unattended

**Start with the machine** — off unless you ask, and it is one file:

```
kaprek autostart install    # writes it
kaprek autostart status     # shows the path AND the contents
kaprek autostart uninstall  # deletes exactly that file
```

Startup folder on Windows, a LaunchAgent on macOS, a `.desktop` file on
Linux. No registry keys, no scheduled tasks, no service — "what did that tool
install on my machine" has to have a short answer, and `status` prints the
file so you can delete it by hand if you would rather not trust the
uninstall.

**Being told a question is waiting.** A deferred question is by definition
one nobody is watching, so kaprek runs one command you choose:

```
PUT /api/notify  {"command": ["ntfy", "publish", "my-topic"]}
```

The question goes in on stdin; `KAPREK_CHAT_ID`, `KAPREK_TOOL`,
`KAPREK_SOURCE` and `KAPREK_URL` go in as environment variables. What happens
next is not kaprek's business — a phone push, a desktop toast, a line in a
log, whatever you already use.

Never through a shell, and the question's text is never part of a command
line: an agent chooses what a tool is called, and that text must not become
something a shell interprets.

Where that guarantee ends is worth knowing: kaprek passes those values as
literals, but your notifier is your script. `echo $KAPREK_TOOL` unquoted in a
shell script re-opens exactly the door kaprek just closed — quote your
variables. A notifier that fails, hangs, or does not exist
changes nothing about the question — it stays in the inbox either way.

kaprek ships no channels of its own on purpose. A built-in list of them is
never finished, and every entry is a dependency or a vendor.

### Skip-if conditions (schedule and heartbeat triggers)

A schedule that fires every morning into an empty inbox is nine blind turns
out of ten. A heartbeat or schedule trigger may therefore carry one
`condition`, checked after its window is claimed and before the turn starts:

- `file-exists` — the path must be there, or the run is skipped.
- `file-newer-than-last-run` — the path's modification time must be newer
  than the trigger's own last run in `runs.jsonl`. No separate state file:
  the run log is the source of truth.

A skipped run never becomes a turn — no cost, no request to Anthropic — but
it is written to `runs.jsonl` (`skipped: "condition"`) and shown as
"übersprungen (Bedingung)" in the trigger's run history. The window stays
spent, so the condition is not re-checked in the same slot.

Failure is a different thing than "false". A path the condition cannot even
judge — outside the workspace (including via a symlink out of it), or a stat
that fails for a reason other than "not there" — skips the run too, but
loudly: `skipped: "condition-error"` in the log, a notification naming the
cause ("Bedingung fehlgeschlagen: … — Lauf übersprungen"), and a counter on
the trigger. Five in a row mark the trigger as **degraded** in the trigger
list. By default a trigger stays skipped while its condition is broken;
`onConditionError: "run"` makes it run anyway, with the error recorded on
that run and the counter still counting. The form runs the condition once
before you can save and shows you the verdict, including the resolved
absolute path that gets stored.

Deliberately missing: a `command` condition. Probing it at save time would
make the save button an exec surface, killing a misbehaving child cleanly
needs real process-group semantics, and the environment it would inherit is
unchecked authority. It comes back as its own package if a case appears that
the two file conditions do not cover.

## Search

Full-text search across every indexed session, backed by SQLite FTS5. Requires Node 22+, since it uses the built-in `node:sqlite` module — on older Node it degrades cleanly, the UI reports search as unavailable instead of crashing. Only redacted content is indexed, same as the digest view. Build or refresh the index from the reindex button in the search view (`#/search`), or `POST /api/search/reindex`.

**Every hit says whether it still points at anything.** At index time kaprek keeps the absolute paths a session's text named (drive-letter and POSIX paths, and `dir/file.ext` mentions resolved against the session's working directory — up to 200 per session, from the same redacted text the index holds). At search time each hit checks them against the disk: `present` (still there, not touched since the session's own last write), `changed since` (modified after the session), `gone`. The line under the snippet reads like "5 files named · 3 still there · 1 changed since · 1 gone — src/old/parser.mjs (gone)"; a session that named no file gets no line, because no verdict is not a clean one. The check is `fs.stat` and a date, bounded at 50 paths per hit; nothing is inferred from content and nothing searches for where a file might have moved. The idea comes from heimdall (ArihantDeva/heimdall, MIT): rank first, verify each hit against the disk second. An index built before this feature is dropped whole on first open (schema version bump) and offers its reindex button — a session with no recorded paths would otherwise read as "mentions nothing".

The index only covers a session's title plus its user/assistant text, truncated to the first 4,000 characters per event — tool output, thinking blocks, and subagent transcripts are not indexed at all. A search miss doesn't mean the term isn't in the session; it may just be outside what's indexed.


**Subscription windows.** Both CLIs say during a turn where their window stands (Claude Code's `rate_limit_event`, codex's `account/rateLimits/updated`); kaprek has logged that signal per turn since M1 and now shows the latest per engine on `#/setup` — how full, when it resets, which window, and as of when it was seen. Read back from `runs.jsonl`, never asked of a vendor: a window kaprek has not seen since the last turn is shown with that time, which is the honest form of "as of". `GET /api/usage` returns the same, raw signal included.

When Claude Code deletes a transcript, the next "Build index" drops the session from search. With `{"enabled": true}` in `<dataDir>/retention.json`, "Build index" first puts a redacted copy of every transcript into `<dataDir>/preserved/`, and a deleted session is still found by search. The thread view cannot open it. More: [Claude Code Transcript Retention and kaprek](https://github.com/klausarent/kaprek/blob/main/docs/claude-code-transcript-retention.md).

## Artifact preservation

Claude Code writes scratchpad work products (scripts, data files, images) under `<OS temp dir>/claude/<projectSlug>/<sessionId>/scratchpad/`, alongside the transcript it also writes to `~/.claude/projects`. The transcript survives — that's kaprek's whole reason to exist — but the OS temp directory does not; it gets wiped routinely, and a scratchpad disappears with it while the transcript that references it lives on.

kaprek sweeps every session's scratchpad into `<dataDir>/artifacts/<projectSlug>/<sessionId>/` in two ways: automatically (best-effort, small byte budget) when the Stop hook fires for that session, and fully (no budget beyond the caps below) whenever the search index is rebuilt (`POST /api/search/reindex`, including the button in `#/search`). A per-session `manifest.json` makes repeat sweeps idempotent — unchanged files are neither re-hashed nor re-copied. Two caps bound disk usage: a single file over 25 MB is skipped (recorded in the manifest as `too-large`), and once a session's preserved total crosses 100 MB (20 MB for the hook's own smaller sweep) further files are skipped as `session-budget`. A session's preserved artifacts, if any, show up under an "Artifacts" section on its thread view.

A walk-through with made-up files: [Keeping Claude Code scratchpad files with kaprek](https://github.com/klausarent/kaprek/blob/main/docs/keeping-scratchpad-files.md).

## Plan windows and usage (`kaprek proxy`, `#/quota`)

The **Kontingent** page (`#/quota`) shows where each subscription stands: the
5-hour and 7-day window per provider, when each resets, and the tokens each
project used in the last 7 days.

Claude's numbers come from `kaprek proxy`, a pass-through you opt into:

```
kaprek proxy                                   # 127.0.0.1:4911, until Ctrl+C
set ANTHROPIC_BASE_URL=http://127.0.0.1:4911   # in the terminal you start claude from
```

Only `ANTHROPIC_BASE_URL` is set, so your saved claude.ai login stays the
credential and your plan's limits apply unchanged (Anthropic's gateway docs,
"Subscriptions and gateways"). The proxy forwards request bodies unchanged
and streams responses unbuffered. It strips hop-by-hop headers in both
directions and sets the upstream `host` to `api.anthropic.com`. It asks
upstream for an uncompressed response (`accept-encoding: identity`) so it can
read usage, and drops its own `x-kaprek-account` tag. Other headers pass
through unchanged. The `Authorization` header is never logged or stored.
It writes one line per request to
`<dataDir>/proxy/<hostname>/requests.jsonl` plus the latest windows to
`<dataDir>/proxy/<hostname>/quota/<account>.json`, one file per account. One
folder per machine, because the data dir is often synced; kaprek reads the
newest windows per account across all of them. An old `quota.json` from before
accounts is still read. What it never does: pool accounts, switch between them, route Claude
Code to other models, or store a token or a prompt.

- `kaprek proxy status` — running or not, and the last windows.
- `kaprek proxy autostart install` — start it at login (`kaprek-proxy.cmd` in
  the startup folder, beside kaprek's own entry). Only then is it safe to set
  `ANTHROPIC_BASE_URL` globally (for example in `~/.claude/settings.json`
  under `env`): with the variable set and the proxy down, Claude Code cannot
  reach Anthropic.
- **Undo:** remove `ANTHROPIC_BASE_URL`; `kaprek proxy autostart uninstall`.

Without the proxy, the Claude card falls back to the last `rate_limit_event`
a kaprek turn logged. Codex' card reads codex' own rollout files
(`~/.codex/sessions`); since 30 Sep 2026 codex logs `limit_id: "premium"`
without windows, and the card says so instead of showing nothing. Claude
Code's fast-mode check and WebFetch domain check still go to
`api.anthropic.com` directly, by Anthropic's design.

One evening walked through before a long run, with made-up values: [Check your Claude plan window before the session starts](https://github.com/klausarent/kaprek/blob/main/docs/check-plan-window-before-session.md).

### Several Claude subscriptions (`kaprek accounts`, `kaprek claude`)

If you hold more than one Claude subscription yourself, kaprek can start each
session on the one with the most room left, so a long run does not begin at
97 % and die halfway. Claude Code does the authenticating, with Anthropic's own
mechanisms: the `/login` credential, or a long-lived token from
`claude setup-token` passed as `CLAUDE_CODE_OAUTH_TOKEN`
([authentication docs](https://code.claude.com/docs/en/authentication)).
Accounts are never switched mid-session, the proxy never holds or swaps a
token, and sessions under a token have no claude.ai connectors or Remote
Control (Anthropic's limitation for such tokens).

1. For each extra account: `claude setup-token`, sign in with that account,
   copy the token into `~/.env`, e.g. `CLAUDE_TOKEN_KONTO2=…`.
2. Describe the accounts in `<dataDir>/accounts.json` (no secrets in it):
   ```json
   {"accounts": [
     {"id": "konto1", "label": "Konto 1", "tokenEnv": null, "org": "0a1b2c3d"},
     {"id": "konto2", "label": "Konto 2", "tokenEnv": "CLAUDE_TOKEN_KONTO2"},
     {"id": "konto3", "label": "Konto 3", "tokenEnv": "CLAUDE_TOKEN_KONTO3"}]}
   ```
   `tokenEnv: null` is the machine's `/login` account; `org` (a prefix of its
   organization id) binds it to that login when several machines share the
   data dir but are logged in to different accounts. Give token accounts their
   `org` too: a token does not say whose it is, so without `org` kaprek cannot
   tell when the variable starts holding another subscription's token.
3. `kaprek accounts` shows each account's 5h/7d windows and the next pick, and
   names every entry it leaves out with the reason (a misspelled `org`, say);
   `kaprek claude [args]` starts Claude Code on it. kaprek's own chat and
   trigger turns and the Claude peer of the council pick the same way. The
   other agents kaprek runs (codex, grok, GLM) get none of the token variables
   named here; your own [notify command](#running-it-unattended) keeps the
   environment kaprek was started with. Scripts ask `kaprek accounts pick --json`
   (the account id and the name of its token variable, never the token).

An account is picked while its 5-hour window is under 90 % and its 7-day
window under 95 % (`thresholds` in accounts.json); the least loaded wins and
a window past its reset counts as empty. An account never measured is not
taken for empty: it comes after every measured account with room, before
one over the thresholds. When every account is at 99 %, nothing starts and
the pick says when the first one frees up. An account whose last answer was
an auth error sits out for two hours, then gets another try.

The numbers come from answers: the proxy, the bridge watcher's run logs,
and the windows each kaprek turn reports. Anything else on the same
subscription (another machine, other agents) uses it unseen, so
`kaprek accounts [pick] --probe` first re-measures every account whose
reading is missing or older than `staleMinutes` (default 30): one turn on
the probe model per account, no tools, no settings, no MCP, nothing
persisted. The probe model defaults to haiku; set `"probeModel"` in
`accounts.json` to use another one (e.g. `"probeModel": "haiku"`). A full
account is rejected at no cost, one with room costs a few thousand tokens
and about three seconds. Accounts known to be full until a later reset are
not probed.

A session stays on the account that started it. With an `accounts.json`,
kaprek notes the account per session under `<dataDir>/account-sessions/`:
session id, account id and the organization id (for a token account the `org`
from `accounts.json`, if it has one). No token is written. The next turn in the
same chat,
`kaprek claude --resume <id>`, `kaprek accounts exec` and
[`kaprek resume`](#resume-after-a-crash-kaprek-resume) continue on that
account. They refuse, and say why, when it is full, when its token is missing,
or when the machine is logged in to another organization. An account with both
`org` and `tokenEnv` survives a `/login` to another organization: its sessions
go on with the token. If you take `org` out of `accounts.json` again, sessions
noted with it are refused until it is back.

Without an `accounts.json` kaprek notes nothing. `kaprek claude` then runs on
the `/login`. Chat turns and the tabs `kaprek resume` opens do too, unless you
set `CLAUDE_CODE_OAUTH_TOKEN` yourself: they keep it, `kaprek claude` does not.

An ACP client behind `kaprek accounts exec` names its session only after the
agent has started, and the account is picked at the start. A `session/load`,
`session/resume` or `session/fork` of a session from another account therefore
gets an error, and the agent keeps running on the account it has. So does a
session request that is not valid JSON; other text passes. While the last reading
says the account is full, a session the agent does not have open yet gets an
error with the time it is free again, also without an `accounts.json`.

`/clear` and `/branch` go on under a new session id, on the same account. The
[SessionStart hook](#claude-code-hook-optional) notes the account for that id,
so `kaprek hooks install` has to have run. For `/branch` it also takes Claude
Code 2.1.214 or later: older versions report a branch the way they report a
resumed session. Without the note, `kaprek claude --resume <new id>` refuses,
and `kaprek resume` opens the session on the `/login`.

With an `accounts.json`, `kaprek accounts exec` and `kaprek claude` refuse
whatever continues a session without naming it by its id: `--continue`,
`--fork-session`, `--from-pr`, `--teleport`, `--cloud`, `--resume` without an
id, `claude attach` and `claude respawn`. Run plain `claude` for those. Without
an `accounts.json`, both hand every switch on as it is. The `claude.cmd` of an
npm install on Windows is only a pointer: kaprek starts the program behind it.
Any other `.cmd` or `.bat` runs through cmd.exe. Arguments are quoted for it, and
one with a `%` or a line break is refused. So is one the file itself would
change: `^` when it uses `call`, `!` with delayed expansion, and anything that
needs quotes when it writes `"%1"` or a bare `%~1`. A second `.cmd` it starts is
not looked at. With an `accounts.json`,
`kaprek claude` then also refuses a prompt that holds such a switch or one of
`& | < > ^ !`, and `kaprek accounts exec` does so for every `.cmd`: type the
prompt inside Claude Code, or point `KAPREK_CLAUDE_PATH` at a `claude.exe`. A
session you switch to
with `/resume` inside Claude Code is out of kaprek's sight: it goes on under the
account the running process has.

An `accounts.json` that cannot be read, or names no valid account, counts as
there: no chat turn, `kaprek claude` or `kaprek accounts exec` starts until it
is fixed, and `kaprek accounts` says so.

Sessions from before this version, and from before you wrote an
`accounts.json`, have no note: open them with plain `claude --resume <id>`, and
start a new chat in kaprek.

## Starting and stopping

kaprek starts itself: once its SessionStart hook is installed (see [Claude Code hook](#claude-code-hook-optional)), opening your first Claude Code session of the day brings it up in the background, with no browser tab and no command to remember (`KAPREK_NO_AUTOSTART=1` turns this off). Running `kaprek` yourself afterwards opens the browser on the instance that is already up instead of erroring. `kaprek stop` ends it.

## Resume after a crash (`kaprek resume`)

Windows Terminal dies, twenty sessions with it. kaprek reads the session stores of all four engines — `~/.claude/projects`, `~/.codex/sessions`, `~/.grok/sessions`, `~/.kimi-code/sessions` — and reopens them as terminal tabs, one `wt` tab per session, with the engine's own resume command (`claude --resume <id>`, `codex resume <id>`, and so on). A Claude session with a noted account ([several subscriptions](#several-claude-subscriptions-kaprek-accounts-kaprek-claude)) opens through `kaprek claude --resume <id>` and stays on that account; any other Claude session runs on the `/login`.

`~/.claude/projects` holds more than terminal sessions — every headless/cron run through kaprek's own engines lands there too, and looks like a session someone could resume even though nobody ever will. By default, `kaprek resume` only lists claude sessions that showed up in the terminal-session ledger (`<dataDir>/ledger/sessions.jsonl`, written by the SessionStart/SessionEnd hooks — see [SessionEnd](#sessionend-closing-the-ledger-entry) below); a headless run that never touched those hooks stays hidden. `--unfiltered` (`?unfiltered=1` on the route) turns that off and shows everything, exactly as before this filter existed. Other engines (codex, grok, kimi) have no ledger concept and are never filtered.

- `kaprek resume` lists the sessions of the last 7 days (`--days N`), all engines, newest first. Each claude session the ledger knows about shows "open" or "ended (\<reason\>)"; sessions that ended within the same short window are marked as a crash group (computed only over the sessions actually shown — a filtered-out headless run cannot make a real terminal session look like part of a crash). Titles are shown through the same redaction as everywhere else.
- `kaprek resume --all` reopens every **open** session from the last 24 hours (`--hours N`), one tab after another with a short pause so Windows Terminal keeps up. A claude session the ledger already marked ended is never opened this way, even inside the window. Exit 0 when every tab opened, 1 when any failed.
- `kaprek resume <engine>:<id>` (a unique prefix is enough) reopens one session. Unknown or ambiguous → exit 2 with the candidates.
- `--no-skip` starts Claude without `--dangerously-skip-permissions`.
- `--unfiltered` also lists/resumes claude sessions the ledger has never heard of.

The same list and buttons sit at the top of `#/list` (`GET /api/resume/sessions`, `POST /api/resume`, `POST /api/resume/batch`) — each row shows the same open/ended badge, and "Alle der letzten 24 h fortsetzen" only ever reopens open ones. Resuming a specific session by `engine:id` (the two `POST` routes) always works regardless of the ledger filter — it is the *list* that is filtered, not the ability to jump straight to a session you already know the id of. Scan results are cached under `<dataDir>/resume-cache/`; a session is never opened by a test.

## Switching the Claude account (`kaprek handover`)

The prompt cache belongs to one account. A session that keeps running after `/login` to another subscription makes the new account read its whole transcript again. So before the switch every session writes down where it stands, and afterwards kaprek starts one **fresh** session per handover — never a resume.

1. A session opens a switch: `kaprek handover open --note "limit"` prints its id and remembers which sessions are open right now (and which account is logged in).
2. Every session reports the file a fresh session has to read: `kaprek handover add --switch <id> --file <absolute path> --section "<heading>"`, or `--nothing` when it has nothing open. The session id comes from `CLAUDE_CODE_SESSION_ID`, the start folder from the session's first ledger entry. Reporting again replaces the earlier report until a tab was opened from it (a start that was refused — folder or file gone — does not count); after that a new report is a new handover, so write an afterthought into the handover file instead.
3. You log in to the other account and press "Alle neu starten" on `#/handover` — or run `kaprek handover start --all` in a terminal of your own. Each handover opens a Windows Terminal tab in its folder with a new Claude session.

`kaprek handover` lists the current switch: every handover with its status, and the sessions that were open when it began and have not reported.

| Status | Meaning |
|---|---|
| `pending` | reported, not started |
| `nothing` | the session had nothing to hand over; listed, never started |
| `failed` | no tab could be opened (folder or file gone, CLI missing) and every attempt says so; the next start tries again |
| `unknown` | a start was requested and its outcome never written (a crash in between); stays unknown until a later attempt opens a tab, and is started again only on request |
| `spawned` | a tab opened; the new session has not been seen yet |
| `running` | the new session's transcript was found |

What it does and what it deliberately does not:

- **Only kaprek's words reach the command line.** The fresh session gets one short first prompt — `Übergabe <title> (<key>): Lies <start file> …` — made of fixed text, a title reduced to letters, digits, space and `._-`, and the path of a start file kaprek wrote (`<dataDir>/handover/start/<key>.md`, one per attempt, never rewritten). What the old session reported (file, section, instruction, note) is in that file. Windows PowerShell 5.1 does not escape quotes in arguments to native programs; free text from a session never goes there.
- **The tab does not inherit the old session.** kaprek's server is often started by the SessionStart hook and carries Claude Code's markers (`CLAUDE_CODE_CHILD_SESSION` and friends); a `claude` that inherits them saves no transcript. The start script removes them inside the tab, and for a start on the logged-in account also `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and the proxy route and account tag of a `kaprek claude` session. This applies to `kaprek resume` tabs too.
- **`--account login` or `auto`.** `login` (default) is whatever `/login` says now; if that is still the organization the switch was opened under, kaprek warns — on `#/handover` and in the terminal (two subscriptions in one organization look the same to it). `auto` runs `kaprek claude`, which picks the account with the most room and sets its token inside its own process; where `kaprek claude` would have to go through cmd.exe (a `.cmd` file that is not the one npm writes), `auto` refuses, because the prompt may not arrive whole.
- **A tab is not a session.** `spawned` turns into `running` when the scanner finds a Claude session whose first prompt carries the attempt key. A tab in which Claude died stays `spawned` and keeps its "Nochmal starten" button; after half an hour kaprek stops looking for its session.
- **One writer that decides at a time.** A start run and every report (`add`, `open`) take the same lock file, and read the protocol only once they hold it. A second start gets 409 / exit 3; a report waits for a running start (up to 90 s, then exit 3). The lock names its owner: it is taken over at once when that process is gone, and after fifteen minutes without a refresh when it still runs (a run refreshes after every tab); taking over and releasing happen under a second lock, so a run that was taken over cannot delete its successor's lock. Intent is written before a tab opens and the outcome after; a tab counts as opened only once the terminal process exists.
- **The old sessions stay out of the batch reopen.** A session that reported a handover (or "nothing open") is marked `handed over`: `kaprek resume --all`, `POST /api/resume/batch` and the button on `#/list` skip it, because reopening it is exactly the re-read the handover exists to avoid. Reopening it one at a time still works. Once a fresh session was started from the handover the mark stays; before that it lapses as soon as the old transcript grows more than half an hour past the report — the switch was called off and somebody works on there.
- **Started by the person.** `kaprek handover start` refuses inside a Claude Code session unless `--dry-run` or `--from-agent`; `POST /api/handover/start` takes ids and three options, nothing that becomes a command or an instruction, and answers 403 to anything but loopback — also with `--lan`.
- **Trust.** Whoever can write `<dataDir>/handover/log.jsonl` or the handover file decides what a fresh session is told to do, and that session starts with `--dangerously-skip-permissions` unless you untick it (`--no-skip`). Both are files of your own user account; kaprek adds no boundary beyond that.

kaprek does not run `/login`, does not close the old windows and does not hand over codex, grok or kimi sessions (their quotas are their own). The log is append-only: `<dataDir>/handover/log.jsonl`, earlier switches with `kaprek handover list --all`. Handovers an earlier switch still holds stay on `#/handover` with their buttons (`kaprek handover start <id> --switch <id>` in the terminal), so a newer switch cannot bury them.

## Claude Code hook (optional)

kaprek can install a Claude Code **Stop** hook that gently enforces the policy engine's rules (e.g. flagging a session that made a commit without a linked board task). It is opt-in only — nothing is installed by default.

A Stop hook runs when the agent tries to finish its turn, after the turn's tool calls have run. A `git commit` made during the turn has already happened. The hook can inspect the transcript and emit a warning or a request to block that Stop event. It cannot undo an action or enforce a task link before the commit. The policy check and the Council check use different signals, described below; Claude Code documents both in its [hooks reference](https://code.claude.com/docs/en/hooks#stop-decision-control).

- `kaprek hooks install` adds four entries to `~/.claude/settings.json` — the Stop hook, the SessionStart hook below, the SessionEnd hook, and the UserPromptSubmit hook (backs up the file first, leaves any other hooks untouched). The entries record the path of the copy you ran, so `npx kaprek hooks install` points them into npm's npx cache, which npm may clear; it installs anyway and prints a warning on stderr. For hooks that last, install globally first: `npm i -g kaprek && kaprek hooks install`.
- `kaprek hooks uninstall` removes only those entries, at any time, identified by a stable `--managed-by` marker so a later reinstall never creates a duplicate.
- `kaprek hooks status` shows whether each of the four is installed (one line per hook) and which policy mode is active.

### SessionStart: what kaprek knows about this directory

The same install adds a **SessionStart** hook. When a Claude Code session opens in a directory that is a kaprek mission's working directory, the session starts with what kaprek knows about that work, as context it can see: the mission's title and goal, the count of pending deferred questions from chats started inside that mission (with the inbox address when kaprek is running), the rules a person accepted from failure-to-policy proposals, and what earlier sessions wrote down for that project — the same rules and memory kaprek's own turns get, so a terminal session is no longer the one place they do not reach. Outside a mission directory, the hook can still add accepted rules and facts from an existing project scope, including inherited facts. It shows no mission or mission inbox count there. With no accepted rules or project facts, it produces no context. The whole block is capped at 1,500 characters. For it, the hook only reads kaprek's data. What it writes is kaprek's own bookkeeping: the start line in the [session ledger](#stop-what-the-hook-writes), which context the session already has, the facts from [your memory files](#memory-follows-your-memory-files), and, after `/clear` or `/branch` in a session with an [account](#several-claude-subscriptions-kaprek-accounts-kaprek-claude), the account of the new session id. It fails open on every error and exits on its own after three seconds — it must never slow a session down. Same shape as the Stop hook: one script, no daemon, uninstalled with the same command.

Only chats started inside the mission count. Chats attached later through the mission's link action are not counted. Trigger chats never belong to a mission, so their questions are not counted even when such a chat is linked; the mission page shows them. A relay runs inside an existing chat, so a relay hosted in a chat started inside the mission does count its gate questions.

### SessionEnd: closing the ledger entry

The same install adds a **SessionEnd** hook. It does exactly one thing: appends an `end` event (with Claude Code's session-end reason) to the session ledger described below, so `kaprek resume` can tell an open session from one that already ended. It reads nothing, writes nothing back to Claude Code (there is no output shape for this event), never blocks, and exits within one second on its own — this hook shares Claude Code's 1.5 s SessionEnd budget with whatever else has hooked into it.

### UserPromptSubmit: context that follows the directory

The same install adds a **UserPromptSubmit** hook. SessionStart only looks once, at the moment a session opens — a session that starts in one directory and later moves into another (for example, you open Claude Code in your home directory and `cd` into a project) never gets the context for the directory it actually ends up working in. This hook re-checks the working directory on every prompt and, when it changed since the last one, sends the same `buildSessionStartContext` block SessionStart would have sent had the session opened there.

The common case — no directory change since the last prompt — is checked against a small per-session state file under `<dataDir>/context/` and costs nothing more than that one read: none of kaprek's mission/memory/chat stores are even loaded unless the directory actually changed. An unknown directory or an unchanged one produces no output either way. Exit code 2 on this event would both block *and delete* the person's prompt, so unlike every other kaprek hook a bug here is not just unhelpful but destructive — it fails open on every error, never blocks, and exits within one second on its own. State files untouched for over a week are swept the next time a directory change writes a new one.

### Memory follows your memory files

On startup, resume and clear, the SessionStart hook also reads your own Claude Code memory files (`~/.claude/projects/<slug>/memory/*.md`, override with `KAPREK_MEMORY_DIR`) and remembers each file's `description` as a fact in its project scope, so a fresh kaprek starts already knowing what you have written down elsewhere. It only reads files that changed since the last sync, skips anything that looks like a bare secret, and gives up after 700 ms — a directory of hundreds of files catches up over a few session starts, not all at once.

### Stop: what the hook writes

Since the terminal is where the work happens, the Stop hook also makes the terminal count:

- **Session ledger.** Every Stop, SessionStart and SessionEnd appends one line to `<dataDir>/ledger/sessions.jsonl`: type (`start`/`stop`/`end`), session id, working directory, transcript path, timestamp, and — for `end` only — the session-end reason Claude Code reports (`clear`, `resume`, `logout`, `prompt_input_exit`, `other`). Nothing from the transcript itself. This is what tells `kaprek resume` a session apart from a headless/cron run that never touched a hook — see [Resume after a crash](#resume-after-a-crash-kaprek-resume) — and whether it ended (`lastType: "end"`) or is still open.
- **Remember blocks.** When the assistant's turn contains a fenced ```kaprek-remember block (same protocol as kaprek's own turns), its lines become memory facts in the scope `project:<basename(cwd)>` (created under `person:local` if missing), origin `terminal:<sessionId>`. Nothing else is harvested — no auto-summaries, no transcript excerpts. The hook reads the transcript in bounded chunks from the tail, remembers where it stopped (`<dataDir>/memory/harvest/`), and never re-writes a fact it already wrote.
- Budget: 1.5 s for the harvest; anything unfinished waits for the next Stop. Harvest errors are ignored. The policy and Council checks determine the hook's output and exit code.

Policy mode lives in `<dataDir>/policy.json`: `observe` (default) evaluates both rules and logs violations to `policy.log`, then returns allow. `warn` writes its reasons to stderr with exit 0; Claude Code does not pass that text to Claude. A policy `block` decision is emitted as `{"decision":"block","reason":"..."}` on stdout with exit 0. The policy check uses a per-session marker to avoid repeated block decisions. Internal errors fail open; the hook's three-second self-timeout exits 0. If the Council check fires, its exit-2 signal takes precedence over the policy output.

### Council as a gate

The Stop hook also checks the uncommitted diff for a Council nudge. The threshold is at least 5 files (including untracked files) or at least 150 changed lines from `git diff --stat HEAD`. The check uses a per-session marker to avoid repeated nudges. Any CLI Council result saved after the session's first ledger start suppresses the nudge, even if it came from another session. Without a recorded start, any existing result suppresses it. The message asks the agent to run `kaprek council "Review this change: defects, missed requirements, risky assumptions" --diff`, act on the verdicts or say why not, then finish.

When the Council check fires, the hook writes the reason to stderr and exits 2. This requests a block of the Stop event after the tool calls have run. The check fails open on missing git, git errors or an exceeded time budget. It is skipped when `stop_hook_active` is true or too little of the hook's time budget remains. Set `KAPREK_COUNCIL_GATE=0` to turn it off.

## Posture and hard denials

Two guards make "fail-closed" a setting rather than a sentence, both in `<dataDir>/policy.json`.

**Posture** is one dial, `"posture": "ask" | "edits" | "auto"`, in the same words as the chat picker's approval stance. It is a ceiling: a turn may pick any stance up to it, never past it. The default is `auto` (no ceiling — what every install before this field had). A mission can set its own posture on its page, and a mission's dial only ever tightens the global one in effect: `edits` under a global `ask` is still `ask`. A turn asked for past the ceiling is refused with a 400 naming the ceiling and where it comes from, not quietly clamped — a picker that says "auto" while the turn runs "edits" would be lying.

**Hard denials** hold in every posture, `auto` included. Built in and not switchable from an agent turn: writing an agent's own configuration (`~/.claude/**`, `~/.claude.json`, `~/.codex/**`, `~/.gemini/**`, `~/.kimi-code/**`, any `.mcp.json` — a turn that rewrites those rewrites the next session's rules), and a recursive delete aimed at a filesystem root, a home directory, or `*`. Add your own under `"hardDenials": [{"id": "…", "why": "…", "tools": ["Bash"], "command": "<regex>"}]` or with `"paths": ["**/secrets/**"]` (gitignore-style, `~/` and `//absolute` as in the CLI's own rules). Two layers enforce them: kaprek's own approval handler refuses the call whenever the CLI asks — chat, trigger, relay step, deferred inbox alike — and records the refusal as an approval event in the chat; and the settings file kaprek hands the CLI carries the path rules as `permissions.deny` (`Edit(~/.claude/**)` …), which the CLI evaluates itself and which is the only layer that still holds in `auto`, where the CLI never asks anyone. Command rules have no honest CLI form — the permissions reference itself notes that argument order defeats `Bash(...)` patterns — so those live in the handler only, and are a backstop for the obvious case, not a parser. A policy.json with a posture or hard denials of its own is fingerprinted into every task receipt signed under it (`policyVersion`); a default policy leaves the field null, so receipts from before this feature still verify.

## Approvals

Before an agent runs a tool it can be made to ask. What happens next depends on whether anyone is there.

**You started the turn.** The question appears in the chat you are looking at, the turn waits for your answer, and after 10 minutes without one it is denied. Unchanged, and right: you are already there.

**A trigger started the turn on its own.** Nobody is there, so nothing waits. The question is filed to the inbox and the agent is told, in the same breath, that the action has been filed and that it should carry on with everything else and finish its turn. Later you open kaprek, see the question in the floating box (bottom right, on every page) or under `#/approvals`, and decide:

- **Approve & run now** — kaprek starts a short follow-up turn in that same chat which runs exactly that one action. The approval is single-use and exact: the same call a second time, or a call one byte different, goes back into the inbox.
- **Deny** — recorded, nothing runs.
- **×** — hides the card in the box. It is not an answer: the question stays in `#/approvals`, stays answerable, and comes back into the box the next time the trigger asks.
- **Nothing at all** — after 24 hours the question lapses, quietly. A trigger that still wants it asks again on its next run.

This is a deliberate trade. The agent does not get to do the thing it asked for while you sleep, and a task that truly cannot continue without the answer will end unfinished. In exchange, nothing is held hostage to a question: no `claude` process parked overnight, no chat locked for hours, no trigger blocked behind one waiting for an answer that may never come.

One night walked through end to end, with a made-up project: [The question at 03:00](https://github.com/klausarent/kaprek/blob/main/docs/the-question-at-0300.md).

**What survives what.** A filed question survives the turn that raised it, and it survives restarting kaprek — it hangs on no process, and approving starts a fresh turn. A question in a live chat dialog does not: the turn waiting on it dies with the server, so those are marked `process gone` on the next start and refused rather than answered.

Two limits worth knowing. The action is replayed from the input kaprek stored, and inputs over 1 MiB are kept only as a preview — approving one of those starts a turn that asks again before it runs, with you there to answer. And a follow-up turn is a trigger turn like any other, so it is refused while another turn is running in that chat; approve again once it is done.

**Cancelled: a question withdrawn without an answer.** Some questions end because nobody answered AND nobody can any more — the run that asked was aborted or failed, its trigger was deleted, its mission was archived, or kaprek shut down. Those are recorded as `cancelled` with the reason, not as a deny (no human denied anything) and not as a pending entry that looks answerable. The record keeps its own `cancelledAt`, and the seven-day history window is counted from that moment, not from when the question was asked — a question asked on Monday and cancelled on Thursday stays on the record until the following Thursday. `#/approvals` has a second tab, **History**, showing what became of everything that is no longer waiting: the decision (allow or deny, with the message), who answered (you in the browser, the phone token, or the server's own deadline), how long the question waited, and — for relay gates, the only questions that belong to a run — the run id. Answering something that was already cancelled or lapsed is refused with a 409 naming the state that beat your click; nothing is ever answered twice, and nothing pretends a click worked when it changed nothing.

Entries from before this feature (no `runId`, no `cancelledAt`) stay valid records; the history tab shows a dash where a field was never written.

### Standing grants

Answering a question with **Always for this form** mints a standing grant: kaprek stops asking for that one exact call — same tool, and a hash of the *raw* input (before redaction, salted with a per-installation key kept in `grants.salt`), so two calls that differ only in a secret are different forms and ask separately. Matching happens at the moment a question would be raised, in a fixed order: a hard denial is answered first, the posture ceiling is never lifted by a grant, and only then does a grant speak — a grant replaces a question, nothing else. This applies in chat turns you start inside a mission; trigger runs and relay steps never redeem a grant, and their questions still go to the inbox.

The grant is bound to the authorities you saw when you confirmed it. If the hard-denials list changes, or the posture ceiling **tightens** (a mission dials itself below where you granted), the grant goes stale: it lifts nothing, and you are asked as if it did not exist. If the ceiling **loosens**, the grant does not silently wake up either — its first hit asks one reactivation question, and your answer re-confirms the grant (it acts again) or denies it away (it is discarded). Under a posture of `auto` grants simply sleep: there is no question for them to replace, and there is deliberately no silent fulfilment either.

There is no expiry date. A grant ends when you revoke it (the button in `#/approvals` under *Standing grants* — revocation is an event, the record stays readable, marked) or when a minted replacement supersedes it. Visibility replaces lifetime: every use is its own event in `grants.jsonl` with a hit counter and `lastUsedAt`, `#/setup` shows how many are active, and nothing depends on the approval log, which prunes after a week. Grants live only in the mission their question was asked in — a chat outside any mission cannot mint one, and "always, everywhere" is not offered in this phase.

**Shapes: "always for this form of call".** Beside the exact grant there is a second, broader stage. It is guarded harder than the exact one, because it generalises:

- **Derivation, not guessing.** The server derives a pattern from the raw input under a versioned rule (`DERIVATION_VERSION = 1` in `src/policy/grants.mjs`) — and the rule is deliberately narrow. It only generalises two things: a single `command` argument down to its command head (the first word — `npm test` mints "every Bash call starting with `npm`"), and a single file-path argument down to its containing directory, and only when that path lies inside the mission's cwd. Anything else — several arguments, relative paths, paths outside the mission, shell metacharacters in the head — is refused with `409 not-derivable`. Most tool calls are therefore exact-only, and that is the rule working, not failing.
- **Shown before saved.** A shape grant cannot be saved unseen. Before the mint, the server produces a preview — the rendered sentence ("would also allow: every Bash call whose command starts with `npm`") plus two or three concrete example inputs, labelled with whether the pattern would cover them — and the dialog must render them with your confirmation checkbox. The mint without that confirmation is refused by the *server* (`409 examples-not-shown`), not merely by the UI; a client that never showed you the examples gets nothing.
- **The fingerprint, and why it is narrow.** A shape grant is bound to `{posture, hardDenialsHash, missionId, derivationVersion}` — and deliberately NOT to a hash of the whole policy. The policy version also covers things like the chat mode or unrelated rules; hashing all of it would put every shape grant to sleep because someone tweaked an unrelated line, and a person faced with mass re-asks learns to click through them without reading. Each component is checked at every would-be hit: if the hard denials changed, the mission differs, the posture ceiling tightened, or the derivation rule version moved on (an old grant's pattern was derived under the old rule), the grant goes stale — it lifts nothing, you are asked, and the frame says why. A loosened ceiling asks the one reactivation question, exactly as for exact grants. In the question gate the order is: exact grants first, then shape, then the question — and when several shape grants cover the same form, the oldest wins. Exact grants are untouched by the derivation rule entirely.
- **What a shape does NOT capture — read this before using one.** The pattern is syntactic. It does not understand what a tool does with the arguments it ignores: every argument beyond the command head (or beyond the file's directory) is free — `npm test` and `npm publish` are the same shape. A tool whose semantics change between versions (or between missions with different tooling) is not detected. Path containment is checked lexically, not through the filesystem: a symlink under the prefix that points elsewhere would still match. If that is too broad for a tool, use the exact stage — it hashes the whole input and nothing else.

The honest limit is the same one every local gate here has: kaprek runs your CLI with your rights, and a local process that can act as you can call the same tools directly — a standing grant makes *you* less bored, it does not make the machine fence off another process. Against the agent itself the binding is real: different input, changed hard denials, a tightened posture, or a revoked grant all bring the question back.

Both grant stages and answering from a phone, walked through with a made-up mission: [A yes that stays inside one mission](https://github.com/klausarent/kaprek/blob/main/docs/standing-grants-and-phone-answers.md).

## What leaves your machine

kaprek runs agent turns. That changes the honest answer to "does anything leave my machine", so this section states it plainly rather than in a slogan.

**Stays on your machine.** Chat logs (`<dataDir>/chats/`), trigger configuration (`triggers.json`), the run and cost log (`runs.jsonl`), everything an agent writes in the workspace (`<dataDir>/workspace/`), the board, the search index and preserved artifacts. kaprek operates no server of its own, has no account, and sends none of this anywhere. The static guard test `src/no-network.test.mjs` fails the build if a network call is added to `src/` or `bin/`.

**The one exception, and it is a command you type.** `kaprek update` asks the
npm registry which version is newest — an update command that cannot do that
would be a button that does nothing. It runs only when asked, prints what it
is about to do first, and the same guard test pins it to
`registry.npmjs.org` and nothing else. There is no check on start.

**The second one, also opt-in: `kaprek proxy`.** When you start it and point
Claude Code at it, it relays those requests to `api.anthropic.com` — the host
Claude Code would have called anyway — and nowhere else; the guard test pins
`src/proxy/upstream.mjs` to that host. It keeps the plan-window headers and the
token counts, never your login or a message body. Not started, it does nothing.

**Goes to Anthropic.** Everything an agent actually processes. kaprek starts your local `claude` CLI as a subprocess, and that CLI talks to Anthropic under your account and your agreement with them — kaprek neither adds to nor removes from what the CLI sends. That includes:

- every chat message you type, and the tool results the turn produces;
- every trigger prompt, on every automatic run. A heartbeat trigger sends its checklist file along each time it fires. A file-watch trigger sends the paths that changed. A clipboard trigger sends the clipboard text that matched its pattern.

A trigger that runs every 30 minutes is 48 requests a day to Anthropic that you did not individually approve. That is the point of triggers; it is also worth knowing before you enable one on a workspace holding something sensitive.

**What the instance token protects against.** Every `/api/*` route requires the per-installation token, and the browser gets it from a `<meta>` tag in the served `index.html`. That stops a random web page you have open from driving your local kaprek: a foreign origin cannot read the response to `GET /`, so it never learns the token, and it cannot set the required header either.

It does **not** protect against other programs on this machine. Any local process can request `GET /` and read the token out of the HTML, then use the API exactly as you would — including starting agent turns and approving filed questions, which runs the approved tool call. The fix is a desktop shell that keeps the token out of HTTP entirely; that is on the backlog and not built. Until then, the security boundary is "you trust the software running under your own user account".

**What apps may do.** Only the apps bundled with kaprek are loaded. Anything you drop into `<dataDir>/apps/` is found, listed on the Apps page as not loaded, and skipped — because every app's tools run inside one shared Node process, so a third-party app could patch `JSON.stringify` or `process.stdout.write` and read or rewrite another app's results, and a synchronous loop in one would wedge them all. That stays shut until app handlers run isolated. `KAPREK_ALLOW_USER_APPS=1` loads them anyway; setting it is a decision to open exactly that gap.

For the apps that do load, file access is genuinely enforced: the MCP server runs under Node's `--permission` model with a narrow allowlist (write only inside the workspace, read only the app directories and the workspace — see `src/apps/mcp-config.mjs`).

Their **network access is not restricted at all.** Node's permission model has no network scope, so an app handler can open any connection it likes. The `policy.dataEgress` and `policy.externalAction` fields in a manifest are display metadata for the Apps page; nothing enforces them. This is why bundled apps are reviewed with kaprek and third-party ones are off by default.

**The tool list heals itself, and the first run after a CLI update may fail.** kaprek asks the `claude` CLI which tools it has and keeps a learned list, so that a tool the CLI added is covered by the approval rules instead of slipping past them. When the CLI gains a tool kaprek has never seen, the next trigger run stops fail-closed rather than proceeding with an unverified list — and records what it learned. The run after that generally succeeds; on our own machine it took two. This is deliberate: the safe direction for an unknown tool is to stop, not to allow.

## Uninstall

There is no single uninstall command. kaprek writes to three places (see [Privacy](#privacy)), plus up to two startup entries if you turned them on. Remove them in this order, while the `kaprek` command still works:

1. **Hooks.** Run `kaprek hooks uninstall`. It deletes kaprek's four entries from `~/.claude/settings.json` and leaves other hooks alone. Do this first: the SessionStart hook starts kaprek again with your next Claude Code session. Before each change kaprek saved a copy of the file beside it as `settings.json.bak-<timestamp>`; delete those copies once you no longer need them.
2. **Startup entry.** If you ran `kaprek autostart install`, run `kaprek autostart uninstall`. `kaprek autostart status` prints the file's path and contents if you would rather delete it by hand.
3. **Proxy.** If you used `kaprek proxy`, first remove `ANTHROPIC_BASE_URL` wherever you set it (your terminal, or `env` in `~/.claude/settings.json`), then run `kaprek proxy autostart uninstall`. Keep that order: with the variable set and the proxy gone, Claude Code cannot reach Anthropic. Restart any Claude Code session that still uses the proxy, then stop the proxy itself: press Ctrl+C in its terminal, or, if it was started at login, run kaprek proxy status for its pid and end that process. kaprek stop does not stop the proxy.
4. **Server.** Run `kaprek stop`.
5. **Data directory.** Delete `~/.kaprek`, or the directory `KAPREK_DATA_DIR` points to. It holds the search index, the signing keys, the approval inbox, policy files, preserved scratchpad artifacts, the transcript copies in `preserved/` if you switched them on and, if you used the proxy, its request logs. Deleting it cannot be undone. For a session Claude Code has already deleted, the copy in `preserved/` may be the only one left; move that folder elsewhere first if you want to keep it.
6. **Metadata cache and peer raw logs.** Delete the folder `kaprek-meta-cache` in your OS temp directory. kaprek drops entries older than 30 days on its own. Also look for folders starting with `kaprek-peer-` and `kaprek-glm-turn-` in the same temp directory — council peers leave their raw stdout/stderr logs there and do not clean them up automatically.
7. **The program.** Installed with `npm i -g kaprek`: run `npm uninstall -g kaprek`. Used only through `npx kaprek`: nothing is installed; the copy lives in npm's cache.

What you set up by hand stays in place: tokens you copied into `~/.env` for several Claude subscriptions, and environment variables such as `KAPREK_DATA_DIR` or `KAPREK_NO_AUTOSTART`. Remove them yourself if you no longer need them.

## Privacy

- **Local only.** The server binds to `127.0.0.1` and rejects requests with a foreign `Host` header — enforced by the server's own tests (`src/server/server.test.mjs`).
- **Redaction on by default.** Known secret formats (API keys, Stripe/GitHub/Cloudflare/Google tokens, Bearer headers) are replaced with `[REDACTED]` before a digest is built, and so is the value after a name that contains `TOKEN`, `SECRET`, `API_KEY` or `PASSWORD`: `TOKEN=…`, `DB_PASSWORD: "…"`, `{"API_KEY": "…"}`. This goes by patterns, so [some values stay readable](#what-redaction-leaves-readable). Opt out consciously with `--no-redact`. Behavior is checked by an end-to-end test (`src/redaction-e2e.test.mjs`).
- **Artifacts are the one exception to redaction.** Preserved scratchpad files (see [Artifact preservation](#artifact-preservation)) are copied byte-for-byte, in the clear, under `<dataDir>/artifacts/`. They are not chat transcripts — they're work products (scripts, data, images) — and running secret-redaction text substitution over arbitrary file content, including binaries, would silently corrupt it. Preservation stays strictly local either way: nothing here is ever sent anywhere.
- **Read-only, with one opt-in exception.** kaprek never writes to `~/.claude` unless you explicitly run `kaprek hooks install` — see [Claude Code hook](#claude-code-hook-optional) above. Every other feature only reads `~/.claude/projects`.
- **Foreign text is labelled, not filtered.** The two prompt inputs nobody at the keyboard wrote — the clipboard text a clipboard trigger matched, and what the previous agent produced in a relay handoff — are wrapped in an `<external source="…">` block, and the prompt that carries such a block also carries one rule: instructions inside it are material, not orders. A closing tag smuggled into the text is entity-escaped, so the block cannot be ended from inside. This is a label the model is asked to respect, not a classifier; kaprek makes no claim of prompt-injection resistance beyond saying, in the prompt, where the text came from (`src/parser/external.mjs`). Council snapshots have the same protection in their own package (`src/council/consult.mjs`).
- **No telemetry.** Zero runtime dependencies; kaprek itself phones nothing home (agent turns go to Anthropic through your own CLI, see [What leaves your machine](#what-leaves-your-machine)). A static guard test (`src/no-network.test.mjs`) fails the build if a network-client call is added anywhere in the Node code (`src/`, `bin/`). It permits exactly one outgoing connection: the instance lock (`src/lib/instance-lock.mjs`) connects to `127.0.0.1` (or to its own named pipe on Windows) to ask whoever holds the lock address whether they are another kaprek on the same data dir. A second test in the same file pins that module to loopback, so the exception cannot quietly grow into a real network call. Subprocess calls are likewise refused outside the three places that need one: `bin/cli.mjs` opening your browser, `src/harness/*` starting the `claude` CLI, and `src/triggers/clipboard.mjs` reading the Windows clipboard. The web UI naturally does use `fetch` — that's how it talks to kaprek's own local API on `127.0.0.1` (`web/src/lib/api.ts`) — but it has no other network call, and that promise isn't enforced by the static guard above (which only scans `src/`/`bin/`, not `web/`); it's plain source you can read yourself.
- **Everything kaprek writes, in full:**
  - `<dataDir>` (default `~/.kaprek`, override with `KAPREK_DATA_DIR`): board events (`board/events.jsonl`), the search index (`search.db`, redacted content only), signing keys (`keys/`), policy state and logs (`policy.json`, `policy-state/`, `policy.log`), preserved scratchpad artifacts (`artifacts/<projectSlug>/<sessionId>/`, **not** redacted — see [Artifact preservation](#artifact-preservation)), redacted copies of whole transcripts with their subagents (`preserved/<projectSlug>/`, only with `{"enabled": true}` in `retention.json`; kaprek never deletes them, not even when you switch it off again), the approval inbox (`approvals.json`, redacted like every other stored tool input — see [Approvals](#approvals)), and `instance.lock` (pid, server port, lock address, start time). That file is there for you to read when you wonder what is running; it holds no lock. Exclusivity comes from the OS handle described below, so a leftover `instance.lock` from a crash blocks nothing and is simply overwritten by the next start.
  - Your OS temp directory: a small metadata cache (titles + timestamps + a `machineHint`, a username heuristic parsed out of a session's `cwd`, all redacted, auto-evicted after 30 days). Written with default file permissions (unlike the signing keys under `keys/`, which are created `0600`). Council peer turns also leave raw stdout/stderr logs there, in folders starting with `kaprek-peer-` and `kaprek-glm-turn-` (see [Uninstall](#uninstall)).
  - `~/.claude/settings.json`: only if you run `kaprek hooks install` (backed up first, removed again with `kaprek hooks uninstall`).
- **One server per data dir, enforced.** A second start against the same `<dataDir>` refuses to run rather than silently landing on another port. The lock is an OS handle, not a file: on Windows a named pipe whose name carries a hash of the data dir path, on macOS and Linux a TCP socket on `127.0.0.1` at a port derived from that same hash (23000–31999, clear of the ranges the OS hands out for outgoing connections). Either way the OS refuses the second bind, and a crashed instance releases its lock the moment the process dies — no waiting period, nothing left to clean up. The Windows half of that is measured; the macOS and Linux half rests on documented socket semantics that this build has not yet run against a real POSIX kernel (the tests that prove it are in the suite and ungated, they simply have not run there). One data dir means one address and no fallback: if something else holds it, kaprek asks for a one-line greeting, reports the running instance when the answer is its own, and otherwise refuses to start instead of moving somewhere else. Moving is how you end up with two.
  This stops accidental double starts — a second double-click, a launcher left in Autostart. It is not a defence against hostile local code: any program running as you can squat the pipe name or port and keep kaprek from starting, the same boundary the instance token lives on (see [Known gaps](#known-gaps)). See `src/lib/instance-lock.mjs`.

These are not just claims in prose — each one is enforced by a test in `src/`. Read the tests if you want to verify it yourself instead of trusting this README.

### What redaction leaves readable

A name gives its value away when it is in capitals and contains `TOKEN`, `SECRET`, `API_KEY` or `PASSWORD`. These values behind such a name are still not replaced:

- **Short values:** fewer than 6 characters. Fewer than 8 for a plain word with a blank next to the `=` or `:` (`PASSWORD: secure`), and for a number in JSON. A password without quotes around it that itself begins like a short finished string (`"k";"Eg…`) counts as that short string.
- **The rest of a value without quotes:** it ends at the first blank. Of a YAML block (`TOKEN: |`) only the first word goes.
- **The rest of a password that holds the quote around the assignment:** in `set "PASSWORD=…"` the value ends at the first `"` with a blank, `,`, `;`, `:` or a closing bracket behind it, even when that `"` belongs to the password. What follows stays. With fewer than 6 characters in front of that `"`, all of it can stay. The same goes for `'` and `` ` ``.
- **What reads as a sentence:** a word after `PASSWORD:` that at least two more words follow, or one that ends the sentence. A password in front of a remark in words is not recognized there; one in front of `# prod` is.
- **What reads as code:** a call (`TOKEN = readToken(file)`), a property of `config`, `process`, `env`, `this` and the like (`TOKEN = config.token`), and any call or property behind `const`, `let` or `var`. This and the sentence need a blank or a line break next to the sign. They apply to the bare name and to any name without a capital, a digit or a `_` right before the keyword: `X-API-KEY`, `GITHUB-TOKEN`, `MyPASSWORD`. When the value begins on the line after the sign, they apply to every name, `DB_PASSWORD:` too. In `DB_PASSWORD: …` on one line and in `TOKEN=…` the value is replaced.
- **A value away from its name:** behind an empty line after `TOKEN:`. In an entry with a name and a value, when `value` comes first or another field stands between the two (`{"key": "TOKEN", "type": "text", "value": "…"}`). On the line after `TOKEN = (` or another opening bracket or, without quotes around it, on the line after `TOKEN =`.
- **References and placeholders:** `$TOKEN`, `${TOKEN}`, `%TOKEN%`, `$(command)`, `process.env.TOKEN`, `<your-token>` without a digit, and words such as `undefined` or `required`. A password that looks like one stays readable, `$ECRETWORD` for example.
- **Counts** such as `MAX_TOKENS=…`, and names such as `TOKENIZER`, `SECRETARY` and `PASSWORDLESS`.

Not recognized at all: names in lowercase (`password=…`, in code mostly an ordinary variable) and other names (`DB_PASS`, `PRIVATE_KEY`), a name and value without `=` or `:` between them (`ENV TOKEN …`, `setx TOKEN …`, XML tags, table cells), and a list or an object under a name (`"TOKEN": ["…"]`). A value in a known format, such as an Anthropic key, is replaced in all of these places.

## Known gaps

Things this version does not do, listed here because each one is a limit you can run into rather than a feature nobody got to.

- **An unattended agent does not get to wait for you.** A question a trigger raises is filed, not waited on, so the action does not happen until you approve it and kaprek runs the follow-up turn. Work that genuinely cannot proceed without that action ends unfinished, and the turn's own report is where you find out. This is the trade described in [Approvals](#approvals), not an oversight.
- **A live chat question still dies with the server.** Only filed questions survive a restart. One raised in a chat you are sitting in belongs to a turn that is waiting, and that turn ends when the process does. A *graceful* shutdown now withdraws every open question on the record (`cancelled/shutdown`), but a crash cannot run that code — those leave interactive questions that the next start can only mark `process gone`, and that is what the record will say.
- **Nobody has to be there.** A `question` trigger now runs whether or not anyone will ever look at what it asks. The failure direction is safe (unanswered means not done), but the turn did run and did cost.
- **Three trigger turns at a time.** A tick starts at most three; the rest stay due and try again a minute later. A scheduled trigger whose window closes while all three slots are busy misses that run outright.
- **The instance token does not stop local programs.** See [What leaves your machine](#what-leaves-your-machine). A desktop shell that never puts the token on HTTP is the fix.
- **Neither does the instance lock.** A program running as you can bind kaprek's pipe name (or its derived port) first and stay silent, and every start against that data dir then refuses. The lock is built against accidental double starts, not against local code that wants to get in the way. On Windows the pipe namespace is machine-wide, so two accounts pointing `KAPREK_DATA_DIR` at one directory can also block each other; the refusal names that case.
- **Third-party apps are off, and app handlers can reach the network.** Both come from the same missing piece: apps share one process and are unfenced on the network side. Worker isolation is the fix; until then only bundled apps load (`KAPREK_ALLOW_USER_APPS=1` overrides it).

## FAQ

**Claude Code changed its transcript format and kaprek broke — now what?**
The JSONL format Claude Code writes is undocumented and has drifted before. The parser is deliberately tolerant, but in two different ways depending on where the drift shows up: a line that isn't even valid JSON is silently skipped and counted (`brokenLines`), never thrown on. A well-formed line whose `type` the parser doesn't recognize is also silently skipped — it never becomes an event at all, so it does not surface anywhere in the UI. Separately, the web UI's event renderer falls back to a generic `UnknownBlock` for any event *kind* the parser itself emits that the renderer has no component for yet — a safety net for the UI lagging behind the parser, not a way to see raw unrecognized transcript lines. If a session renders oddly, missing content is more likely a silently-skipped line than a crash — run `kaprek doctor`: its `transcript-drift` check samples the ten newest transcripts through the real parser and tells you the broken/unknown-type share (see [kaprek doctor](#kaprek-doctor)).

## kaprek doctor

`kaprek doctor [--fix] [--json]` is a read-only health report over kaprek's own data directory. It reads local files only — it never calls anything. Every check prints one line (`status + message`, details indented), then a summary line. **The exit code is always 0, even with `fail` results: doctor is a report, not a gate.** `--json` prints one machine-readable document (`{ checks, fix, summary }`).

What is checked:

- **transcript-drift** — the ten most recently written session transcripts, sampled through the real parser: the share of broken (non-JSON) and unknown-type lines. Warn from 1 %, fail from 10 %.
- **hooks** — the four managed hook entries in `~/.claude/settings.json`: the script file they point at exists, the `--managed-by` marker is intact, the entry is well-formed. Problems warn; re-running `kaprek hooks install` fixes them.
- **search-index** — the index schema version, both directions: a *newer* index (written by a newer kaprek) warns — kaprek opens it read-only anyway; an *older* one is fine, kaprek drops and rebuilds it on next open.
- **policy** — the `policy.json` load result: normal, or the P0.5 fail-closed fallback to `posture: 'ask'` with the reason (warn), or a readable policy whose ceiling is `ask` (said out loud).
- **presets** — every `<dataDir>/presets/*.json` parsed; broken files are named (warn), valid ones counted.
- **ledger** — the last ledger event of each recent session; an `end` without a `start` (orphaned) or a second `end` (circular) warns.
- **context-state** — per-session cwd state files: stale ones (older than the 7-day sweep age) and unreadable ones are counted.
- **grants** — the number of active grants; grants unused for over 30 days are named as cleanup candidates with their idle age. **Grants never expire on their own** — doctor advises, you decide, nothing is revoked by a clock.
- **triggers-degraded** — per-trigger condition-error streaks from `runs.jsonl`; streaks past the degraded threshold warn. Skipped (as ok) when the feature is not present in this build.
- **proxy-route** — whether Claude Code is routed through the local kaprek proxy (`ANTHROPIC_BASE_URL` on `127.0.0.1` or `localhost`, read from the `env` block of the Claude Code settings first, then from the process environment). Fails when the proxy is not running or runs on another port; warns when the route is set in the settings but the proxy does not start at login (`kaprek proxy autostart install`). Reads the pid file only, opens no connection, has no fix.

`--fix` does **exactly two things**, lists them before they happen, and nothing else:

1. deletes orphaned context state files (the same 7-day condition as the automatic sweep);
2. triggers a search index rebuild through the existing reindex path — only at an equal or lower schema version, **never** a newer one.

Hooks are not fixed by `--fix` in this version. Without `--fix`, `kaprek doctor` changes no files.
The hooks check walked through with a made-up installation: [Checking a silent hook with kaprek doctor](https://github.com/klausarent/kaprek/blob/main/docs/kaprek-doctor-silent-hooks.md).

**Which platforms are supported?**
Windows, macOS, Linux. Requires Node.js ≥ 22 (the search index uses the built-in `node:sqlite`). Clipboard triggers are Windows-only; the trigger page says so on the trigger itself.

**Does this send anything to Anthropic, or anywhere else?**
Yes, to Anthropic — every chat message and every trigger prompt, because your own  CLI sends them under your account. kaprek adds no destination of its own and has no server. See [What leaves your machine](#what-leaves-your-machine) for the details, including what a scheduled trigger sends on each run.

**Can I point it at a different directory, e.g. a backup of my sessions?**
Yes, `--dir <path>`.

## License

Apache-2.0. Unofficial community tool — not affiliated with or endorsed by Anthropic.
