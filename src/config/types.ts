export type Status = "ok" | "missing" | "invalid" | "failed" | "warning" | "skipped";

/** One line of the check-setup report. */
export interface Finding {
  area: string;
  item: string;
  status: Status;
  message: string;
  /** What the user should do about it. */
  fix?: string;
}

export const isFailure = (f: Finding): boolean =>
  f.status === "missing" || f.status === "invalid" || f.status === "failed";

export const ok = (area: string, item: string, message: string): Finding => ({
  area,
  item,
  status: "ok",
  message,
});
