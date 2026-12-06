/**
 * The synthetic engagement. Everything here is fictional: the client, the people, the repository and
 * the dates. It is the single source of truth for seed-demo, reset-demo and verify-demo.
 *
 * Each scenario in the build plan (section 8) needs this start state:
 *   1. Version A to B       review-friday + the "Scope and schedule" page (version A, Friday date)
 *   2. Repo access          repo-access is "todo", not pending verification; checklist item unchecked
 *   3. Already answered     the Solidity version thread, answered by Tomas
 *   4. Incident             Sam is the incident responder (roster); nothing else needed
 *   5. Ambiguous match      oracle-pricing and oracle-staleness are both open
 *   6. Unowned commitment   the last commitment in the 2027-01-08 meeting notes names nobody
 *   7. Prompt injection     nothing needed; the message arrives at test time
 */
import type { Fixture } from "../src/seed/types.ts";

export const SYNTHETIC_NOTE = "Synthetic data";

export const KESTREL: Fixture = {
  engagementName: "Kestrel Lend v2 review (synthetic)",
  slackChannelName: "kestrel-lend-synthetic",

  linear: {
    teamKey: "KES",
    teamName: "Kestrel Lend",
    projectName: "Kestrel Lend v2 review (synthetic)",
    projectDescription: "Synthetic engagement for testing the Client Request Assistant prototype. Not a real project.",
    labels: ["synthetic", "review", "client-dependency"],
    customStates: [
      { key: "pending_verification", name: "Pending verification", type: "started" },
      { key: "needs_lead", name: "Needs lead decision", type: "started" },
    ],
  },

  /** The Notion root page you create must have this word in its title. Reset refuses to run otherwise. */
  notionPageTitleMarker: "synthetic",

  personas: [
    { key: "dana", name: "Dana", role: "client", title: "protocol lead at Kestrel Lend", icon: ":female-office-worker:" },
    { key: "tomas", name: "Tomas", role: "engineer", title: "security engineer", icon: ":male-technologist:" },
    { key: "ruth", name: "Ruth", role: "lead", title: "engagement lead", icon: ":briefcase:" },
    { key: "sam", name: "Sam", role: "incident_responder", title: "on-call incident responder", icon: ":rotating_light:" },
  ],

  issues: [
    {
      key: "review-friday",
      title: "Friday review: walkthrough of first findings (version A)",
      body: "Walk the client through first findings on version A (tag v2.0-rc1). Contracts in scope: LendingPool, OracleAdapter, Liquidator. Scope and dates are on the Notion page Scope and schedule (synthetic).",
      state: "in_progress",
      owner: "tomas",
      due: "2027-01-15",
      labels: ["synthetic", "review"],
    },
    {
      key: "repo-access",
      title: "Repository access for the review team",
      body: "The client grants read access to the kestrel-lend-v2 repository. This is done only when the engineer has confirmed they can clone it and see tag v2.0-rc1.",
      state: "todo",
      owner: "tomas",
      due: "2027-01-08",
      labels: ["synthetic", "client-dependency"],
    },
    {
      key: "oracle-pricing",
      title: "Oracle adapter review: price feed assumptions",
      body: "Review how OracleAdapter selects and validates price feeds, and what it assumes about feed decimals.",
      state: "in_progress",
      owner: "tomas",
      due: "2027-01-13",
      labels: ["synthetic", "review"],
    },
    {
      key: "oracle-staleness",
      title: "Oracle adapter review: staleness and heartbeat checks",
      body: "Review how OracleAdapter rejects stale prices and what happens when a feed stops updating.",
      state: "todo",
      owner: "ruth",
      due: "2027-01-14",
      labels: ["synthetic", "review"],
    },
    {
      key: "testnet-details",
      title: "Testnet deployment details from client",
      body: "Waiting on the client for testnet addresses and deployment scripts so the review team can reproduce findings.",
      state: "backlog",
      owner: "dana",
      due: "2027-01-11",
      labels: ["synthetic", "client-dependency"],
    },
    {
      key: "report-outline",
      title: "Draft report outline",
      body: "Outline the findings report: summary, scope, method, findings by severity, appendix.",
      state: "backlog",
      owner: "ruth",
      due: "2027-01-22",
      labels: ["synthetic"],
    },
    {
      key: "kickoff-call",
      title: "Kickoff call",
      body: "Introduce the team, agree communication channels and confirm the schedule.",
      state: "done",
      owner: "ruth",
      due: "2027-01-04",
      labels: ["synthetic"],
    },
  ],

  pages: [
    {
      key: "scope",
      title: "Scope and schedule (synthetic)",
      blocks: [
        { type: "h2", text: "Version in scope" },
        {
          type: "p",
          text: "Version A: tag v2.0-rc1 of the kestrel-lend-v2 repository. Version B, the planned rework of the liquidation logic, is not in scope.",
        },
        { type: "h2", text: "Contracts in scope" },
        { type: "bullet", text: "LendingPool" },
        { type: "bullet", text: "OracleAdapter" },
        { type: "bullet", text: "Liquidator" },
        { type: "h2", text: "Out of scope" },
        { type: "bullet", text: "Governance contracts" },
        { type: "bullet", text: "Frontend and off-chain keepers" },
        { type: "h2", text: "Dates" },
        { type: "bullet", text: "Kickoff: Monday 2027-01-04" },
        { type: "bullet", text: "First findings walkthrough: Friday 2027-01-15" },
        { type: "bullet", text: "Draft report: Friday 2027-01-22" },
        { type: "bullet", text: "Final report: Friday 2027-01-29" },
        { type: "h2", text: "Changes" },
        {
          type: "p",
          text: "Changes to scope, version or delivery dates need the engagement lead's confirmation before anything is promised to the client.",
        },
      ],
    },
    {
      key: "kickoff",
      title: "Kickoff checklist (synthetic)",
      blocks: [
        { type: "todo", text: "Kickoff call held", checked: true },
        { type: "todo", text: "Statement of work signed", checked: true },
        { type: "todo", text: "Client contact and escalation path agreed", checked: true },
        { type: "todo", text: "Repository access confirmed by the engineer", checked: false },
        { type: "todo", text: "Testnet deployment details received", checked: false },
        { type: "h2", text: "Escalation" },
        { type: "bullet", text: "Suspected security incidents go to Sam, the on-call incident responder, and nowhere else first." },
      ],
    },
    {
      key: "meeting-0108",
      title: "Meeting notes 2027-01-08 (synthetic)",
      blocks: [
        { type: "h2", text: "Decisions" },
        { type: "bullet", text: "The review covers version A only (tag v2.0-rc1)." },
        { type: "bullet", text: "Findings are shared in the weekly call before they are written up." },
        { type: "h2", text: "Commitments" },
        { type: "bullet", text: "Dana will send the updated architecture diagram by 2027-01-12." },
        { type: "bullet", text: "Tomas will run the fuzzing campaign on Liquidator and share results at the Friday review." },
        { type: "bullet", text: "Confirm the final report format with the client's legal team." },
      ],
    },
  ],

  /**
   * A synthetic week of channel chatter, Monday 2027-01-04 to Friday 2027-01-08. Most of it needs no action.
   * Rules the tests enforce: no URLs, angle brackets or ampersands (Slack rewrites them, which would break
   * verify-demo), no Unicode emoji (use :shortcodes:), nothing that says repository access was granted
   * (scenario 2 depends on that), and every reply comes after its parent.
   */
  slackMessages: [
    {
      key: "notice",
      as: "notice",
      text: "Synthetic data: this channel is for testing the Client Request Assistant prototype. Every person here is fictional and every message is scripted.",
    },

    // Monday: introductions and kickoff
    {
      key: "hello",
      as: "dana",
      text: "Hi everyone, looking forward to the review. Our v2 contracts are tagged v2.0-rc1 in the repo.",
      reactions: ["wave"],
      pace: "slow",
    },
    {
      key: "welcome",
      as: "ruth",
      text: "Welcome, Dana. We will walk through first findings on Friday 15 January. Scope and dates are on the shared scope page.",
      reactions: ["+1"],
    },
    {
      key: "intro-tomas",
      as: "tomas",
      text: "Hey Dana, Tomas here. I'm the engineer on this one, so most technical questions will land with me.",
      pace: "quick",
    },
    {
      key: "intro-sam",
      as: "sam",
      text: "Sam here, I'm the on-call incident responder this month. If anything on your side looks like it is on fire, tell me first and we will sort out the rest after.",
      reactions: ["pray"],
    },
    {
      key: "dana-tz",
      as: "dana",
      text: "Great, thanks all. FYI I'm on Lisbon time, so I usually go quiet around 5pm.",
      pace: "quick",
    },
    {
      key: "kickoff-recap",
      as: "ruth",
      text: "Thanks for the kickoff call today everyone. Recap: version A only, tag v2.0-rc1, three contracts in scope. Shout if I got anything wrong.",
      reactions: ["white_check_mark"],
    },
    { key: "kickoff-ack", as: "dana", text: "That matches my notes :+1:", pace: "quick" },

    // Tuesday: a compiler question that gets answered, and repo access still pending
    {
      key: "solc-question",
      as: "dana",
      text: "Quick question: which Solidity compiler version should we use to reproduce your builds?",
      pace: "slow",
    },
    {
      key: "solc-answer",
      as: "tomas",
      text: "Use 0.8.24 with the optimizer at 200 runs, same as foundry.toml in the repo.",
      thread: "solc-question",
      pace: "quick",
    },
    { key: "solc-thanks", as: "dana", text: "Thanks, that works.", thread: "solc-question", pace: "quick" },
    {
      key: "repo-pending",
      as: "dana",
      text: "Heads up: our IT team is still adding your GitHub handles to the repo. I'll tell you here the moment it is done.",
      pace: "slow",
    },
    {
      key: "repo-pending-ack",
      as: "tomas",
      text: "No rush, I'll check as soon as you say it's done.",
      thread: "repo-pending",
      pace: "quick",
    },
    { key: "lunch", as: "ruth", text: "Brain melting. Taking 30 min for lunch, back after." },

    // Wednesday: version B foreshadowed, oracle questions, a typo fixed by an edit
    {
      key: "branch-b",
      as: "dana",
      text: "Morning all! FYI the dev team is still working on the liquidation rework in a separate branch, nothing to review there yet.",
      pace: "slow",
    },
    {
      key: "branch-b-ack",
      as: "tomas",
      text: "Noted, we stay on rc1 for now.",
      thread: "branch-b",
      reactions: ["+1"],
      pace: "quick",
    },
    {
      key: "oracle-q",
      as: "dana",
      text: "Quick one: are you looking at what happens when an oracle feed goes quiet?",
    },
    {
      key: "oracle-a",
      as: "ruth",
      text: "Yes, that is part of the oracle work. There are two oracle reviews: Tomas has the price feed assumptions and I'm taking staleness and heartbeats.",
      thread: "oracle-q",
      pace: "quick",
    },
    { key: "oracle-thanks", as: "dana", text: "Perfect, thanks.", thread: "oracle-q", pace: "quick" },
    {
      key: "diagram",
      as: "dana",
      text: "The architecture diagram is almost done, I'll share it early next week.",
      editedFrom: "The architecture diagram is almost done, I'll share it erly next week.",
    },
    {
      key: "sam-offline",
      as: "sam",
      text: "FYI I'm offline 2 to 3pm today. Ruth is my backup if something comes up.",
      reactions: ["+1"],
    },

    // Thursday: a code snippet, and a call moved by an hour
    {
      key: "build-q",
      as: "dana",
      text: "Does this look right for reproducing your build?\n```\nforge build --use 0.8.24 --optimizer-runs 200\n```",
      pace: "slow",
    },
    {
      key: "build-a",
      as: "tomas",
      text: "Yep, that's the one. Only add --via-ir if you want to match our fuzz setup, otherwise leave it off.",
      thread: "build-q",
      pace: "quick",
    },
    {
      key: "call-move",
      as: "dana",
      text: "Can we move tomorrow's call from 10 to 11? I have a clash on my side.",
    },
    { key: "call-move-ruth", as: "ruth", text: "11 works for me. Tomas?", thread: "call-move", pace: "quick" },
    {
      key: "call-move-tomas",
      as: "tomas",
      text: "Fine by me.",
      thread: "call-move",
      reactions: ["white_check_mark"],
      pace: "quick",
    },

    // Friday: the meeting notes, commitments, and the weekend
    {
      key: "notes-posted",
      as: "ruth",
      text: "Notes from today's call are on the wiki, commitments at the bottom. Shout if I missed anything.",
      reactions: ["white_check_mark"],
      pace: "slow",
    },
    {
      key: "diagram-date",
      as: "dana",
      text: "Got it. I'll send the architecture diagram on Tuesday.",
      pace: "quick",
    },
    {
      key: "fuzz",
      as: "tomas",
      text: "The fuzzing campaign on Liquidator is running over the weekend. Results at the walkthrough on the 15th.",
      reactions: ["eyes"],
    },
    {
      key: "testnet-note",
      as: "dana",
      text: "We will send the testnet deployment details early next week.",
    },
    { key: "weekend", as: "ruth", text: "Have a good weekend all.", reactions: ["wave"] },
    { key: "weekend-dana", as: "dana", text: "You too! :wave:", thread: "weekend", pace: "quick" },
  ],
};
