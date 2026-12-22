import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseEnv } from "node:util";
import { Keypair, Networks } from "@stellar/stellar-sdk";

test("pilot fixture generation is network-free, private and never overwrites",()=>{
  const parent=mkdtempSync(path.join(tmpdir(),"stallpay-fixture-test-"));
  try {
    const dir=path.join(parent,"fixture");
    // Network-blocking preload makes the no-network setup assertion explicit.
    const block=path.join(parent,"block-network.mjs");
    const injected=String.raw`
      import net from "node:net"; import tls from "node:tls"; import dns from "node:dns";
      globalThis.fetch=()=>{throw new Error("unexpected network fetch")};
      net.Socket.prototype.connect=()=>{throw new Error("unexpected socket connect")};
      tls.connect=()=>{throw new Error("unexpected TLS connect")};
      dns.lookup=()=>{throw new Error("unexpected DNS lookup")};
    `;
    // Use the local file with --import, not a global network setting.
    writeFileSync(block,injected);
    const child=(...args:string[])=>execFileSync(process.execPath,["--import","tsx","--import",block,"scripts/create-testnet-pilot-fixture.ts",...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
    const stdout=child("--dir",dir,"--port","19193");
    const entries=readdirSync(dir).sort();
    assert.deepEqual(entries,["fixture.json","keyring.json","operator.env","server.env","wallet.env"]);
    const m=JSON.parse(readFileSync(path.join(dir,"fixture.json"),"utf8"));
    assert.equal(m.network,Networks.TESTNET);
    assert.equal(m.port,19193);
    const wallet=parseEnv(readFileSync(path.join(dir,"wallet.env"),"utf8"));
    const server=parseEnv(readFileSync(path.join(dir,"server.env"),"utf8"));
    const operator=parseEnv(readFileSync(path.join(dir,"operator.env"),"utf8"));
    for(const role of ["merchant","buyer","anchor"]){
      const secret=wallet[role.toUpperCase()+"_SECRET"]!;
      assert.equal(Keypair.fromSecret(secret).publicKey(),m.accounts[role]);
      assert(!stdout.includes(secret));
      assert(!Object.values(server).includes(secret));
    }
    assert.equal(new Set(Object.values(m.accounts)).size,3);
    assert.equal(server.NETWORK_PASSPHRASE,Networks.TESTNET);
    assert.equal(server.PUBLIC_URL,"http://127.0.0.1:19193");
    assert(!stdout.includes(server.STALLPAY_AUDIT_KEY!));
    assert.equal(server.STALLPAY_KEY_VERSION,"pilot-v1");
    assert.equal(server.STALLPAY_KEYRING_FILE,path.join(dir,"keyring.json"));
    const keyring=JSON.parse(readFileSync(server.STALLPAY_KEYRING_FILE,"utf8"));
    assert.equal(keyring.format,1);
    assert.equal(Buffer.from(keyring.keys["pilot-v1"],"base64").length,32);
    assert.equal(Buffer.from(server.STALLPAY_AUDIT_KEY!,"base64").length,32);
    assert.notEqual(keyring.keys["pilot-v1"],server.STALLPAY_AUDIT_KEY);
    assert(!stdout.includes(keyring.keys["pilot-v1"]));
    assert.equal(server.STALLPAY_MASTER_KEY,undefined);
    assert(!stdout.includes(operator.STALLPAY_PROVISION_PASSWORD!));
    assert.equal(server.OPENAI_API_KEY,"");
    assert.equal(server.STALLPAY_LLM_KEY,"");
    if(process.platform!=="win32"){
      assert.equal(statSync(dir).mode&0o077,0);
      for(const file of entries)assert.equal(statSync(path.join(dir,file)).mode&0o077,0);
    }
    const before=readFileSync(path.join(dir,"wallet.env"),"utf8");
    assert.throws(()=>child("--dir",dir));
    assert.equal(readFileSync(path.join(dir,"wallet.env"),"utf8"),before);
    assert.throws(()=>child("--dir"));
    assert.throws(()=>child("--dir",path.join(parent,"invalid"),"--port","0"));
    assert.throws(()=>child("--dir",path.join(parent,"missing"),"--fund-testnet"));
  }finally{rmSync(parent,{recursive:true,force:true});}
});
