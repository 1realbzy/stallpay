import { AsyncLocalStorage } from "node:async_hooks";

export const LEGACY_MERCHANT_ID = "local-demo";
export type MerchantContext = {
  id: string;
  merchantSecret: string;
  buyerSecret: string;
  anchorSecret: string;
  sessionId?: string;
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
export function approvalIdentity(): { merchantId: string; actor: "authenticated-merchant" | "local-cli"; sessionId?: string } {
  const active = merchantContext();
  if (active && !active.sessionId) throw new Error("Only an authenticated merchant can authorize a transaction.");
  active?.assertSessionActive?.();
  return active ? { merchantId: active.id, actor: "authenticated-merchant", sessionId: active.sessionId } :
    { merchantId: LEGACY_MERCHANT_ID, actor: "local-cli" };
}
