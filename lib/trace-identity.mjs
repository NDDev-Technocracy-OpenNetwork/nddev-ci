// Match the GitHub receiver's check-run-ID-based deterministic span identities.
import { createHash } from "node:crypto";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const validId = (value) => /^[1-9]\d*$/.test(String(value));
const span = (value) => digest(value).slice(16, 32);

export const traceId = (run, attempt) =>
  validId(run) && validId(attempt) ? digest(`${run}${attempt}t`).slice(0, 32) : undefined;
export const rootSpanId = (run, attempt) =>
  validId(run) && validId(attempt) ? span(`${run}${attempt}s`) : undefined;
export const jobSpanId = (job) => validId(job) ? span(`${job}-j`) : undefined;
export const queueSpanId = (job) => validId(job) ? span(`${job}-q`) : undefined;
export const stepSpanId = (job, name) =>
  validId(job) && typeof name === "string" && name !== "" ? span(`${job}-${name}-s`) : undefined;
