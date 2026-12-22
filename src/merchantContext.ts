import { isFreshMfa, type Permission, type StaffRole } from "./rbac.ts";
import { AsyncLocalStorage } from "node:async_hooks";

export const LEGACY_MERCHANT_ID = "local-demo";
export type MerchantContext = {
  id: string;
  merchantSecret: string;
  merchantPublicKey?: string;
  externalWallet?: boolean;
  multiStaff?: boolean;
  buyerSecret: string;
  anchorSecret: string;
  sessionId?: string;
  principalId?: string;
  role?: StaffRole;
  permissions?: readonly Permission[];
  mfaAt?: number;
  requiredPermission?: Permission | "session";
  origin?: string;
  assertSessionActive?: ()=>void;
};
const context = new AsyncLocalStorage<MerchantContext>();
export function runWithMerchant<T>(merchant: MerchantContext, callback: () => T): T {
  if (!/^(?:local-demo|[0-9a-f-]{36})$/.test(merchant.id)) throw new Error("Invalid merchant identity.");
  return context.run(Object.freeze({ ...merchant }), callback);
}
export function merchantContext(): MerchantContext | undefined { return context.getStore(); }
export function currentMerchantId(): string { return context.getStore()?.id ?? LEGACY_MERCHANT_ID; }
export function canApproveFinancial():boolean {
  const active=merchantContext();
  return !active || !!active.sessionId && !!active.principalId && !!active.permissions?.includes("financial.approve") && isFreshMfa(active.mfaAt);
}
export function approvalIdentity(): { merchantId: string; actor: "authenticated-merchant" | "local-cli"; sessionId?: string; principalId?:string; principalRole?:StaffRole; mfaAt?:number } {
  const active = merchantContext();
  if (active && (!canApproveFinancial() || active.requiredPermission!=="financial.approve")) throw new Error("Only an authenticated merchant with financial approval permission and fresh MFA can authorize a transaction.");
  active?.assertSessionActive?.();
  return active ? { merchantId: active.id, actor: "authenticated-merchant", sessionId: active.sessionId, principalId:active.principalId, principalRole:active.role, mfaAt:active.mfaAt } :
    { merchantId: LEGACY_MERCHANT_ID, actor: "local-cli" };
}

export function preparationIdentity(){const ctx=merchantContext();return {actor:ctx?.principalId?"staff":ctx?"system":"local-cli",merchantId:currentMerchantId(),principalId:ctx?.principalId,sessionId:ctx?.sessionId,separate:!!(ctx?.externalWallet||ctx?.multiStaff)};}
