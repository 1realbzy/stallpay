import "./audit-test-env.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { DatabaseSync } from "node:sqlite";

const exec = promisify(execFile);
const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("same withdrawal intent remains unique across independent server/CLI process restarts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stallpay-persistence-"));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    STALLPAY_DATA_DIR: dir,
    STALLPAY_AUDIT_KEY: process.env.STALLPAY_AUDIT_KEY,
    MERCHANT_SECRET: Keypair.random().secret(),
    BUYER_SECRET: Keypair.random().secret(),
    ANCHOR_SECRET: Keypair.random().secret(),
  };
  const run = async () => {
    const { stdout } = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { startCashout } from "./src/cashout.ts";
      try {
        const r = await startCashout({ anchor: "mock", amount: "2", idempotencyKey: "cross-process-intent-001" });
        console.log(JSON.stringify({ id: r.id, anchorTxId: r.anchorTxId }));
      } catch (error) { console.log(JSON.stringify({ error: error.message })); }
    `], { cwd, env, timeout: 20000 });
    return JSON.parse(stdout.trim()) as { id?: string; anchorTxId?: string; error?: string };
  };
  try {
    const concurrent = await Promise.all([run(), run()]);
    const accepted = concurrent.find((r) => r.id);
    assert.ok(accepted?.anchorTxId);
    for (const result of concurrent) {
      if (result.id) assert.equal(result.id, accepted.id);
      else assert.match(result.error ?? "", /reserved or outcome unknown/);
    }
    // Both original processes have exited. A third fresh process must return
    // the same persisted operation, not create another provider withdrawal.
    assert.deepEqual(await run(), accepted);
    const db = new DatabaseSync(path.join(dir,"stallpay.sqlite"),{readOnly:true});
    try {
      const records=(domain:string,kind:string)=>db.prepare("SELECT record_id FROM merchant_records WHERE merchant_id='local-demo' AND domain=? AND kind=?").all(domain,kind);
      assert.equal(records("store","financialOperations").length,1);
      assert.equal(records("store","cashouts").length,1);
      assert.equal(records("mock","transactions").length,1);
      assert.equal(records("mock","transactions")[0].record_id,accepted.anchorTxId);
    } finally {db.close();}
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
