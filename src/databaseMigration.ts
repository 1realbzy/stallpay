import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { importDomains } from "./database.ts";
import { encodeStore, emptyStore } from "./store.ts";
import { encodeProofs } from "./proofs.ts";
import { encodeMockAnchor, type MockAnchorState } from "./mockAnchor.ts";
import { isMuxedAddress, parseMuxedAddress } from "./muxed.ts";
import { normalizePolicy } from "./agentPolicy.ts";
import type { StoreData, ProofRecord } from "./types.ts";

function plainObject(value:unknown):Record<string,unknown> {
  if(!value || typeof value!=="object" || Array.isArray(value)) throw new Error("Legacy JSON root must be an object.");
  return value as Record<string,unknown>;
}
function checkArray(value:unknown,field:string):void {
  if(value!==undefined && !Array.isArray(value))throw new Error("Legacy "+field+" must be an array.");
}
export async function migrateLegacyJson(source:string,merchant:string) {
  const files:Record<string,{sha256:string;byteCount:number}>={};
  async function readLegacy(name:string) {
    try {
      const bytes=await readFile(path.join(source,name));
      files[name]={sha256:createHash("sha256").update(bytes).digest("hex"),byteCount:bytes.length};
      return plainObject(JSON.parse(bytes.toString("utf8")));
    }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
  }
  // Source files are read and validated entirely before the atomic import.
  // Operator must stop legacy writers and confirm legacy wallet ownership.
  const legacy=await readLegacy("store.json");
  const proof=await readLegacy("proofs.json");
  const mock=await readLegacy("mock-anchor.json");
  if(!legacy && !proof && !mock)throw new Error("No legacy JSON files found.");
  if(legacy){
    for(const field of ["invoices","payments","proposals","decisions","cashouts","financialOperations","observedPayouts"])checkArray(legacy[field],field);
    if(legacy.cursor!==undefined && typeof legacy.cursor!=="string")throw new Error("Invalid legacy store cursor.");
  }
  if(proof){checkArray(proof.proofs,"proofs");if(proof.network!==undefined && proof.network!=="testnet")throw new Error("Only legacy Testnet proofs may be migrated.");}
  if(mock){checkArray(mock.transactions,"mock transactions");if(mock.tokens!==undefined)plainObject(mock.tokens);}
  const st={...emptyStore(),...legacy,policy:normalizePolicy(legacy?.policy as StoreData["policy"]|undefined)} as StoreData;
  const pr=(proof?.proofs ?? []) as ProofRecord[];
  const mo={transactions:[],tokens:{},cursor:"",...mock} as MockAnchorState;
  importDomains(merchant,[
    {domain:"store",...encodeStore(st)},
    {domain:"proofs",...encodeProofs(pr)},
    {domain:"mock",...encodeMockAnchor(mo)},
  ],wallet=>{
    if(!wallet)return; // Reserved legacy CLI tenant; explicit operator attestation.
    const same=(address:unknown)=>typeof address==="string" && (address===wallet || (isMuxedAddress(address) && parseMuxedAddress(address).baseAccount===wallet));
    for(const invoice of st.invoices){
      let destination:string|null=null;
      try {destination=new URL(invoice.sep7).searchParams.get("destination");}catch{ /* fail closed */ }
      if(!same(destination))throw new Error("Legacy invoice belongs to a different or unknown wallet.");
      if(invoice.muxedAddress && !same(invoice.muxedAddress))throw new Error("Legacy muxed invoice belongs to a different wallet.");
    }
    for(const payment of st.payments)if(!same(payment.to))throw new Error("Legacy incoming payment belongs to a different wallet.");
    for(const payout of st.observedPayouts ?? [])if(!same(payout.from))throw new Error("Legacy payout belongs to a different wallet.");
    for(const cashout of st.cashouts ?? [])if(!same(cashout.account))throw new Error("Legacy withdrawal belongs to a different wallet.");
    for(const op of st.financialOperations ?? [])if(op.terms && !same(op.terms.source))throw new Error("Legacy authorization belongs to a different wallet.");
    for(const evidence of pr)if(!same(evidence.from) && !same(evidence.to))throw new Error("Legacy proof belongs to a different wallet.");
    for(const tx of mo.transactions)if(!same(tx.account))throw new Error("Legacy MOCK transaction belongs to a different wallet.");
    for(const token of Object.values(mo.tokens))if(!same(token.account))throw new Error("Legacy MOCK token belongs to a different wallet.");
  });
  return {merchant,files,counts:{invoices:st.invoices.length,payments:st.payments.length,operations:st.financialOperations?.length ?? 0,cashouts:st.cashouts?.length ?? 0,proofs:pr.length,mockTransactions:mo.transactions.length}};
}
