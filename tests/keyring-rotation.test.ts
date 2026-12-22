import assert from "node:assert/strict";
import { after, it } from "node:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, chmodSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Keypair } from "@stellar/stellar-sdk";
import { appendIdentityAudit, appendRecoveryAudit, initializeAuditChain, verifyAuditIntegrity } from "../src/auditIntegrity.ts";
import { assertCurrentKeyVersion, decryptSecret, encryptSecret, initializeKeyring, prepareKeyringFile } from "../src/keyring.ts";
import { rotateEncryptionKeys, verifyKeyInventory } from "../src/keyRotation.ts";

const dir=mkdtempSync(path.join(tmpdir(),"stallpay-rotation-"));
const legacyKey=randomBytes(32).toString("base64");
const auditKey=randomBytes(32).toString("base64");
const merchant="merchant-fixture",principal="principal-fixture",operation="operation-fixture";
const wallet=Keypair.random(),buyer=Keypair.random(),anchor=Keypair.random();
const marker="synthetic-provider-token",uri="https://test.example/interactive",totp="SYNTHETICMFA";
const setLegacy=()=>{
  delete process.env.STALLPAY_KEYRING_FILE;delete process.env.STALLPAY_KEY_VERSION;
  process.env.STALLPAY_MASTER_KEY=legacyKey;process.env.STALLPAY_AUDIT_KEY=auditKey;
};
function oldCipher(plain:string,id:string,slot:string):string{
  const nonce=randomBytes(12),c=createCipheriv("aes-256-gcm",Buffer.from(legacyKey,"base64"),nonce);
  c.setAAD(Buffer.from(`stallpay:v1:${id}:${slot}`));
  const body=Buffer.concat([c.update(plain,"utf8"),c.final()]);
  return [nonce,c.getAuthTag(),body].map(b=>b.toString("base64url")).join(".");
}
function fixture(external=false):DatabaseSync{
  const db=new DatabaseSync(path.join(dir,external?"external-fixture.sqlite":"fixture.sqlite"));
  db.exec(`
    CREATE TABLE merchant_accounts(id TEXT PRIMARY KEY,merchant_key TEXT,buyer_key TEXT,anchor_key TEXT,merchant_public TEXT,buyer_public TEXT,anchor_public TEXT);
    CREATE TABLE merchant_principals(id TEXT PRIMARY KEY,merchant_id TEXT,totp_secret TEXT);
    CREATE TABLE merchant_sessions(id TEXT PRIMARY KEY,revoked_at INTEGER);
    CREATE TABLE merchant_audit(id TEXT PRIMARY KEY,merchant_id TEXT,session_id TEXT,principal_id TEXT,action TEXT,outcome TEXT,request_id TEXT,happened_at INTEGER);
    CREATE TABLE stallpay_recovery_state(singleton INTEGER PRIMARY KEY,restored_at INTEGER NOT NULL,cleared_at INTEGER);
    CREATE TABLE merchant_domains(merchant_id TEXT,domain TEXT,revision INTEGER,metadata TEXT,PRIMARY KEY(merchant_id,domain));
    CREATE TABLE merchant_records(merchant_id TEXT,domain TEXT,kind TEXT,record_id TEXT,position INTEGER,payload TEXT,PRIMARY KEY(merchant_id,domain,kind,record_id));
  `);
  db.prepare("INSERT INTO merchant_accounts VALUES(?,?,?,?,?,?,?)").run(merchant,external?"external:v1":oldCipher(wallet.secret(),merchant,"merchant"),oldCipher(buyer.secret(),merchant,"buyer"),oldCipher(anchor.secret(),merchant,"anchor"),wallet.publicKey(),buyer.publicKey(),anchor.publicKey());
  db.prepare("INSERT INTO merchant_principals VALUES(?,?,?)").run(principal,merchant,oldCipher(totp,merchant,`mfa:${principal}`));
  db.prepare("INSERT INTO merchant_sessions VALUES(?,NULL)").run("active-session");
  db.prepare("INSERT INTO merchant_domains VALUES(?,?,?,?)").run(merchant,"store",1,"{}");
  const payload={id:"cashout-fixture",operationId:operation,token:"sealed:v1:"+oldCipher(marker,merchant,`provider:${operation}:token`),interactiveUrl:"sealed:v1:"+oldCipher(uri,merchant,`provider:${operation}:interactive`),status:"unknown_settlement",amountRequested:"2",ledgerHash:"original-immutable"};
  db.prepare("INSERT INTO merchant_records VALUES(?,?,?,?,?,?)").run(merchant,"store","cashouts",payload.id,0,JSON.stringify(payload));
  db.exec("BEGIN IMMEDIATE");initializeAuditChain(db,true);db.exec("COMMIT");
  return db;
}
function secrets(db:DatabaseSync) {
  return {
    wallet:db.prepare("SELECT merchant_key FROM merchant_accounts").get()!.merchant_key as string,
    mfa:db.prepare("SELECT totp_secret FROM merchant_principals").get()!.totp_secret as string,
    payload:JSON.parse(db.prepare("SELECT payload FROM merchant_records").get()!.payload as string),
    revision:db.prepare("SELECT revision FROM merchant_domains").get()!.revision,
    active:db.prepare("SELECT active_version FROM stallpay_key_state").get()!.active_version,
    revoked:db.prepare("SELECT revoked_at FROM merchant_sessions").get()!.revoked_at,
  };
}
after(()=>rmSync(dir,{recursive:true,force:true}));

it("migrates v1 key material, rolls back a failed rotation, rotates all credential types atomically and revokes sessions",()=>{
  setLegacy();
  const db=fixture();
  try{
    process.env.STALLPAY_MASTER_KEY=randomBytes(32).toString("base64");
    assert.throws(()=>initializeKeyring(db),/authentication failed/);
    setLegacy();initializeKeyring(db);
    assert.deepEqual(verifyKeyInventory(db),{wallets:3,providerCredentials:2,mfaSecrets:1,merchants:1});
    const prepared=path.join(dir,"keys.json");
    prepareKeyringFile(prepared,"pilot2");
    assert.throws(()=>prepareKeyringFile(prepared,"pilot3"));
    if(process.platform!=="win32")assert.equal(statSync(prepared).mode&0o077,0);
    delete process.env.STALLPAY_MASTER_KEY;process.env.STALLPAY_KEYRING_FILE=prepared;process.env.STALLPAY_KEY_VERSION="legacy";
    const old=secrets(db),oldAudit=verifyAuditIntegrity(db);
    // Corrupt MFA after wallet writes would have started; authenticate fails,
    // and the SQLite transaction must roll back all changes and audit events.
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE merchant_principals SET totp_secret=?").run(old.mfa.slice(0,-1)+(old.mfa.at(-1)==="A"?"B":"A"));
    appendIdentityAudit(db,"test-corrupt-ciphertext");db.exec("COMMIT");
    const damaged=secrets(db),damagedAudit=verifyAuditIntegrity(db);
    assert.throws(()=>rotateEncryptionKeys(db,"pilot2"),/authentication failed|ciphertext/);
    assert.deepEqual(secrets(db),damaged);
    assert.deepEqual(verifyAuditIntegrity(db),damagedAudit);
    db.exec("BEGIN IMMEDIATE");db.prepare("UPDATE merchant_principals SET totp_secret=?").run(old.mfa);
    appendIdentityAudit(db,"test-repair-ciphertext");db.exec("COMMIT");
    // Restore recovery gate blocks key changes.
    db.exec("BEGIN IMMEDIATE");db.prepare("INSERT INTO stallpay_recovery_state VALUES(1,?,NULL)").run(Date.now());
    appendRecoveryAudit(db,"restored",{});db.exec("COMMIT");
    assert.throws(()=>rotateEncryptionKeys(db,"pilot2"),/reconciliation/);
    db.exec("BEGIN IMMEDIATE");db.prepare("UPDATE stallpay_recovery_state SET cleared_at=? WHERE singleton=1").run(Date.now());
    appendRecoveryAudit(db,"acknowledged",{});db.exec("COMMIT");
    const counts=rotateEncryptionKeys(db,"pilot2");
    assert.deepEqual(counts,{wallets:3,providerCredentials:2,mfaSecrets:1,merchants:1});
    const next=secrets(db);
    assert.equal(next.active,"pilot2");assert.equal(next.revision,2);assert.ok(next.revoked);
    assert.notEqual(next.wallet,old.wallet);assert.notEqual(next.mfa,old.mfa);assert.notEqual(next.payload.token,old.payload.token);
    assert.equal(next.payload.status,old.payload.status);assert.equal(next.payload.ledgerHash,old.payload.ledgerHash);assert.equal(next.payload.amountRequested,old.payload.amountRequested);
    assert.throws(()=>assertCurrentKeyVersion(db),/does not match/);
    process.env.STALLPAY_KEY_VERSION="pilot2";
    assert.deepEqual(verifyKeyInventory(db),counts);
    assert.equal(decryptSecret(next.wallet,merchant,"merchant"),wallet.secret());
    assert.equal(decryptSecret(next.mfa,merchant,`mfa:${principal}`),totp);
    assert.equal(decryptSecret(next.payload.token.slice(10),merchant,`provider:${operation}:token`),marker);
    assert.equal(decryptSecret(next.payload.interactiveUrl.slice(10),merchant,`provider:${operation}:interactive`),uri);
    assert.throws(()=>decryptSecret(next.wallet,"wrong-merchant","merchant"),/authentication failed/);
    assert.throws(()=>decryptSecret(next.mfa,merchant,"mfa:wrong-principal"),/authentication failed/);
    assert.throws(()=>decryptSecret(next.payload.token.slice(10),merchant,`provider:${operation}:interactive`),/authentication failed/);
    assert.ok(encryptSecret("new-secret",merchant,"test").startsWith("v2.pilot2."));
    assert.ok(verifyAuditIntegrity(db).sequence>oldAudit.sequence);
    const dump=JSON.stringify([...db.prepare("SELECT * FROM merchant_accounts").all(),...db.prepare("SELECT * FROM merchant_principals").all(),...db.prepare("SELECT * FROM merchant_records").all(),...db.prepare("SELECT * FROM stallpay_audit_chain").all()]);
    for(const secret of [wallet.secret(),buyer.secret(),anchor.secret(),marker,uri,totp,legacyKey,auditKey])assert.ok(!dump.includes(secret));
    if(process.platform!=="win32"){
      chmodSync(prepared,0o644);
      assert.throws(()=>assertCurrentKeyVersion(db),/owner-only/);
      chmodSync(prepared,0o600);
    }
    // An independent audit key may not equal any encryption key version.
    const keys=JSON.parse(readFileSync(prepared,"utf8")).keys;
    process.env.STALLPAY_AUDIT_KEY=keys.legacy;
    assert.throws(()=>assertCurrentKeyVersion(db),/distinct/);
    process.env.STALLPAY_AUDIT_KEY=auditKey;
    // Rotate back by re-encryption, never by replacing a live DB with an old snapshot.
    assert.deepEqual(rotateEncryptionKeys(db,"legacy"),counts);
    process.env.STALLPAY_KEY_VERSION="legacy";assert.deepEqual(verifyKeyInventory(db),counts);
    assert.ok(verifyAuditIntegrity(db).sequence>oldAudit.sequence);
    assert.equal(secrets(db).revision,3);
  } finally{db.close();}
});

it("rotates mock and identity credentials without importing or replacing a public-only merchant wallet",()=>{
  setLegacy();const db=fixture(true);
  try{
    initializeKeyring(db);
    const expected={wallets:2,providerCredentials:2,mfaSecrets:1,merchants:1};
    assert.deepEqual(verifyKeyInventory(db),expected);
    const prepared=path.join(dir,"external-keys.json");prepareKeyringFile(prepared,"pilot2");
    delete process.env.STALLPAY_MASTER_KEY;process.env.STALLPAY_KEYRING_FILE=prepared;process.env.STALLPAY_KEY_VERSION="legacy";
    const prior=verifyAuditIntegrity(db);
    assert.deepEqual(rotateEncryptionKeys(db,"pilot2"),expected);
    process.env.STALLPAY_KEY_VERSION="pilot2";
    const row=db.prepare("SELECT merchant_key,merchant_public FROM merchant_accounts").get();
    assert.equal(row?.merchant_key,"external:v1");assert.equal(row?.merchant_public,wallet.publicKey());
    assert.equal(secrets(db).wallet,"external:v1");assert.ok(secrets(db).revoked);
    assert.deepEqual(verifyKeyInventory(db),expected);assert.ok(verifyAuditIntegrity(db).sequence>prior.sequence);
  }finally{db.close();}
});
