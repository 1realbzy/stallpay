import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Keypair } from "@stellar/stellar-sdk";

// Local Testnet keyring, not an HSM or external vault. Runtime configuration
// is intentionally explicit: mismatched database/key versions fail closed.
const LEGACY = "legacy";
const versionPattern = /^[a-zA-Z0-9_-]{1,40}$/;
type Keyring = { active: string; keys: Map<string, Buffer> };
type KeyState = { active_version: string; verifier: string };
function decodeKey(raw: unknown): Buffer {
  if (typeof raw !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) throw new Error("Invalid keyring configuration; use a random 32-byte base64 key.");
  if(raw===process.env.STALLPAY_AUDIT_KEY)throw new Error("Encryption and audit key material must be distinct.");
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== raw) throw new Error("Invalid keyring configuration.");
  return decoded;
}
function currentRing(): Keyring {
  const file = process.env.STALLPAY_KEYRING_FILE;
  if (!file) {
    if (process.env.STALLPAY_KEY_VERSION && process.env.STALLPAY_KEY_VERSION !== LEGACY) throw new Error("A versioned keyring file is required.");
    return {active: LEGACY, keys: new Map([[LEGACY, decodeKey(process.env.STALLPAY_MASTER_KEY)]])};
  }
  if (process.env.STALLPAY_MASTER_KEY) throw new Error("Configure a keyring file or legacy master key, not both.");
  const active = process.env.STALLPAY_KEY_VERSION;
  if (!active || !versionPattern.test(active)) throw new Error("Set STALLPAY_KEY_VERSION to the expected database key version.");
  let fd: number | undefined;
  let value: unknown;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16_384 ||
        (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))) throw new Error("Unsafe keyring file.");
    value = JSON.parse(readFileSync(fd, "utf8"));
  } catch { throw new Error("Cannot read keyring file; ensure it is a regular owner-only file containing valid JSON."); }
  finally { if (fd !== undefined) closeSync(fd); }
  const record = value as { format?: unknown; keys?: unknown };
  if (!record || record.format !== 1 || !record.keys || typeof record.keys !== "object" || Array.isArray(record.keys)) throw new Error("Invalid keyring format.");
  const keys = new Map<string, Buffer>();
  for (const [version, raw] of Object.entries(record.keys)) {
    if (!versionPattern.test(version) || keys.size >= 32) throw new Error("Invalid key version inventory.");
    const key = decodeKey(raw);
    if ([...keys.values()].some((other) => timingSafeEqual(other,key))) throw new Error("Key versions must contain distinct key material.");
    keys.set(version,key);
  }
  if (!keys.has(active)) throw new Error("Configured key version is unavailable.");
  return {active,keys};
}
export function configuredKeyVersion(): string { return currentRing().active; }
export function activeHmacKey(): Buffer { const ring=currentRing(); return ring.keys.get(ring.active)!; }
function keyFor(ring:Keyring,version:string):Buffer {
  const key=ring.keys.get(version);
  if (!key) throw new Error("Required encryption key version is unavailable.");
  return key;
}
function verifier(ring:Keyring,version:string):string {
  return createHmac("sha256",keyFor(ring,version)).update("stallpay:keyring:verification:"+version).digest("hex");
}
function tableExists(conn:DatabaseSync,table:string):boolean {
  return !!conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}
function state(conn:DatabaseSync):KeyState|undefined {
  if (!tableExists(conn,"stallpay_key_state")) return;
  return conn.prepare("SELECT active_version,verifier FROM stallpay_key_state WHERE singleton=1").get() as KeyState|undefined;
}
export function assertCurrentKeyVersion(conn:DatabaseSync):void {
  const ring=currentRing(), row=state(conn);
  if (!row || row.active_version!==ring.active || row.verifier!==verifier(ring,ring.active)) throw new Error("Configured encryption key does not match the database; stop and recover the matching keyring.");
}
function aad(version:string,id:string,slot:string):Buffer {
  return Buffer.from(JSON.stringify(["stallpay", "v2", version, id, slot]));
}
function encryptWithVersion(secret:string,id:string,slot:string,ring:Keyring,version:string):string {
  const nonce=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",keyFor(ring,version),nonce);
  cipher.setAAD(aad(version,id,slot));
  const body=Buffer.concat([cipher.update(secret,"utf8"),cipher.final()]);
  return ["v2",version,...[nonce,cipher.getAuthTag(),body].map(b=>b.toString("base64url"))].join(".");
}
export function encryptSecret(secret:string,id:string,slot:string):string {
  const ring=currentRing();
  return encryptWithVersion(secret,id,slot,ring,ring.active);
}
function bytes(value:string):Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error("Invalid ciphertext.");
  const b=Buffer.from(value,"base64url");
  if(b.toString("base64url")!==value)throw new Error("Invalid ciphertext.");
  return b;
}
function decryptWithRing(value:string,id:string,slot:string,ring:Keyring):string {
  try {
    const p=value.split(".");
    const legacy=p.length===3;
    const version=legacy?LEGACY:p[1];
    if(!legacy&&(p.length!==5||p[0]!=="v2"||!versionPattern.test(version)))throw new Error();
    const [nonce, tag, body]=(legacy?p:p.slice(2)).map(bytes);
    if(nonce.length!==12||tag.length!==16)throw new Error();
    const decipher=createDecipheriv("aes-256-gcm",keyFor(ring,version),nonce);
    decipher.setAAD(legacy?Buffer.from(`stallpay:v1:${id}:${slot}`):aad(version,id,slot));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body),decipher.final()]).toString("utf8");
  } catch { throw new Error("Encrypted secret authentication failed or key version unavailable."); }
}
export function decryptSecret(value:string,id:string,slot:string):string {
  return decryptWithRing(value,id,slot,currentRing());
}
export function ciphertextVersion(value:string):string {
  const p=value.split(".");
  if(p.length===3)return LEGACY;
  if(p.length===5&&p[0]==="v2"&&versionPattern.test(p[1]))return p[1];
  throw new Error("Invalid ciphertext.");
}
function verifyWalletRows(conn:DatabaseSync,ring:Keyring):void {
  if(!tableExists(conn,"merchant_accounts"))return;
  const rows=conn.prepare("SELECT id,merchant_key,buyer_key,anchor_key,merchant_public,buyer_public,anchor_public FROM merchant_accounts").all() as Record<string,string>[];
  for(const row of rows)for(const slot of ["merchant","buyer","anchor"]){
    if(slot==="merchant"&&row.merchant_key==="external:v1"){Keypair.fromPublicKey(row.merchant_public);continue;}
    if(ciphertextVersion(row[slot+"_key"])!==ring.active)throw new Error("Wallet encryption version does not match active key.");
    const raw=decryptWithRing(row[slot+"_key"],row.id,slot,ring);
    let actual: string;
    try { actual=Keypair.fromSecret(raw).publicKey(); } catch { throw new Error("Wallet key integrity verification failed."); }
    if(actual!==row[slot+"_public"])throw new Error("Wallet key integrity verification failed.");
  }
}
// Called after the merchant auth schema is created. Existing v1 data must
// decrypt under the legacy key before the first version state may be bound.
export function initializeKeyring(conn:DatabaseSync):void {
  const ring=currentRing();
  conn.exec("BEGIN IMMEDIATE");
  try {
    conn.exec(`CREATE TABLE IF NOT EXISTS stallpay_key_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), active_version TEXT NOT NULL,
      verifier TEXT NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT`);
    const row=state(conn);
    if(row) { assertCurrentKeyVersion(conn); verifyWalletRows(conn,ring); }
    else {
      if(tableExists(conn,"merchant_accounts")&&conn.prepare("SELECT 1 FROM merchant_accounts LIMIT 1").get() && ring.active!==LEGACY)
        throw new Error("Existing unversioned database must first be initialized with its legacy key.");
      verifyWalletRows(conn,ring);
      conn.prepare("INSERT INTO stallpay_key_state VALUES(1,?,?,?)").run(ring.active,verifier(ring,ring.active),Date.now());
    }
    conn.exec("COMMIT");
  }catch(error){conn.exec("ROLLBACK");throw error;}
}
// Rotation callers must already hold an immediate SQLite transaction AND
// stop all service/CLI writers. The active key state is changed last.
export function keyRotationContext(conn:DatabaseSync,to:string) {
  assertCurrentKeyVersion(conn);
  const ring=currentRing();
  if(to===ring.active||!versionPattern.test(to)||!ring.keys.has(to))throw new Error("Choose a distinct available target key version.");
  const from=ring.active;
  verifyWalletRows(conn,ring);
  return {
    from,to,
    reencrypt(value:string,id:string,slot:string):string {
      if(ciphertextVersion(value)!==from)throw new Error("Unexpected stored encryption version; reconcile before rotation.");
      const plain=decryptWithRing(value,id,slot,ring);
      const encrypted=encryptWithVersion(plain,id,slot,ring,to);
      if(decryptWithRing(encrypted,id,slot,ring)!==plain)throw new Error("Rotated secret verification failed.");
      return encrypted;
    },
    finish():void {
      const result=conn.prepare("UPDATE stallpay_key_state SET active_version=?,verifier=?,updated_at=? WHERE singleton=1 AND active_version=? AND verifier=?")
        .run(to,verifier(ring,to),Date.now(),from,verifier(ring,from));
      if(result.changes!==1)throw new Error("Key version changed concurrently.");
    }
  };
}

// Prepare a new, separate owner-only keyring that retains all existing
// versions. No seed/key bytes are sent to stdout or the database.
export function prepareKeyringFile(destination:string,to:string):void {
  const ring=currentRing();
  if(!versionPattern.test(to)||ring.keys.has(to)||ring.keys.size>=32)throw new Error("Choose a new distinct key version.");
  const target=path.resolve(destination);
  mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
  ring.keys.set(to,randomBytes(32));
  const fd=openSync(target,"wx",0o600);
  let success=false;
  try {
    writeFileSync(fd,JSON.stringify({format:1,keys:Object.fromEntries([...ring.keys].map(([v,k])=>[v,k.toString("base64")]))},null,2)+"\n");
    fsyncSync(fd);
    success=true;
  } finally {closeSync(fd);if(!success)unlinkSync(target);}
  if(process.platform!=="win32"){
    const dir=openSync(path.dirname(target),"r");try{fsyncSync(dir);}finally{closeSync(dir);}
  }
}
export function verifyActiveWallets(conn:DatabaseSync):void {
  assertCurrentKeyVersion(conn);
  verifyWalletRows(conn,currentRing());
}
