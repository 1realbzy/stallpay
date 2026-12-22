// Read-only recheck of the two recorded actual Testnet ledger payments.
// It cannot prove a provider payout; the MOCK payout evidence is in the report.
import assert from "node:assert/strict";
import { Networks } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";

const source="GBC2HMWU73NY4DLGJHSFNNDS2OKEZQY6UBOZKMPLJMZLVPRPDMJRRLCD";
const destination="GALVXCVM5LJQHTL5SYPJ3CIO6EN4I7NQJ2R63RADWMGMB4NLRUF4WA34";
const evidence=[
  {scope:"financial-control baseline",hash:"12aeda656ae4255a6b66aaf6041876fdf2db2bfc10f7bab0a74be3f2017f5bd1",memo:"MOCKWD-A8DDC6C6F1",ledger:6386095,closedAt:"2026-12-22T15:42:12Z"},
  {scope:"authenticated SQLite integration",hash:"1602e7c06bb8a3a221800a2dadfee1f3aa3ea1feccd6bb2da6e1fff4494ea960",memo:"MOCKWD-E3716B2BC1",ledger:6386126,closedAt:"2026-12-22T15:44:47Z"},
] as const;
const base=new URL("https://horizon-testnet.stellar.org/");
type Tx={hash:string;successful:boolean;ledger:number;source_account:string;memo_type:string;memo:string;created_at:string;operation_count:number};
type Payment={type:string;from:string;to:string;asset_code:string;asset_issuer:string;amount:string;transaction_hash:string;transaction_successful:boolean};
async function get<T>(pathname:string):Promise<T> {
  const url=new URL(pathname,base);assert.equal(url.origin,base.origin);
  const r=await fetch(url,{method:"GET",redirect:"error",signal:AbortSignal.timeout(20000)});
  assert(r.ok,`Official Testnet Horizon returned HTTP ${r.status}; historical evidence may have expired after a network reset.`);
  return r.json() as Promise<T>;
}
async function main(){
  assert(process.argv.includes("--check-recorded-testnet"),"Explicit read-only Testnet check required.");
  assert.equal((await get<{network_passphrase:string}>("/")).network_passphrase,Networks.TESTNET);
  for(const e of evidence){
    const t=await get<Tx>(`/transactions/${e.hash}`);
    assert.equal(t.hash,e.hash);assert.equal(t.successful,true);assert.equal(t.ledger,e.ledger);
    assert.equal(t.source_account,source);assert.equal(t.memo_type,"text");assert.equal(t.memo,e.memo);
    assert.equal(t.created_at,e.closedAt);assert.equal(t.operation_count,1);
    const rows=(await get<{_embedded:{records:Payment[]}}>(`/transactions/${e.hash}/operations`))._embedded.records;
    assert.equal(rows.length,1);
    const p=rows[0];
    assert.equal(p.type,"payment");assert.equal(p.from,source);assert.equal(p.to,destination);
    assert.equal(p.asset_code,"USDC");assert.equal(p.asset_issuer,USDC_TESTNET_ISSUER);assert.equal(p.amount,"2.0000000");
    assert.equal(p.transaction_hash,e.hash);assert.equal(p.transaction_successful,true);
    console.log(JSON.stringify({...e,network:Networks.TESTNET,source,destination,asset:"USDC",issuer:p.asset_issuer,amount:p.amount,ledgerResult:"verified",mobileMoney:"simulated in recorded local evidence only; no real payout verified"},null,2));
  }
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Read-only recheck failed");process.exitCode=1;});
