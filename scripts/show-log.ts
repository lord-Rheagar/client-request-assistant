/**
 * npm run show-log: print the button clicks and the audit log (agent runs, proposals, rule decisions,
 * approvals and writes). Add --card <id> for one card. Reads the SQLite file only; the app need not run.
 */
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { Store } from "../src/store/store.ts";

loadDotEnv();
const { env } = checkEnv(process.env);
const store = new Store(env.DATABASE_PATH ?? "data/assistant.db");
const ci = process.argv.indexOf("--card");
const cardId = ci >= 0 ? Number(process.argv[ci + 1]) : undefined;

const clicks = store.actionLog(cardId);
console.log("Button clicks");
if (clicks.length === 0) console.log("  none");
for (const e of clicks) {
  const card = store.getCard(e.cardId);
  const detail = e.detail ? ` | ${e.detail.slice(0, 100)}` : "";
  console.log(`  ${e.at}  card ${e.cardId} (${card?.status ?? "gone"})  ${e.action.padEnd(12)} by ${e.userId}  ${e.allowed ? "allowed" : "DENIED "}${detail}`);
}

const summarize = (kind: string, d: any): string => {
  switch (kind) {
    case "agent_run":
      return `${d.status}${d.reason ? ` (${d.reason})` : ""}, ${d.stats?.modelTurns} turns, ${d.stats?.toolCalls?.length} tool calls, ${((d.stats?.ms ?? 0) / 1000).toFixed(1)} s, model ${d.stats?.model}`;
    case "proposal":
      return `${d.classification}: ${d.actions?.length ?? 0} actions proposed`;
    case "decision":
      return `route ${d.route}; automatic ${d.automatic?.length}, approval ${d.approval?.length}, awaiting ${d.awaitingChoice?.length}, rejected ${d.rejected?.length}${d.rejected?.length ? ` (${d.rejected.map((r: any) => `rule ${r.rule}`).join(", ")})` : ""}`;
    case "write":
      return `${d.by} ${d.action?.type}: ${d.ok ? "ok" : "FAILED"} - ${d.result}`;
    case "write_blocked":
      return `${d.action?.type}: BLOCKED - ${d.why}`;
    case "incident_alert":
      return `sent to ${d.sent?.join(", ") || "nobody"}${d.failed?.length ? `, failed ${d.failed.length}` : ""} (${d.trigger})`;
    default:
      return JSON.stringify(d).slice(0, 140);
  }
};

const audit = store.auditLog(cardId !== undefined ? { cardId } : {});
console.log("\nAudit log");
if (audit.length === 0) console.log("  none");
for (const e of audit) {
  console.log(`  ${e.at}  ${e.cardId ? `card ${e.cardId}` : `msg ${e.messageTs}`}  ${e.kind.padEnd(14)} ${summarize(e.kind, e.detail)}`);
}

const fu = store.followUps();
if (fu.length) {
  console.log("\nFollow-ups");
  for (const f of fu) console.log(`  ${f.dueDate}  card ${f.cardId}  ${f.status}  ${f.what}${f.issue ? ` (${f.issue})` : ""}`);
}
store.close();
