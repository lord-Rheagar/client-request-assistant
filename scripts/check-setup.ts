/**
 * npm run check-setup            validate .env and config, then test each connection
 * npm run check-setup:offline    validate files only, no network
 *
 * Exits 1 when anything is missing, invalid or failed.
 */
import { checkEnv, loadDotEnv } from "../src/config/env.ts";
import { loadConfig } from "../src/config/config.ts";
import { type Finding, isFailure } from "../src/config/types.ts";
import { checkConnections } from "../src/setup/connections.ts";
import { formatReport } from "../src/setup/report.ts";

const offline = process.argv.includes("--offline");
const findings: Finding[] = [];

const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
  findings.push({
    area: "Environment",
    item: "Node.js",
    status: "invalid",
    message: `Node ${process.versions.node} is too old.`,
    fix: "Install Node 20.12 or later.",
  });
}

const dotenv = loadDotEnv();
if (dotenv) findings.push(dotenv);

const { findings: envFindings, env } = checkEnv(process.env);
findings.push(...envFindings);

const { findings: configFindings, config } = loadConfig(env.CONFIG_PATH ?? "config.yaml");
findings.push(...configFindings);

if (offline) {
  findings.push({ area: "Connections", item: "all", status: "skipped", message: "Skipped (--offline)." });
} else {
  findings.push(...(await checkConnections(fetch, env, config)));
}

console.log(formatReport(findings));
process.exit(findings.some(isFailure) ? 1 : 0);
