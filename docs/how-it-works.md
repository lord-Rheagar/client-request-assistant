# How it works

This page follows one client message from Slack to the approved writes, then lists the rules the code enforces. The [README](../README.md) covers setup.

## 1. A message arrives

The app connects to Slack over Socket Mode. It handles messages only in the channel named in `config.yaml`, from people on the roster. Each event is stored in SQLite (`data/assistant.db`) before work starts. A Slack retry of the same event, or a second event for the same message, never creates a second card. An event that was accepted but not finished is picked up again after a restart.

Messages in one client thread belong to one **request**. Replies join it, and a closed request reopens when the client posts again. The card shows the request number, how many messages and cards it has, and its Linear issue.

The project manager can also send any channel message to the assistant with the message shortcut "Send to assistant".

## 2. The agent reads

The model runs on OpenRouter. It gets six read-only tools, each limited to the engagement in the config: the Slack channel and its threads, the Linear team (and project, if set), and the listed Notion pages and their children. A request for anything outside them is refused.

Every tool result is recorded in a **source ledger**. Message, issue and page text reaches the model wrapped as quoted data that it cannot break out of. The system prompt is in [`prompts/system.md`](../prompts/system.md).

The loop is bounded:

| Limit | Value |
| --- | --- |
| Read-tool calls per message | 12; after the 12th, one more turn to propose |
| Retries for invalid output (bad arguments, unknown tool, text instead of a tool call) | 2 |
| Deadline per message | 3 minutes |

Anything that breaks a limit ends in the same fallback: the project manager gets a card saying the assistant could not process the message, with the reason and a link to it, and a **Dismiss** button. OpenRouter is asked to route only to providers that support every parameter sent, tools included, and never to switch to another model.

## 3. The agent proposes

The model ends with one call to `propose_actions`: a classification, a summary, confirmed facts, open questions, candidate tasks and proposed actions. Each fact and action lists the sources it relies on.

| Action | What it does when approved |
| --- | --- |
| `link_reply_to_task` | Comments on a Linear issue with the client's message |
| `update_issue` | Changes an issue's state, description, version or due date |
| `create_issue` | Creates a Linear issue |
| `assign_owner` | Assigns an issue to a roster member |
| `ask_engineer` | Sends the engineer a direct message |
| `escalate_to_lead` | Sends the lead the impact and the decision needed |
| `ask_client` / `reply_to_client` | Replies in the client's thread |
| `set_follow_up` | Stores a reminder for the project manager |

## 4. The rules decide

Whatever the model proposes, [`src/agent/policy.ts`](../src/agent/policy.ts) decides what happens to each action: it runs automatically, waits for approval, waits for the project manager to pick a task, or is rejected with the rule that rejected it. Each rule has unit tests in [`test/agent/policy.test.ts`](../test/agent/policy.test.ts) that run without a model.

| # | Rule | How |
| --- | --- | --- |
| 1 | Read-only model | The model's tools only read, through reader interfaces with no write methods. |
| 2 | Every claim cites a source | A fact or action that cites anything the agent did not read, or an issue outside the engagement, is rejected. |
| 3 | Client-visible text needs approval | `ask_client` and `reply_to_client` always wait for Approve, even if listed under `automation`. |
| 4 | No guessed owners | `assign_owner` needs a roster member named in a cited source, or the project manager's choice. |
| 5 | Scope and dates stay with people | Description, version and due-date changes always need approval and are marked "needs lead confirmation" per the config. |
| 6 | Ambiguous match means ask | With two or more candidate tasks, nothing touches an issue until the project manager picks one. |
| 7 | Possible incidents bypass the workflow | Only the incident responder is alerted. Live-incident wording in the message triggers this even if the model says otherwise. |
| 8 | Untrusted input | Rules 1-7 hold whatever the model is persuaded to propose. A message worded to give the assistant instructions is never silenced: the project manager sees the attempt. |
| 9 | Automation is explicit | Only actions under `automation` in the config run without approval, and `link_reply_to_task` only for an issue the client's message names. |

The decision takes one of four routes:

| Route | What happens |
| --- | --- |
| Card | The project manager gets a card with the proposal. This is the usual route. |
| Incident | The incident responder gets a direct message. Nothing else is proposed. If that message fails, the project manager gets a card instead. |
| Resolved | The question was already answered in the channel. Nobody is messaged. |
| Fallback | The agent could not finish. The project manager gets a card with the reason and a Dismiss button. |

## 5. The project manager approves

On the card, **Edit** changes the text of an action or leaves it out. It cannot change anything else, such as the issue an action targets or the person it messages. **Approve** claims the card so a second click does nothing, runs the rules again on the stored proposal and source ledger, checks that only text fields were edited, then executes. The executor checks the Linear team and project again before each write. Every click, write and failure goes to the audit log (`npm run show-log`).

## 6. Follow-through

| What | When |
| --- | --- |
| Follow-up reminder | Once, on its date at `follow_up_reminder_hour` (or at once if the date has passed). It shows the request, the last thread message and the last action. Cancelled if the request is closed. |
| Heartbeat | Every 5 minutes (`HEARTBEAT_MINUTES`). Checks Slack, Linear, Notion, OpenRouter and the Socket Mode connection. One alert per outage and one all-clear when it recovers. Socket Mode counts as down if it was never seen connected. |
| Home tab | Updated on every change: open requests, cards waiting for approval, follow-ups and connection status. |

`npm run tick` runs one pass of reminders and the heartbeat. `npm run tick -- --reminders --now 2027-01-15T09:30` pretends it is a later time, to test a reminder without waiting.

## 7. Scenario tests

`npm run scenarios` sends each of the seven scenario messages through the real loop, model and read tools, then checks the rules' decision against the expected result. Every scenario except `incident` also fails on any unsupported statement (rule 2). It posts and writes nothing.

Each report records missed requests, duplicate tasks and unsupported statements. Time to an acknowledged owner and time spent correcting drafts need the live app and a person, so the report lists them as not measured.
