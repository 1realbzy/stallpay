import { administerMerchant } from "../src/merchantAuth.ts";
const action=process.argv[2];
if(action!=="disable" && action!=="enable" && action!=="revoke-sessions" && action!=="reset-password")throw new Error("Use disable, enable, revoke-sessions, or reset-password.");
await administerMerchant(process.env.STALLPAY_PROVISION_EMAIL??"",action,process.env.STALLPAY_PROVISION_PASSWORD);
console.log("Merchant lifecycle action completed.");
