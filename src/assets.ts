import { Asset } from "@stellar/stellar-sdk";

// Invoices can be priced in native XLM or in Circle's testnet USDC.
export type InvoiceAsset = "XLM" | "USDC";

// Circle's USDC issuer on Stellar Testnet, from
// https://developers.circle.com/stablecoins/usdc-contract-addresses
// Testnet USDC has no real value. Mainnet uses a different issuer.
export const USDC_CODE = "USDC";
export const USDC_TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export const INVOICE_ASSETS: InvoiceAsset[] = ["XLM", "USDC"];

export function parseInvoiceAsset(value: unknown): InvoiceAsset {
  if (value == null || value === "") return "XLM";
  const upper = String(value).trim().toUpperCase();
  if (upper === "XLM" || upper === "NATIVE") return "XLM";
  if (upper === "USDC") return "USDC";
  throw new Error(`Unsupported asset "${String(value)}". Use XLM or USDC.`);
}

// The key StallPay uses for payments: "XLM" for native, "CODE:ISSUER" otherwise.
// This is the same format mapPayment() builds from Horizon records.
export function assetKey(asset: InvoiceAsset): string {
  return asset === "XLM" ? "XLM" : `${USDC_CODE}:${USDC_TESTNET_ISSUER}`;
}

// Short label for messages and the UI: "XLM", "USDC", or the raw code for anything else.
export function assetLabel(key: string | null | undefined): string {
  if (!key || key === "XLM" || key === "native") return "XLM";
  if (key === "USDC" || key === assetKey("USDC")) return "USDC";
  const [code, issuer] = key.split(":");
  return issuer ? `${code} (${issuer.slice(0, 4)}…${issuer.slice(-4)})` : code;
}

export function stellarAsset(asset: InvoiceAsset): Asset {
  return asset === "XLM" ? Asset.native() : new Asset(USDC_CODE, USDC_TESTNET_ISSUER);
}

export function sep7AssetParams(asset: InvoiceAsset): { assetCode?: string; assetIssuer?: string } {
  return asset === "XLM" ? {} : { assetCode: USDC_CODE, assetIssuer: USDC_TESTNET_ISSUER };
}
