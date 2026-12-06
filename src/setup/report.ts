import { type Finding, type Status, isFailure } from "../config/types.ts";

const MARK: Record<Status, string> = {
  ok: "ok     ",
  warning: "warn   ",
  skipped: "skip   ",
  missing: "MISSING",
  invalid: "INVALID",
  failed: "FAILED ",
};

export function formatReport(findings: Finding[]): string {
  const lines: string[] = [];
  const areas = [...new Set(findings.map((f) => f.area))];
  for (const area of areas) {
    lines.push("", `# ${area}`);
    for (const f of findings.filter((x) => x.area === area)) {
      lines.push(`  ${MARK[f.status]} ${f.item}: ${f.message}`);
      if (f.fix && f.status !== "ok" && f.status !== "skipped") lines.push(`          -> ${f.fix}`);
    }
  }
  const count = (s: Status) => findings.filter((f) => f.status === s).length;
  const problems = findings.filter(isFailure).length;
  lines.push(
    "",
    problems === 0
      ? `Setup looks good: ${count("ok")} ok, ${count("warning")} warning(s), ${count("skipped")} skipped.`
      : `${problems} problem(s) to fix: ${count("missing")} missing, ${count("invalid")} invalid, ${count("failed")} failed. ${count("ok")} ok, ${count("warning")} warning(s), ${count("skipped")} skipped.`,
  );
  return lines.join("\n");
}
