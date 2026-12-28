<!--
slug: standing-grants-and-phone-answers
meta-description: kaprek can keep your yes for one exact call within one mission, for questions kaprek itself raises. kaprek --lan lets a phone answer the inbox. Unofficial tool.
-->

# A yes that stays inside one mission

![Cover reading "A standing yes. One mission." A green check connects to two matching call cards inside a closed mission outline. An identical card outside the outline remains grey and unconnected.](standing-grants-and-phone-answers-cover.jpg)

An unattended run reaches a call that needs your answer. kaprek files the question in its approval inbox. The action stays parked. When you approve it later, kaprek runs a follow-up turn for that approved call.

Standing grants apply only to questions kaprek itself raises, and only in the mission where you gave them. They do not change Claude Code's own permission dialog in terminal sessions. kaprek is an unofficial tool with no affiliation to Anthropic.

## Why the same question comes back

### A filed question and a standing answer

[The question at 03:00](https://github.com/klausarent/kaprek/blob/main/docs/the-question-at-0300.md) explains how a filed question survives its turn and a kaprek restart; this article covers the next decision, a grant for a matching future call in its mission.

Repeated approvals appear in public user reports too. In [issue #108507](https://github.com/anthropics/claude-code/issues/108507), opened on 9 November 2026, a user reported inconsistent handling of approvals during a long Remote Control session. That report describes their experience with Claude Code. kaprek's grants govern its own questions.

### "Always for this form" identifies the call

An exact grant matches the tool and a salted hash of the raw input, before redaction. The salt is specific to the installation. Two inputs that differ only in a secret value produce different forms. Seeing the same redacted preview does not make them the same call.

## Standing grants in kaprek

### One exact call in one mission

Start at the terminal. Type `kaprek` to open the running instance in your browser. For a live question in a kaprek chat, its approval dialog shows the proposed tool input. Beside **Allow** is **Always for this form**. Pressing that button allows the current call and requests an exact standing grant from that answer.

The answer and grant creation are separate server steps. A one-use nonce ties the grant to the question you just allowed. If grant creation fails, the current allow still went through. The dialog closes with the question, so check **Standing grants** in `#/approvals` when it matters: a grant that is not listed there was not created. A chat outside a mission cannot create one.

**Synthetic example:** in the invented `shop-api` mission, a Bash call has the input `{"command":"npm test"}`. You choose **Always for this form** in the kaprek chat dialog. A later call with that same tool and input can use the exact grant. `{"command":"npm test -- --watch"}` differs and cannot use that grant. This example contains no real session or project data.

### Shape grants show their reach before saving

A separate button, **Always for this form of call**, requests a shape grant. The server derives a pattern under a versioned rule. For a single `command` argument, it can use the command head. For a single file-path argument inside the mission's working directory, it can use the containing directory. Inputs outside those rules are refused.

Before saving a shape grant, the dialog shows a sentence describing the pattern and concrete examples of covered and uncovered inputs. You must confirm that you saw them. The server refuses to save without that confirmation. Allowing the current call does not skip this preview.

For the synthetic `shop-api` call, a command-head shape for `npm` would cover both `npm test` and `npm publish`. It does not understand the consequences of either command. Use the exact choice when the arguments matter to your decision.

### Hard denials come first

In a mission chat turn, a grant is considered where kaprek would otherwise raise a question. Hard denials are checked first. A grant never raises the posture ceiling, the limit on how permissive a turn may be. Exact grants are checked before shape grants. Under posture `auto`, grants sleep because there is no question for them to replace. Trigger runs and relay steps never redeem a grant; their questions still go to the inbox.

## Answering from your phone (`kaprek --lan`)

### The QR token reaches the inbox

From the terminal, start kaprek with:

```sh
kaprek --lan
```

The terminal prints a QR code for the machine's network address. Scan it with a phone on the same network. The browser opens the approvals inbox, with full-width allow and deny buttons. After a restart of kaprek, open the new code in a new tab: a tab that is still open keeps the old token. This answers kaprek's questions; it does not move Claude Code's terminal prompts onto the phone.

In [issue #116743](https://github.com/anthropics/claude-code/issues/116743), opened on 13 December 2026, a report asked for permission prompts to be answerable away from the host terminal. That is a user report about another interface, not evidence that kaprek can answer those prompts.

### A flag for this start

Without `--lan`, kaprek listens on loopback. The flag adds the machine's network address for that start. It is not a saved setting. If no network address is available, kaprek stays on loopback and says so.

### Inbox access has two allowed routes

The QR code carries a separate phone token. Its API allowlist contains `GET /api/approvals` and `POST /api/approvals/<id>`. It can read the inbox and submit an answer to a question. Other routes are refused, including `PUT /api/notify`, which can run a command.

The token cannot start a chat, read a transcript, change a setting, or create, list or revoke standing grants. One answer does reach a grant: when a question asks whether a grant should act again (see [below](#changed-authority-brings-the-question-back)), allow on the phone confirms that grant and deny ends it. The phone does not mark such a question. The token is generated per start, never written to disk, and stops working when kaprek stops. Anyone on that network who has it can answer your questions.

## When a grant stops

### Revoke it in Standing grants

Open `#/approvals` in the full interface and find **Standing grants**. Revocation ends the permission through an event on its record. The entry remains readable and marked as revoked. The phone token cannot perform this operation.

### Changed authority brings the question back

A changed hard-denials list or a tightened posture ceiling makes the grant stale. It grants nothing, and kaprek asks again. If the ceiling loosens, the first matching call asks once for reactivation. Allow reconfirms the grant; deny discards it. That holds for an answer from the phone too. A changed derivation-rule version also makes a shape grant stale.

### No expiry date

Standing grants have no expiry date. Each use records an event, a hit counter and `lastUsedAt`. Those fields show whether a grant is still being used. Revocation or a replacement can end it; a timer does not silently withdraw it.

## Limits

Grants act only in chat turns you start inside a mission. Trigger runs and relay steps never redeem a grant.

A shape grant matches syntax. File containment is checked lexically, without resolving symlinks, so a matching path can point elsewhere through a symlink. A command-head pattern ignores later arguments. Read the preview before saving that broader permission.

kaprek runs the CLI with your rights. Another local process with those rights can call tools directly. The grant governs kaprek's own question path. It provides no machine-wide sandbox or permission across missions. The [README's Standing grants section](https://github.com/klausarent/kaprek/blob/main/README.md#standing-grants) documents these boundaries. kaprek is free and open source.

## FAQ

### Does a standing grant cover every similar call?

An exact grant covers the same tool and hashed raw input. A shape grant covers its derived pattern, shown with examples before saving. Both stay inside the mission where they were given.

### Can the phone token do anything besides answering?

It can read the approval inbox and answer a question. It cannot create a chat, read a transcript, change settings, run a command through the notify route, or create, list or revoke grants. If the question is the one that asks whether a grant should act again, the answer settles that too.
