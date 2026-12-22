// Generates a private, disposable Testnet fixture only. No network by default.
// Never import existing wallet keys or overwrite an existing fixture.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { Horizon, Keypair, Networks, Operation, Asset, TransactionBuilder } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";

const roles = ["merchant", "buyer", "anchor"] as const;
type Role = typeof roles[number];
type Fixture = { format: 1; network: string; port: number; accounts: Record<Role, string>; ownerEmail: string };
const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if(i<0)return undefined;
  const value=process.argv[i+1]; assert(value&&!value.startsWith("--"),`Missing value for ${name}.`); return value;
}
function outsideRepo(dir: string): void {
  const relative = path.relative(root, dir);
  assert(relative && (relative.startsWith(".."+path.sep) || relative===".." || path.isAbsolute(relative)), "Fixture must be outside the repository.");
}
function secureFile(file: string): void {
  const s=lstatSync(file);
  assert(s.isFile() && !s.isSymbolicLink(), "Unexpected fixture file type.");
  if(process.platform!=="win32")assert.equal(s.mode&0o077,0,"Private fixture file permissions required.");
}
function writePrivate(file: string, content: string): void {
  writeFileSync(file, content, {flag:"wx",mode:0o600});
  secureFile(file);
}
function env(values: Record<string,string>): string {
  return Object.entries(values).map(([key,value])=>`${key}=${JSON.stringify(value)}`).join("\n")+"\n";
}

function createFixture(): Fixture {
  const port = Number(arg("--port") ?? 19192);
  assert(Number.isInteger(port)&&port>=1024&&port<=65535,"Use a valid nonprivileged local port.");
  const requested=arg("--dir");
  const dir=requested?path.resolve(realpathSync(path.dirname(path.resolve(requested))),path.basename(path.resolve(requested))):mkdtempSync(path.join(tmpdir(),"stallpay-pilot-"));
  outsideRepo(dir);
  if(requested)mkdirSync(dir,{mode:0o700}); // fails on existing paths
  const keys=Object.fromEntries(roles.map(role=>[role,Keypair.random()])) as Record<Role,Keypair>;
  const email="demo-owner@example.invalid";
  const manifest:Fixture={format:1,network:Networks.TESTNET,port,accounts:Object.fromEntries(roles.map(role=>[role,keys[role].publicKey()])) as Record<Role,string>,ownerEmail:email};
  // Local wallet keys are NEVER part of the web server environment file.
  writePrivate(path.join(dir,"wallet.env"),env({MERCHANT_SECRET:keys.merchant.secret(),BUYER_SECRET:keys.buyer.secret(),ANCHOR_SECRET:keys.anchor.secret()}));
  writePrivate(path.join(dir,"operator.env"),env({STALLPAY_PROVISION_EMAIL:email,STALLPAY_PROVISION_PASSWORD:randomBytes(24).toString("hex"),STALLPAY_TESTNET_HTTP_BASE:`http://127.0.0.1:${port}`}));
  const keyVersion="pilot-v1";
  const keyringPath=path.join(dir,"keyring.json");
  writePrivate(keyringPath,JSON.stringify({format:1,keys:{[keyVersion]:randomBytes(32).toString("base64")}},null,2)+"\n");
  writePrivate(path.join(dir,"server.env"),env({
    STALLPAY_KEYRING_FILE:keyringPath,STALLPAY_KEY_VERSION:keyVersion,STALLPAY_AUDIT_KEY:randomBytes(32).toString("base64"),
    STALLPAY_DATA_DIR:path.join(dir,"data"),
    PORT:String(port), PUBLIC_URL:`http://127.0.0.1:${port}`, POLL_MS:"2147483647",
    NETWORK_PASSPHRASE:Networks.TESTNET, HORIZON_URL:"https://horizon-testnet.stellar.org", FRIENDBOT_URL:"https://friendbot.stellar.org",
    STALLPAY_LLM_KEY:"",OPENAI_API_KEY:"",
    STALLPAY_SECURE_COOKIE:"false",
  }));
  writePrivate(path.join(dir,"fixture.json"),JSON.stringify(manifest,null,2)+"\n");
  console.log("Generated isolated disposable fixture (no network used):",dir);
  console.log(JSON.stringify(manifest,null,2));
  console.log("wallet.env contains disposable private keys. Keep it local; never commit or send it. server.env contains the audit key and references the private keyring; keep both separately protected.");
  return manifest;
}

async function fundFixture():Promise<void>{
  const requested=arg("--dir");
  assert(requested,"--dir must refer to an existing generated fixture.");
  const dir=realpathSync(path.resolve(requested));
  outsideRepo(dir);
  const directory=lstatSync(dir);
  assert(directory.isDirectory());
  if(process.platform!=="win32")assert.equal(directory.mode&0o077,0,"Private fixture directory permissions required.");
  for(const name of ["wallet.env","fixture.json"])secureFile(path.join(dir,name));
  const manifest=JSON.parse(readFileSync(path.join(dir,"fixture.json"),"utf8")) as Fixture;
  assert.equal(manifest.format,1);assert.equal(manifest.network,Networks.TESTNET);
  const keys=parseEnv(readFileSync(path.join(dir,"wallet.env"),"utf8"));
  const wallets=Object.fromEntries(roles.map(role=>{const secret=keys[role.toUpperCase()+"_SECRET"];assert(secret,"Generated fixture wallet key is missing.");return [role,Keypair.fromSecret(secret)];})) as Record<Role,Keypair>;
  for(const role of roles)assert.equal(wallets[role].publicKey(),manifest.accounts[role]);
  assert.equal(new Set(roles.map(role=>wallets[role].publicKey())).size,3);
  const server=new Horizon.Server("https://horizon-testnet.stellar.org");
  const response=await fetch("https://horizon-testnet.stellar.org/",{redirect:"error",signal:AbortSignal.timeout(15000)});
  assert(response.ok,"Cannot verify official Testnet network.");
  assert.equal((await response.json() as {network_passphrase:string}).network_passphrase,Networks.TESTNET);
  const asset=new Asset("USDC",USDC_TESTNET_ISSUER);
  for(const role of roles){
    const wallet=wallets[role], address=wallet.publicKey();
    let account: Awaited<ReturnType<typeof server.loadAccount>>;
    try{account=await server.loadAccount(address);}catch(error){
      if((error as {response?:{status?:number}}).response?.status!==404)throw error;
      // One explicit Friendbot request per missing account. No retry on ambiguity.
      const funded=await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`,{redirect:"error",signal:AbortSignal.timeout(30000)});
      assert(funded.ok,`Friendbot result not confirmed for ${role}; reconcile its public address before retrying.`);
      await delay(3000);
      account=await server.loadAccount(address);
    }
    const hasTrustline=()=>account.balances.some(balance=>balance.asset_type!=="native"&&"asset_code" in balance&&balance.asset_code==="USDC"&&"asset_issuer" in balance&&balance.asset_issuer===USDC_TESTNET_ISSUER);
    if(!hasTrustline()){
      const tx=new TransactionBuilder(account,{fee:"100000",networkPassphrase:Networks.TESTNET})
        .addOperation(Operation.changeTrust({asset})).setTimeout(120).build();
      const hash=tx.hash().toString("hex");
      tx.sign(wallet);
      console.log("Submitting Testnet trustline for",role,hash);
      const result=await server.submitTransaction(tx);assert.equal(result.hash,hash);
      const confirmed=await server.transactions().transaction(hash).call();assert(confirmed.successful);
      account=await server.loadAccount(address);assert(hasTrustline(),"Canonical USDC trustline still absent.");
    }
    console.log(role,address,"official Testnet account and canonical USDC trustline verified.");
  }
  console.log("Obtain disposable canonical Testnet USDC for merchant/buyer manually via https://faucet.circle.com, selecting Stellar Testnet and only the public fixture address. No automatic faucet request or real funds.");
}

async function main(){
  if(process.argv.includes("--fund-testnet"))await fundFixture();
  else createFixture();
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Fixture setup failed");process.exitCode=1;});
