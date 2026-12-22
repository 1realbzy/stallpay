// Explicitly opt-in live TESTNET check, never run in ordinary npm test.
// The HTTP app must use a disposable EXTERNAL merchant wallet (public address only).
// Different authenticated maker and approver principals supply independent MFA codes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync,lstatSync } from "node:fs";
import { totpCode } from "../src/mfa.ts";
import { Keypair, Networks, Transaction, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";
import { horizon, loadBalances } from "../src/stellar.ts";

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Session = {merchantId:string;principalId:string;merchantPublicKey:string;role:string;permissions:string[];csrfToken:string;externalWallet:boolean};
type View = {
  id: string; anchorTxId: string; mock: boolean; account: string; status: string;
  interactiveUrl: string; memoCheck: { ok: boolean } | null;
  approval: { revision: string; expiresAt: string; state: string; released: boolean } | null;
  paymentPlan: { xdr: string | null; destination: string; amount: string; memo: string; memoType: string } | null;
  transaction: { external_transaction_id?: string } | null;
  history: unknown[];
};

async function main() {
  assert(process.argv.includes("--approve-test-transaction"), "Explicit external-wallet Testnet withdrawal approval required.");
  const base = new URL(process.env.STALLPAY_TESTNET_HTTP_BASE ?? "http://127.0.0.1:3000");
  assert(base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname) &&
    base.pathname === "/" && !base.username && !base.password && !base.search && !base.hash, "Loopback HTTP only.");
  const email = process.env.STALLPAY_MAKER_EMAIL;
  const password = process.env.STALLPAY_MAKER_PASSWORD;
  const otp = process.env.STALLPAY_MAKER_OTP;
  const approverEmail=process.env.STALLPAY_APPROVER_EMAIL, approverPassword=process.env.STALLPAY_APPROVER_PASSWORD;
  const approverOtp=()=>{
    const file=process.env.STALLPAY_APPROVER_MFA_FILE;
    if(!file)return process.env.STALLPAY_APPROVER_OTP;
    const stat=lstatSync(file);assert(stat.isFile()&&!stat.isSymbolicLink()&&(process.platform==="win32"||(stat.mode&0o077)===0),"Private disposable MFA file required.");
    return totpCode(JSON.parse(readFileSync(file,"utf8")).secret);
  };
  const key = process.env.MERCHANT_SECRET;
  const anchorKey = process.env.ANCHOR_SECRET;
  assert(email && password && key && anchorKey && approverEmail && approverPassword && email!==approverEmail, "Disposable merchant credentials and keys required.");
  assert(otp && /^\d{6}$/.test(otp), "Fresh six-digit operator MFA code required via private STALLPAY_PILOT_OTP.");
  const merchant = Keypair.fromSecret(key), anchor = Keypair.fromSecret(anchorKey);
  assert.notEqual(merchant.publicKey(), anchor.publicKey());
  let cookie = "", csrf = "";
  const request = async <T>(pathname:string, method="GET", body?:unknown, extra:Record<string,string>={}) => {
    const url = new URL(pathname, base);
    assert.equal(url.origin, base.origin);
    const response = await fetch(url, {method, redirect:"error", headers:{
      ...(cookie ? {cookie} : {}), ...(csrf ? {"x-csrf-token":csrf} : {}),
      ...(method !== "GET" ? {"content-type":"application/json",origin:base.origin} : {}), ...extra
    }, ...(body !== undefined ? {body:JSON.stringify(body)} : {})});
    if (!response.ok) throw new Error(`${method} ${url.pathname} returned HTTP ${response.status}`);
    return {data:await response.json() as T, cookie:response.headers.get("set-cookie")};
  };
  assert.equal((await request<{network:string}>("/api/health")).data.network,"testnet");
  const loggedIn = await request<Session>("/api/auth/login","POST",{email,password,otp});
  assert(loggedIn.cookie && loggedIn.data.csrfToken);
  cookie=loggedIn.cookie.split(";")[0];
  csrf=loggedIn.data.csrfToken;
  let submittedHash: string | undefined;
  try {
    assert.equal(loggedIn.data.merchantPublicKey,merchant.publicKey());
    const signedIn=await request<Session>("/api/auth/session");
    assert.equal(signedIn.data.merchantId,loggedIn.data.merchantId);
    assert.equal(signedIn.data.merchantPublicKey,merchant.publicKey());
    assert(signedIn.data.principalId && signedIn.data.principalId===loggedIn.data.principalId, "Server-resolved staff principal must match the signed-in session.");
    assert.equal(signedIn.data.externalWallet,true,"External-wallet server identity required.");
    assert.equal(signedIn.data.role,"clerk","Use separate clerk maker and approver identities.");
    for(const permission of ["withdrawal.prepare","reconcile.run"])assert(signedIn.data.permissions?.includes(permission),"Required maker permission absent.");
    assert(!signedIn.data.permissions.includes("financial.approve"));
    const rootResponse=await fetch("https://horizon-testnet.stellar.org/",{redirect:"error",signal:AbortSignal.timeout(20000)});
    assert(rootResponse.ok,"Official Horizon Testnet unavailable.");
    const root=await rootResponse.json() as {network_passphrase:string};
    assert.equal(root.network_passphrase, Networks.TESTNET);
    const balanceBefore = await loadBalances(merchant.publicKey());
    const anchorBefore = await loadBalances(anchor.publicKey());
    assert(balanceBefore.hasUsdcTrustline && Number(balanceBefore.usdc) >= 2 && anchorBefore.hasUsdcTrustline, "Canonical Testnet USDC unavailable. Do not submit.");
    const challenge=(await request<{challengeXdr:string;challengeBinding:string}>("/api/cashouts/challenge","POST",{anchor:"mock"})).data;
    const checked=WebAuth.readChallengeTx(challenge.challengeXdr,anchor.publicKey(),Networks.TESTNET,base.host,base.host);
    assert.equal(checked.clientAccountID,merchant.publicKey());
    const authTx=TransactionBuilder.fromXDR(challenge.challengeXdr,Networks.TESTNET);
    authTx.sign(merchant);
    const started = await request<{cashout:View}>("/api/cashouts","POST",{anchor:"mock",amount:"2",signedChallenge:authTx.toXDR(),challengeBinding:challenge.challengeBinding},{"Idempotency-Key":randomUUID()});
    let view = started.data.cashout;
    const replayedChallenge=await fetch(new URL("/api/cashouts",base),{method:"POST",headers:{cookie,"x-csrf-token":csrf,"content-type":"application/json",origin:base.origin,"Idempotency-Key":randomUUID()},body:JSON.stringify({anchor:"mock",amount:"2",signedChallenge:authTx.toXDR(),challengeBinding:challenge.challengeBinding})});
    assert(replayedChallenge.status>=400&&replayedChallenge.status<500,"Consumed SEP10 challenge must reject replay with a new idempotency key.");
    assert(view.mock && view.account===merchant.publicKey() && view.status==="incomplete");
    console.log("Created mock cashout",view.id,"anchor transaction",view.anchorTxId);
    await request("/mock-anchor/sep24/webapp/submit","POST",{id:view.anchorTxId,amount:"2",momoNetwork:"MTN MoMo",momoNumber:"0240000000"});
    async function refresh() {
      return (await request<{cashout:View}>(`/api/cashouts/${view.id}/refresh`,"POST",{})).data.cashout;
    }
    for(let i=0;i<12&&view.status!=="pending_user_transfer_start";i++){view=await refresh(); if(view.status!=="pending_user_transfer_start") await wait(1000);}
    assert.equal(view.status,"pending_user_transfer_start");
    assert(view.approval && view.paymentPlan);
    assert.equal(view.approval.released,false);
    assert.equal(view.paymentPlan.xdr,null);
    assert.equal(view.paymentPlan.destination,anchor.publicKey());
    assert.equal(view.paymentPlan.amount,"2");
    const reviewedPlan = view.paymentPlan, revision = view.approval.revision;
    const refused=await fetch(new URL(`/api/cashouts/${view.id}/approve`,base),{method:"POST",headers:{cookie,"x-csrf-token":csrf,"content-type":"application/json",origin:base.origin},body:JSON.stringify({revision})});
    assert.equal(refused.status,403,"Maker must be refused finance approval.");
    await request("/api/auth/logout","POST",{});
    cookie="";csrf="";
    const freshOtp=approverOtp();assert(freshOtp&&/^\d{6}$/.test(freshOtp),"Fresh separate approver MFA required.");
    const checkedApprover=await request<Session>("/api/auth/login","POST",{email:approverEmail,password:approverPassword,otp:freshOtp});
    assert(checkedApprover.cookie&&checkedApprover.data.csrfToken);cookie=checkedApprover.cookie.split(";")[0];csrf=checkedApprover.data.csrfToken;
    const approver=(await request<Session>("/api/auth/session")).data;
    assert.equal(approver.merchantId,signedIn.data.merchantId);assert.equal(approver.merchantPublicKey,merchant.publicKey());
    assert.equal(approver.externalWallet,true);assert.equal(approver.role,"approver");assert.notEqual(approver.principalId,signedIn.data.principalId);
    assert(approver.permissions.includes("financial.approve")&&approver.permissions.includes("reconcile.run")&&!approver.permissions.includes("withdrawal.prepare"));
    view=(await request<{cashout:View}>(`/api/cashouts/${view.id}/approve`,"POST",{revision})).data.cashout;
    assert(view.approval?.released && view.approval.revision===revision && view.paymentPlan?.xdr);
    const replayedApproval=await fetch(new URL(`/api/cashouts/${view.id}/approve`,base),{method:"POST",headers:{cookie,"x-csrf-token":csrf,"content-type":"application/json",origin:base.origin},body:JSON.stringify({revision})});
    assert(replayedApproval.status>=400&&replayedApproval.status<500,"Consumed approval revision must reject replay before signing.");

    const tx=TransactionBuilder.fromXDR(view.paymentPlan.xdr,Networks.TESTNET);
    assert(tx instanceof Transaction);
    assert.equal(tx.signatures.length,0); assert.equal(tx.source,merchant.publicKey()); assert.equal(tx.operations.length,1);
    const op=tx.operations[0];
    assert.equal(op.type,"payment");
    if(op.type!=="payment")throw new Error("Invalid payment operation");
    assert.equal(op.destination,reviewedPlan.destination);assert.equal(op.amount,"2.0000000");
    assert.equal(op.asset.getCode(),"USDC");assert.equal(op.asset.getIssuer(),USDC_TESTNET_ISSUER);
    assert.equal(tx.memo.type,reviewedPlan.memoType);assert.equal(tx.memo.value?.toString(),reviewedPlan.memo);
    const expected=tx.hash().toString("hex");
    await wait(1200);
    tx.sign(merchant); assert.equal(tx.hash().toString("hex"),expected);
    // Exactly one submission. A timeout must NEVER prompt a resubmission.
    console.log("Submitting exact approved Testnet hash",expected);
    submittedHash=expected;
    const result=await horizon().submitTransaction(tx);
    assert.equal(result.hash,expected);
    const observed=await horizon().transactions().transaction(expected).call();
    const operations=await horizon().operations().forTransaction(expected).call();
    assert.equal(observed.hash,expected);assert.equal(observed.successful,true);assert.equal(observed.source_account,merchant.publicKey());
    assert.equal(observed.memo_type,reviewedPlan.memoType);assert.equal(observed.memo,reviewedPlan.memo);
    assert.equal(operations.records.length,1);
    const pay=operations.records[0];
    assert.equal(pay.type,"payment");
    if(pay.type!=="payment") throw new Error("Unexpected ledger operation");
    assert.equal(pay.from,merchant.publicKey());assert.equal(pay.to,anchor.publicKey());
    assert.equal(pay.amount,"2.0000000");assert.equal(pay.asset_code,"USDC");assert.equal(pay.asset_issuer,USDC_TESTNET_ISSUER);
    for(let i=0;i<20&&view.status!=="completed";i++){await wait(1200);view=await refresh();}
    assert.equal(view.status,"completed");assert.equal(view.memoCheck?.ok,true);assert(view.transaction?.external_transaction_id?.startsWith("MOCK-MOMO-"));
    const balanceAfter=await loadBalances(merchant.publicKey()), anchorAfter=await loadBalances(anchor.publicKey());
    console.log(JSON.stringify({network:"Stellar Testnet (no real funds)",scope:"authenticated merchant actual canonical USDC ledger + simulated mock MoMo settlement",merchantId:loggedIn.data.merchantId,makerPrincipalId:signedIn.data.principalId,approverPrincipalId:approver.principalId,makerRole:signedIn.data.role,approverRole:approver.role,challengeReplayDenied:replayedChallenge.status,makerApprovalDenied:refused.status,approvalReplayDenied:replayedApproval.status,cashoutId:view.id,anchorTxId:view.anchorTxId,revision,expectedHash:expected,observedHash:observed.hash,ledgerClosedAt:observed.created_at,successful:observed.successful,source:pay.from,destination:pay.to,asset:pay.asset_code,issuer:pay.asset_issuer,amount:pay.amount,memo:observed.memo,merchantUsdcBefore:balanceBefore.usdc,merchantUsdcAfter:balanceAfter.usdc,anchorUsdcBefore:anchorBefore.usdc,anchorUsdcAfter:anchorAfter.usdc,appStatus:view.status,ledgerVerified:view.memoCheck.ok,simulatedPayoutReference:view.transaction?.external_transaction_id,history:view.history},null,2));
  } catch(error) {
    if(submittedHash) console.error("A Testnet submission was attempted for hash",submittedHash,"; reconcile that hash before taking another action.");
    throw error;
  } finally {
    await request("/api/auth/logout","POST",{}).catch(()=>undefined);
  }
}
main().catch(error=>{console.error(error instanceof Error?error.message:"Testnet check failed");process.exitCode=1;});
