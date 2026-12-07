# Synthetic workspaces

The prototype is tested only on a made-up engagement ("Kestrel Lend v2 review") in **throwaway** Slack,
Linear and Notion workspaces. Do not use a workspace that holds real client or company data: `reset-demo`
archives Linear issues and rewrites Notion pages. It refuses to run unless the Notion root page title
contains the word "synthetic", but the real protection is using workspaces you can afford to lose.

## What you create by hand (about 20 minutes)

### 1. Slack

1. Create a free workspace for testing.
2. Create the app: https://api.slack.com/apps > Create New App > From a manifest > paste `slack-manifest.yaml`.
3. Install it to the workspace. Copy the **Bot User OAuth Token** (`xoxb-`) into `.env` as `SLACK_BOT_TOKEN`.
4. Basic Information > App-Level Tokens > Generate, scope `connections:write`. Copy it (`xapp-`) into `.env` as `SLACK_APP_TOKEN`.
5. Your own member ID (profile > ... > Copy member ID) goes in `.env` as `SEED_SLACK_PM_USER_ID`. You are the PM.
6. Optional but recommended: invite up to four more members and set their **display names** to
   `Dana` (client), `Tomas` (engineer), `Ruth` (lead) and `Sam` (incident responder). Gmail "plus"
   addresses work (`you+dana@gmail.com`). The seed finds them by name, adds them to the channel and
   fills in their IDs in the generated config. The config check requires a Slack ID for the
   engineer, lead and incident responder, so without these accounts you must edit the config by hand.

The backlog messages in the channel are posted by the app under names such as "Dana (client, synthetic)".
Slack cannot post as another member, so these are labelled bot messages. To post scenario messages from the
real Dana, Tomas, Ruth and Sam accounts, add their user tokens to `.env` (see `.env.example`); revoke them
when the demo is over.

### 2. Linear

1. Create a free workspace.
2. Settings > Account > Security & access > Personal API keys: create one, put it in `.env` as `LINEAR_API_KEY`.
3. Nothing else. The seed creates the team (key `KES`, or set `SEED_LINEAR_TEAM_KEY` in `.env` to use a team you already have, for example `TIC`), the two workflow states ("Pending verification",
   "Needs lead decision"), the labels, the project and seven issues. If your workspace plan cannot create
   a team through the API, create a team named "Kestrel Lend" with key `KES` yourself and run again.
4. Optional: invite and accept members named `Tomas` and `Ruth`. Issues owned by them are then assigned to
   them. Without them the owner is still written on the first line of every issue description.

### 3. Notion

1. Create an empty page in a test workspace with **"synthetic"** in its title, for example "Kestrel Lend (synthetic)".
2. https://www.notion.so/profile/integrations > New integration (internal). Copy the secret into `.env` as `NOTION_TOKEN`.
3. On the empty page: ... > Connections > add your integration.
4. Copy the 32-character ID at the end of the page URL into `.env` as `SEED_NOTION_ROOT_PAGE_ID`.

## Commands

```bash
npm run seed-demo     # create what is missing; never overwrites; safe to run twice
npm run verify-demo   # compare the workspaces with the fixture; exit 1 if they differ
npm run reset-demo    # restore the start state; removes what test runs added
npm run check-setup   # after copying data/demo-config.yaml to config.yaml
```

`seed-demo` and `reset-demo` write `data/demo-config.yaml`: a config for this engagement with the channel,
project and page IDs filled in. Copy it to `config.yaml`.

## What reset can and cannot do

| Workspace | Restored | Cannot be undone by the script |
| --- | --- | --- |
| Slack | Every message the app posted is deleted and the fixture messages are posted again | Messages typed by people (the bot cannot delete them); `verify-demo` lists them |
| Linear | Fixture issues are edited back, their comments deleted, extra issues archived | An issue whose last-line `seed:` key was deleted is archived and recreated, so its number changes |
| Notion | Fixture pages are rewritten to the fixture; other pages under the root are left alone | Page history |

Slack message timestamps are the time of seeding. The dates inside the fixture (January 2027) are fixed
and fictional.

## How the channel is made to feel real

The Slack backlog is a synthetic week (Monday 4 to Friday 8 January 2027): 32 messages, 8 threads, a code
block, reactions, one message edited after posting, and plenty of small talk the agent should ignore.
Each persona has its own avatar. Messages are posted with short human-length gaps, so seeding takes about
two minutes; set `SEED_PACE=fast` in `.env` to skip the extra gaps. Slack stamps every message with the
seeding time, because messages cannot be backdated.

When you edit `fixtures/kestrel-lend.ts`, keep message text free of links, angle brackets, ampersands and
Unicode emoji (use `:shortcodes:`): Slack rewrites those, and `verify-demo` would then report differences.
A test enforces this.

## The synthetic engagement

Kestrel Lend is a made-up lending protocol. The review covers version A (tag `v2.0-rc1`), with a findings
walkthrough on Friday 2027-01-15. The start state is built so each of the seven scenario tests has the
context it needs; `fixtures/kestrel-lend.ts` lists which fixture serves which scenario.

## Tested on live workspaces

The seed scripts are unit-tested against in-memory fakes and stubbed HTTP, and have been run on live Slack,
Linear and Notion workspaces: a fresh seed verified clean, and after changes to Linear and Slack,
`verify-demo` listed them, `reset-demo` restored them and `verify-demo` matched the fixture again.
