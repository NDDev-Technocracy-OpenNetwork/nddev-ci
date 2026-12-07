import assert from "node:assert/strict";
import test from "node:test";
import { traceId, rootSpanId, jobSpanId, queueSpanId, stepSpanId } from "../lib/trace-identity.mjs";

test("GitHub receiver identity vectors use the exact hash slices", () => {
  const run = "47130218570";
  const job = "144337567840";
  assert.equal(traceId(run, 1), "4fc7b6d3615411347dcff1cbd9979547");
  assert.equal(rootSpanId(run, 1), "27e0d872d88c1478");
  assert.equal(jobSpanId(job), "8f041cf8d7f5e689");
  assert.equal(queueSpanId(job), "a2c8871e6bc2d76f");
  assert.equal(stepSpanId(job, "Check"), "d0abbd0dbc154742");
  assert.notEqual(traceId(run, 1), traceId(run, 2));
  assert.notEqual(stepSpanId(job, "Check"), stepSpanId(job, "check"));
  assert.equal(traceId(run, 0), undefined);
  assert.equal(rootSpanId(run, ""), undefined);
  assert.equal(jobSpanId(0), undefined);
  assert.equal(queueSpanId("check"), undefined);
  assert.equal(stepSpanId(job, ""), undefined);
});
