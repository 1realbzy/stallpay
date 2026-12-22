import { administerMerchant, configureStaff, enrollPrincipalMfa, provisionStaff } from "../src/merchantAuth.ts";
import { isRole, type Permission } from "../src/rbac.ts";
const action=process.argv[2];
const email=process.env.STALLPAY_PROVISION_EMAIL??"";
const password=process.env.STALLPAY_PROVISION_PASSWORD;
const role=process.env.STALLPAY_STAFF_ROLE;
const permissions=process.env.STALLPAY_STAFF_PERMISSIONS===undefined?undefined:process.env.STALLPAY_STAFF_PERMISSIONS.split(",").filter(Boolean) as Permission[];
switch(action){
 case "create-staff":
  if(!isRole(role)||role==="owner")throw new Error("Set STALLPAY_STAFF_ROLE to manager, clerk, approver or viewer.");
  console.log(JSON.stringify(await provisionStaff({merchantId:process.env.STALLPAY_MERCHANT_ID??"",email,password:password??"",role,permissions}),null,2));
  break;
 case "configure-staff":
  if(!isRole(role)||role==="owner")throw new Error("Set STALLPAY_STAFF_ROLE to a non-owner role.");
  configureStaff({email,role,permissions});
  console.log("Staff permissions updated; prior sessions revoked.");break;
 case "enroll-mfa":
  // Only an authorized operator on the local protected terminal may enroll.
  // Never pipe this sensitive, one-time output into logs, chat or evidence.
  console.log(JSON.stringify(enrollPrincipalMfa({email,recoveryCode:process.env.STALLPAY_RECOVERY_CODE}),null,2));break;
 case "disable":case "enable":case "revoke-sessions":case "reset-password":
  await administerMerchant(email,action,password);console.log("Principal lifecycle action completed.");break;
 default:throw new Error("Use create-staff, configure-staff, enroll-mfa, disable, enable, revoke-sessions or reset-password.");
}
