import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MIN_AGE_MS, MAIN_REF, planMainCachePrune } from "./prune-main-caches.mjs";

const NOW = Date.parse("2026-12-29T18:00:00Z");
const HOURS_AGO = (h) => new Date(NOW - h * 3600 * 1000).toISOString();

test("keeps newest entry per allowlisted prefix and deletes only older entries past grace window", () => {
  const caches = [
    { id: 1, ref: MAIN_REF, key: "nm-workers-v1-Linux-old", size_in_bytes: 200, created_at: HOURS_AGO(48), last_accessed_at: HOURS_AGO(24) },
    { id: 2, ref: MAIN_REF, key: "nm-workers-v1-Linux-new", size_in_bytes: 210, created_at: HOURS_AGO(12), last_accessed_at: HOURS_AGO(1) },
    { id: 3, ref: MAIN_REF, key: "nm-web-v1-Linux-only", size_in_bytes: 60, created_at: HOURS_AGO(200), last_accessed_at: HOURS_AGO(150) },
  ];
  const plan = planMainCachePrune(caches, { nowMs: NOW });
  assert.deepEqual(plan.kept.map((x) => x.entry.id).sort(), [2, 3]);
  assert.deepEqual(plan.skippedRecent, []);
  assert.deepEqual(plan.toDelete.map((x) => x.entry.id), [1]);
});

test("skips superseded entries accessed within the 6-hour active-run grace window", () => {
  const caches = [
    { id: 10, ref: MAIN_REF, key: "nm-sdk-v1-Linux-newest", created_at: HOURS_AGO(1), last_accessed_at: HOURS_AGO(0.5) },
    { id: 11, ref: MAIN_REF, key: "nm-sdk-v1-Linux-recent", created_at: HOURS_AGO(10), last_accessed_at: HOURS_AGO(2) },
    { id: 12, ref: MAIN_REF, key: "nm-sdk-v1-Linux-stale", created_at: HOURS_AGO(20), last_accessed_at: HOURS_AGO(8) },
  ];
  const plan = planMainCachePrune(caches, { nowMs: NOW, minAgeMs: DEFAULT_MIN_AGE_MS });
  assert.deepEqual(plan.kept.map((x) => x.entry.id), [10]);
  assert.deepEqual(plan.skippedRecent.map((x) => x.entry.id), [11]);
  assert.deepEqual(plan.toDelete.map((x) => x.entry.id), [12]);
});

test("never touches non-main refs or unknown cache prefixes", () => {
  const caches = [
    { id: 20, ref: "refs/pull/3373/merge", key: "nm-workers-v1-Linux-a", created_at: HOURS_AGO(48), last_accessed_at: HOURS_AGO(48) },
    { id: 21, ref: "refs/pull/3373/merge", key: "nm-workers-v1-Linux-b", created_at: HOURS_AGO(72), last_accessed_at: HOURS_AGO(72) },
    { id: 22, ref: MAIN_REF, key: "brand-new-unknown-cache-1", created_at: HOURS_AGO(48), last_accessed_at: HOURS_AGO(48) },
    { id: 23, ref: MAIN_REF, key: "brand-new-unknown-cache-2", created_at: HOURS_AGO(72), last_accessed_at: HOURS_AGO(72) },
  ];
  const plan = planMainCachePrune(caches, { nowMs: NOW });
  assert.deepEqual(plan.kept, []);
  assert.deepEqual(plan.skippedRecent, []);
  assert.deepEqual(plan.toDelete, []);
});

test("keeps newest created main cache even when an older generation was accessed more recently", () => {
  const caches = [
    { id: 40, ref: MAIN_REF, key: "nm-web-v1-Linux-old", created_at: HOURS_AGO(48), last_accessed_at: HOURS_AGO(8) },
    { id: 41, ref: MAIN_REF, key: "nm-web-v1-Linux-current", created_at: HOURS_AGO(11), last_accessed_at: HOURS_AGO(11) },
  ];
  const plan = planMainCachePrune(caches, { nowMs: NOW });
  assert.deepEqual(plan.kept.map((x) => x.entry.id), [41]);
  assert.deepEqual(plan.toDelete.map((x) => x.entry.id), [40]);
});

test("fails closed when created_at or last_accessed_at is missing or unparseable", () => {
  const caches = [
    { id: 30, ref: MAIN_REF, key: "spm-v1-good", created_at: HOURS_AGO(10), last_accessed_at: HOURS_AGO(1) },
    { id: 31, ref: MAIN_REF, key: "spm-v1-missing-last", created_at: HOURS_AGO(50), last_accessed_at: "" },
    { id: 32, ref: MAIN_REF, key: "spm-v1-invalid-last", created_at: HOURS_AGO(50), last_accessed_at: "not-a-date" },
    { id: 33, ref: MAIN_REF, key: "spm-v1-missing-created", created_at: "", last_accessed_at: HOURS_AGO(50) },
    { id: 34, ref: MAIN_REF, key: "spm-v1-invalid-created", created_at: "bad-date", last_accessed_at: HOURS_AGO(50) },
  ];
  const plan = planMainCachePrune(caches, { nowMs: NOW });
  assert.deepEqual(plan.kept.map((x) => x.entry.id), [30]);
  assert.deepEqual(plan.skippedRecent.map((x) => x.entry.id).sort(), [31, 32, 33, 34]);
  assert.deepEqual(plan.toDelete, []);
});
