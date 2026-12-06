/**
 * npm run show-log: print the cards and every button click the app has logged.
 * Reads the SQLite file only; the app does not need to be running.
 */
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { Store } from "../src/store/store.ts";

loadDotEnv();
const { env } = checkEnv(process.env);
const store = new Store(env.DATABASE_PATH ?? "data/assistant.db");

const log = store.actionLog();
if (log.length === 0) {
  console.log("No button clicks logged yet.");
} else {
  for (const e of log) {
    const card = store.getCard(e.cardId);
    const detail = e.detail ? ` | ${e.detail.slice(0, 80)}` : "";
    console.log(
      `${e.at}  card ${e.cardId} (${card?.status ?? "gone"})  ${e.action.padEnd(10)} by ${e.userId}  ${e.allowed ? "allowed" : "DENIED "}${detail}`,
    );
  }
}
store.close();
