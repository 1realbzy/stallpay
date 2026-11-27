import assert from "node:assert/strict";
import { test } from "node:test";
import { createLock } from "../src/store.ts";

test("store lock runs overlapping read-modify-writes one at a time", async () => {
  const run = createLock();
  let value: string[] = [];
  const slow = run(async () => {
    const copy = [...value];
    await new Promise((r) => setTimeout(r, 30));
    copy.push("sync");
    value = copy;
  });
  const fast = run(async () => {
    const copy = [...value];
    copy.push("invoice");
    value = copy;
  });
  await Promise.all([slow, fast]);
  assert.deepEqual(value, ["sync", "invoice"]);
});

test("store lock keeps going after a failed task", async () => {
  const run = createLock();
  await assert.rejects(run(async () => { throw new Error("boom"); }));
  assert.equal(await run(async () => 42), 42);
});
