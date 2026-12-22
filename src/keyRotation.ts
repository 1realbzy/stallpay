import type { DatabaseSync } from "node:sqlite";
import { appendFinancialDomainAudit, appendMerchantAudit, verifyAuditIntegrity } from "./auditIntegrity.ts";
import { Keypair } from "@stellar/stellar-sdk";
import { withImmediateTransaction } from "./database.ts";
import { assertCurrentKeyVersion, ciphertextVersion, configuredKeyVersion, decryptSecret, keyRotationContext, verifyActiveWallets } from "./keyring.ts";

type Counts={wallets:number;providerCredentials:number;mfaSecrets:number;merchants:number};
function tableExists(conn:DatabaseSync,name:string):boolean{return !!conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);}
type WalletRow={id:string;merchant_key:string;buyer_key:string;anchor_key:string;merchant_public:string;buyer_public:string;anchor_public:string};
type PrincipalRow={id:string;merchant_id:string;totp_secret:string};
type ProviderRow={merchant_id:string;record_id:string;payload:string};
type SecretField={value:string;tenant:string;slot:string;target:string;write:(value:string)=>void};
const PROVIDER_PREFIX="sealed:v1:";

function visitSecrets(conn:DatabaseSync,visit:(field:SecretField)=>void):{counts:Counts;changedDomains:Set<string>;merchantIds:string[]} {
  if(!tableExists(conn,"merchant_accounts"))throw new Error("Merchant schema unavailable.");
  const rows=conn.prepare("SELECT id,merchant_key,buyer_key,anchor_key,merchant_public,buyer_public,anchor_public FROM merchant_accounts ORDER BY id").all() as unknown as WalletRow[];
  const merchantIds=rows.map(r=>r.id), merchants=new Set(merchantIds);
  const counts={wallets:0,providerCredentials:0,mfaSecrets:0,merchants:rows.length};
  const changedDomains=new Set<string>();
  for(const row of rows) {
    for(const slot of ["merchant","buyer","anchor"] as const){
      const column=slot+"_key" as "merchant_key"|"buyer_key"|"anchor_key";
      if(slot==="merchant"&&row.merchant_key==="external:v1"){Keypair.fromPublicKey(row.merchant_public);continue;}
      const pub=slot+"_public" as "merchant_public"|"buyer_public"|"anchor_public";
      visit({value:row[column],tenant:row.id,slot,target:row[pub],write:value=>{
        // column is a fixed internal role, never supplied by a client.
        const result=conn.prepare(`UPDATE merchant_accounts SET ${column}=? WHERE id=?`).run(value,row.id);
        if(result.changes!==1)throw new Error("Wallet record changed during key operation.");
      }});
      counts.wallets++;
    }
  }
  if(tableExists(conn,"merchant_principals")){
    const principals=conn.prepare("SELECT id,merchant_id,totp_secret FROM merchant_principals WHERE totp_secret IS NOT NULL ORDER BY id").all() as unknown as PrincipalRow[];
    for(const principal of principals){
      if(!merchants.has(principal.merchant_id))throw new Error("Orphaned MFA secret; key rotation refused.");
      visit({value:principal.totp_secret,tenant:principal.merchant_id,slot:`mfa:${principal.id}`,target:"",write:value=>{
        const result=conn.prepare("UPDATE merchant_principals SET totp_secret=? WHERE id=? AND merchant_id=?").run(value,principal.id,principal.merchant_id);
        if(result.changes!==1)throw new Error("Principal record changed during key operation.");
      }});
      counts.mfaSecrets++;
    }
  }
  const cashouts=conn.prepare("SELECT merchant_id,record_id,payload FROM merchant_records WHERE domain='store' AND kind='cashouts' ORDER BY merchant_id,record_id").all() as unknown as ProviderRow[];
  for(const row of cashouts){
    if(!merchants.has(row.merchant_id))continue; // Unenrolled disposable CLI data is not merchant custody.
    let payload:Record<string,unknown>;
    try{payload=JSON.parse(row.payload);}catch{throw new Error("Invalid stored withdrawal record.");}
    if(!payload||typeof payload!=="object"||typeof payload.id!=="string"||payload.id!==row.record_id)throw new Error("Invalid stored withdrawal identity.");
    const operation=typeof payload.operationId==="string"?payload.operationId:payload.id;
    for(const [field,slot] of [["token","token"],["interactiveUrl","interactive"]] as const){
      const value=payload[field];
      // Raw legacy credentials must be reconciled by the operator. Never
      // silently reinterpret them as valid encrypted merchant credentials.
      if(typeof value!=="string"||!value.startsWith(PROVIDER_PREFIX))throw new Error("Legacy plaintext provider credential requires explicit reconciliation before rotation.");
      visit({value:value.slice(PROVIDER_PREFIX.length),tenant:row.merchant_id,slot:`provider:${operation}:${slot}`,target:"",write:encrypted=>{
        payload[field]=PROVIDER_PREFIX+encrypted;
        changedDomains.add(row.merchant_id);
      }});
      counts.providerCredentials++;
    }
    if(changedDomains.has(row.merchant_id)) {
      const updated=JSON.stringify(payload);
      // Verification visitor does not change the payload, and skips writes.
      if(updated!==row.payload){
        const result=conn.prepare("UPDATE merchant_records SET payload=? WHERE merchant_id=? AND domain='store' AND kind='cashouts' AND record_id=?")
         .run(updated,row.merchant_id,row.record_id);
        if(result.changes!==1)throw new Error("Withdrawal record changed during key operation.");
      }
    }
  }
  return {counts,changedDomains,merchantIds};
}

export function verifyKeyInventory(conn:DatabaseSync):Counts {
  assertCurrentKeyVersion(conn);
  const version=configuredKeyVersion();
  verifyActiveWallets(conn);
  return visitSecrets(conn,field=>{
    if(ciphertextVersion(field.value)!==version)throw new Error("Stored secret uses unexpected encryption version.");
    const plain=decryptSecret(field.value,field.tenant,field.slot);
    if(field.target){
      let actual:string;try{actual=Keypair.fromSecret(plain).publicKey();}catch{throw new Error("Wallet key verification failed.");}
      if(actual!==field.target)throw new Error("Wallet key verification failed.");
    }
  }).counts;
}

// Explicit offline operator action. All wallet, provider and MFA secret
// mutations, session revocation, audit and active-key switch are atomic.
export function rotateEncryptionKeys(conn:DatabaseSync,to:string):Counts {
  return withImmediateTransaction(conn,()=>{
    if(conn.prepare("SELECT 1 FROM stallpay_recovery_state WHERE singleton=1 AND cleared_at IS NULL").get())
      throw new Error("Restored database requires ledger/provider reconciliation before rotation.");
    verifyAuditIntegrity(conn);
    const rotation=keyRotationContext(conn,to);
    const {counts,changedDomains,merchantIds}=visitSecrets(conn,field=>field.write(rotation.reencrypt(field.value,field.tenant,field.slot)));
    for(const merchantId of changedDomains){
      const updated=conn.prepare("UPDATE merchant_domains SET revision=revision+1 WHERE merchant_id=? AND domain='store'").run(merchantId);
      if(updated.changes!==1)throw new Error("Missing financial domain during key rotation.");
      appendFinancialDomainAudit(conn,merchantId,"store");
    }
    if(tableExists(conn,"merchant_sessions"))conn.prepare("UPDATE merchant_sessions SET revoked_at=COALESCE(revoked_at,?) WHERE revoked_at IS NULL").run(Date.now());
    rotation.finish();
    for(const merchantId of merchantIds.length?merchantIds:[null]) appendMerchantAudit(conn,{merchantId,action:"keys.rotate",outcome:`success:${rotation.from}->${rotation.to}`});
    verifyAuditIntegrity(conn);
    return counts;
  });
}
