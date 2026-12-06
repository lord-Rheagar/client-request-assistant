# Client Request Assistant

> **Prototype. Tested only on synthetic data.** This agent has not been used on a real engagement or a
> real client channel. Every example, person and message in this repository is fictional (a made-up client,
> "Kestrel Lend"). Do not point it at a real client channel.

An AI agent that watches an approved client Slack channel, gathers context from Linear and Notion, and
sends the project manager a private Slack message with a proposed next action. The model can only read
and propose. Every write to Linear or Slack passes rules in code and, unless explicitly automated, the
project manager's approval.

## Status

Built in phases. Phases 0 to 2 exist so far.

| Phase | Work | State |
| --- | --- | --- |
| 0 | Repository, config loader, `check-setup` | Done |
| 1 | Synthetic workspaces, seed and reset scripts | Done; run on live workspaces |
| 2 | Slack skeleton: events, dedupe, test card | Built; tested offline only, not yet run against live Slack |
| 3 | Read tools, `propose_actions`, policy rules | Not started |
| 4 | Agent loop on OpenRouter | Not started |
| 5 | Approval card and executor | Not started |
| 6 | Reminders, App Home, heartbeat | Not started |
| 7 | Scenario tests | Not started |
| 8 | Publish | Not started |

No default model has been tested yet. When one passes the scenario tests, this README will name it and the date.

## Data handling

Message text and retrieved context are sent to OpenRouter and then to the model provider it routes to.
Use only models your organisation permits, and review OpenRouter's privacy and provider-routing settings
(for example, excluding providers that retain or train on prompts). Nothing from Linear or Notion is sent
unless a tool returned it for the current message.

## Setup so far

You need Node 20.12 or later, and your own throwaway Slack, Linear and Notion workspaces plus an
OpenRouter key. Each person creates their own Slack app: two processes on one app in Socket Mode would
each receive only part of the events. `slack-manifest.yaml` is the app definition (phase 2 added the message shortcut and the `commands` scope: update and reinstall your app if you made it earlier).

```bash
npm install
cp .env.example .env              # fill in your keys
cp config.example.yaml config.yaml   # replace every placeholder
npm run check-setup
```

`npm run check-setup` lists every missing or invalid item with a fix, then tests each connection
(OpenRouter key and tool-calling support for your model, Slack tokens, channel and people, Linear team and
workflow states, Notion page access). It exits 1 if anything needs fixing. `npm run check-setup:offline`
checks the files only.

Synthetic workspaces: `npm run seed-demo`, `npm run verify-demo`, `npm run reset-demo`. Setup is in
[docs/synthetic-workspaces.md](docs/synthetic-workspaces.md).

### Run the Slack skeleton (phase 2)

```bash
npm start
```

`npm start` connects to Slack over Socket Mode. Each message a person posts in a configured channel
becomes a card in the PM's DMs with the app (message, link, a placeholder draft, and Approve, Edit and
Reject buttons). Phase 2 only proves the plumbing: the buttons are logged and update the card, and
nothing is sent to the client or written to Linear or Notion. You can also right-click a message and
choose "Send to assistant" (PM only). `npm run show-log` prints every logged click. Events are stored in
SQLite (`data/assistant.db`) so Slack retries do not make a second card, and an event that was accepted
but not finished is picked up again after a restart. The OpenRouter settings are not needed yet.

Other commands: `npm test` (no network, no keys needed) and `npm run typecheck`.

## Rules the code enforces

Phase 0 enforces one: messages to the client can never be listed under `automation` in the config.
The full set (read-only model, cited sources, no guessed owners, incident bypass, and others) arrives in
phase 3 with unit tests.

## Licence

MIT. See [LICENSE](LICENSE).
