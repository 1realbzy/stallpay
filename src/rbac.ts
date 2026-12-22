/** Tenant roles are permission ceilings, never permissions supplied by HTTP. */
export const PERMISSIONS=["ledger.read","invoice.write","withdrawal.prepare","financial.approve","reconcile.run","agent.manage","testnet.sponsor","proof.export","staff.manage"] as const;
export type Permission=typeof PERMISSIONS[number];
export const ROLES=["owner","manager","clerk","approver","viewer"] as const;
export type StaffRole=typeof ROLES[number];
const ceilings:Record<StaffRole,readonly Permission[]>={
 owner:PERMISSIONS,
 manager:["ledger.read","invoice.write","withdrawal.prepare","reconcile.run","agent.manage","proof.export"],
 clerk:["ledger.read","invoice.write","withdrawal.prepare","reconcile.run"],
 approver:["ledger.read","financial.approve","reconcile.run","proof.export"],
 viewer:["ledger.read"],
};
export function isRole(role:unknown):role is StaffRole{return typeof role==="string"&&(ROLES as readonly string[]).includes(role);}
export function rolePermissions(role:StaffRole, requested?:unknown):Permission[]{
 if(!isRole(role))throw new Error("Unknown staff role.");
 const defaults=[...ceilings[role]];
 if(requested===undefined)return defaults;
 if(!Array.isArray(requested)||requested.some(p=>typeof p!=="string"||!(defaults as string[]).includes(p)))throw new Error("Permission exceeds the role ceiling.");
 const selected=[...new Set(requested)] as Permission[];
 if(role==="owner"&&(selected.length!==defaults.length||defaults.some(p=>!selected.includes(p))))throw new Error("The owner permissions cannot be reduced.");
 return selected;
}
export function storedPermissions(role:unknown,encoded:unknown):Permission[]{
 if(!isRole(role)||typeof encoded!=="string")throw new Error("Invalid stored staff permissions.");
 return rolePermissions(role,JSON.parse(encoded));
}
export const APPROVAL_MFA_MAX_AGE_MS=10*60_000;
export function isFreshMfa(at:unknown,now=Date.now()):at is number{
 return typeof at==="number"&&Number.isSafeInteger(at)&&at<=now&&now-at<APPROVAL_MFA_MAX_AGE_MS;
}
// Exact route/method map. New private endpoints are denied until explicitly
// assigned a permission; no role is granted unknown endpoint access.
export function routePermission(method:string,path:string):Permission|"session"|undefined{
 const m=method==="HEAD"?"GET":method;
 if((m==="GET"&&path==="/api/auth/session")||(m==="POST"&&path==="/api/auth/logout"))return "session";
 if(m==="GET"&&["/api/dashboard","/api/cashouts","/api/proofs"].includes(path))return "ledger.read";
 if(m==="GET"&&/^\/api\/invoices\/[^/]+$/.test(path))return "ledger.read";
 if(m==="GET"&&path==="/api/staff")return "staff.manage";
 if(m==="POST"&&["/api/parse","/api/invoices"].includes(path))return "invoice.write";
 if(m==="POST"&&["/api/cashouts","/api/cashouts/challenge"].includes(path))return "withdrawal.prepare";
 if(m==="GET"&&["/mock-anchor/auth","/mock-anchor/sep24/info","/mock-anchor/sep24/transaction","/mock-anchor/sep24/webapp"].includes(path))return "withdrawal.prepare";
 if(m==="POST"&&["/mock-anchor/auth","/mock-anchor/sep24/transactions/withdraw/interactive","/mock-anchor/sep24/webapp/submit"].includes(path))return "withdrawal.prepare";
 if(m==="POST"&&(/^\/api\/cashouts\/[^/]+\/approve$/.test(path)||/^\/api\/agent\/proposals\/[^/]+\/approve$/.test(path)))return "financial.approve";
 if(m==="POST"&&(/^\/api\/cashouts\/[^/]+\/refresh$/.test(path)||path==="/api/sync"))return "reconcile.run";
 if(m==="POST"&&(["/api/agent/run","/api/agent/policy"].includes(path)||/^\/api\/agent\/proposals\/[^/]+\/reject$/.test(path)))return "agent.manage";
 if(m==="POST"&&["/api/demo-pay","/api/fee-bump"].includes(path))return "testnet.sponsor";
 return undefined;
}
