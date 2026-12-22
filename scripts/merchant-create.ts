import { provisionMerchant } from "../src/merchantAuth.ts";
import { requireSecrets } from "../src/config.ts";

const email=process.env.STALLPAY_PROVISION_EMAIL??"";
const password=process.env.STALLPAY_PROVISION_PASSWORD??"";
const legacy=process.argv.includes("--legacy");
const importKeys=legacy||process.argv.includes("--import-testnet-keys");
let keys: {merchantSecret:string,buyerSecret:string,anchorSecret:string}|undefined;
if(importKeys){
  const secrets=requireSecrets();
  const anchorSecret=process.env.ANCHOR_SECRET;
  if(!anchorSecret)throw new Error("Set disposable ANCHOR_SECRET.");
  keys={...secrets,anchorSecret};
}
const result=await provisionMerchant({email,password,legacy,keys});
console.log(JSON.stringify(result,null,2));
