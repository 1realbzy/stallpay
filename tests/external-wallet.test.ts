import assert from "node:assert/strict";
import {test} from "node:test";
import {randomBytes} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {Keypair,Networks,TransactionBuilder} from "@stellar/stellar-sdk";
test("external wallet provisions public-only and binds local SEP-10 challenge to staff session",async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),"external-wallet-"));
 process.env.STALLPAY_DATA_DIR=dir;process.env.STALLPAY_AUDIT_KEY=randomBytes(32).toString("base64");process.env.STALLPAY_MASTER_KEY=randomBytes(32).toString("base64");
 try{
  const {provisionMerchant,listMerchantContexts}=await import("../src/merchantAuth.ts");
  const {openDatabase}=await import("../src/database.ts");
  const {runWithMerchant}=await import("../src/merchantContext.ts");
  const {merchantKeypair,buyerKeypair}=await import("../src/stellar.ts");
  const {withdrawalChallenge,startCashout}=await import("../src/cashout.ts");
  const {release}=await import("../src/financial.ts");
  const wallet=Keypair.random();
  const merchant=await provisionMerchant({email:"external@fixture.invalid",password:"synthetic-test-password",merchantPublicKey:wallet.publicKey()});
  const db=openDatabase();try{const row=db.prepare("SELECT merchant_key,merchant_public FROM merchant_accounts WHERE id=?").get(merchant.id);assert.equal(row?.merchant_key,"external:v1");assert.equal(row?.merchant_public,wallet.publicKey());assert.ok(!JSON.stringify(row).includes(wallet.secret()));}finally{db.close();}
  const ctx=listMerchantContexts().find(m=>m.id===merchant.id)!;assert.equal(ctx.merchantSecret,"");assert.equal(ctx.externalWallet,true);
  const prep={...ctx,principalId:"maker",sessionId:"session-maker",requiredPermission:"withdrawal.prepare" as const};
  await runWithMerchant(prep,async()=>{
   assert.equal(merchantKeypair().canSign(),false);assert.throws(()=>buyerKeypair(),/disabled/);
   const c=await withdrawalChallenge("mock");
   const signed=TransactionBuilder.fromXDR(c.challengeXdr,Networks.TESTNET);signed.sign(wallet);
   await assert.rejects(startCashout({anchor:"mock",amount:"2",idempotencyKey:"external-unsigned-fixture",signedChallenge:c.challengeXdr,challengeBinding:c.challengeBinding}),/sign|signature/i);
   await runWithMerchant({...prep,sessionId:"other-session"},()=>assert.rejects(startCashout({anchor:"mock",amount:"2",idempotencyKey:"external-cross-session",signedChallenge:signed.toXDR(),challengeBinding:c.challengeBinding}),/binding mismatch/));
  });
  const terms={source:wallet.publicKey(),recipient:ctx.merchantPublicKey!,amount:"2",asset:"USDC",memo:"x",memoType:"text",hash:"a",revision:"r",expiresAt:new Date(Date.now()+60000).toISOString()};
  const op:import("../src/financial.ts").FinancialOperation={id:"op",kind:"refund",state:"review",terms,history:[],preparation:{actor:"staff",merchantId:merchant.id,principalId:"maker",sessionId:"session-maker",separate:true}};
  const approver={...ctx,principalId:"maker",sessionId:"new-session",permissions:["financial.approve"] as const,requiredPermission:"financial.approve" as const,mfaAt:Date.now(),role:"owner" as const};
  assert.throws(()=>runWithMerchant(approver,()=>release(op,terms,"r")),/different authenticated/);
  runWithMerchant({...approver,principalId:"other"},()=>release(op,terms,"r"));
  assert.equal(op.authorization?.principalId,"other");
 }finally{await rm(dir,{recursive:true,force:true});}
});
