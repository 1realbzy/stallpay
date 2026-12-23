import { merchantContext } from "./merchantContext.ts";
import { Networks } from "@stellar/stellar-sdk";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_GHS_PER_USDC, DEFAULT_GHS_PER_XLM } from "./catalogue.ts";
import {
  DEFAULT_CLOUD_LLM_MODEL,
  DEFAULT_CLOUD_LLM_URL,
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_LOCAL_LLM_MODEL,
  clampLlmTimeoutMs,
  isLocalLlmUrl,
  normalizeChatCompletionsUrl,
} from "./llm.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

export const ROOT_DIR = root;

export const config = {
  horizonUrl: process.env.HORIZON_URL || "https://horizon-testnet.stellar.org",
  friendbotUrl: process.env.FRIENDBOT_URL || "https://friendbot.stellar.org",
  networkPassphrase: process.env.NETWORK_PASSPHRASE || Networks.TESTNET,
  merchantSecret: process.env.MERCHANT_SECRET || "",
  buyerSecret: process.env.BUYER_SECRET || "",
  ghsPerXlm: Number(process.env.GHS_PER_XLM || DEFAULT_GHS_PER_XLM),
  // When true, the invoice QR / main SEP-7 link pays the invoice's muxed M address.
  // Off by default because not every wallet can send to M addresses yet.
  sep7UseMuxed: process.env.SEP7_USE_MUXED === "true",
  // Highest per-operation fee (stroops) the merchant will pay when fee-bumping.
  feeBumpMaxBaseFee: Number(process.env.FEE_BUMP_MAX_BASE_FEE || 1000),
  ghsPerUsdc: Number(process.env.GHS_PER_USDC || DEFAULT_GHS_PER_USDC),
  port: Number(process.env.PORT || 3000),
  // Base URL the MOCK anchor uses for its SEP-10 domain and web form links.
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`,
  // MOCK anchor: delay before the simulated mobile money payout completes.
  mockAnchorPayoutDelayMs: Number(process.env.MOCK_ANCHOR_PAYOUT_DELAY_MS || 3000),
  pollMs: Number(process.env.POLL_MS || 4000),
  llmApiKey: process.env.STALLPAY_LLM_KEY || process.env.OPENAI_API_KEY || "",
  llmModel:
    process.env.OPENAI_MODEL ||
    (configuredLocalLlmUrl() ? DEFAULT_LOCAL_LLM_MODEL : DEFAULT_CLOUD_LLM_MODEL),
  llmApiUrl: process.env.OPENAI_API_URL || DEFAULT_CLOUD_LLM_URL,
  llmLocalOnly: process.env.STALLPAY_LLM_LOCAL_ONLY === "true",
  llmTimeoutMs: clampLlmTimeoutMs(Number(process.env.STALLPAY_LLM_TIMEOUT_MS || DEFAULT_LLM_TIMEOUT_MS)),
  agentChaseDelayMs: Number(process.env.AGENT_CHASE_DELAY_MS || 86_400_000),
  agentMaxChases: Number(process.env.AGENT_MAX_CHASES || 3),
  agentRequireMessageApproval: process.env.AGENT_REQUIRE_MESSAGE_APPROVAL !== "false",
};

export function assertTestnetConfiguration(settings: Pick<typeof config, "networkPassphrase" | "horizonUrl" | "friendbotUrl">): void {
  function official(value: string, origin: string): boolean {
    try {
      const url = new URL(value);
      return url.origin === origin && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
    } catch {
      return false;
    }
  }
  if (settings.networkPassphrase !== Networks.TESTNET ||
      !official(settings.horizonUrl, "https://horizon-testnet.stellar.org") ||
      !official(settings.friendbotUrl, "https://friendbot.stellar.org")) {
    throw new Error("StallPay requires the Stellar Testnet passphrase and official Testnet Horizon and Friendbot endpoints.");
  }
}

assertTestnetConfiguration(config);

function configuredLocalLlmUrl(): boolean {
  const configured = (process.env.OPENAI_API_URL || "").trim();
  if (!configured) return false;
  try {
    return isLocalLlmUrl(normalizeChatCompletionsUrl(configured));
  } catch {
    return false;
  }
}

export function requireSecrets(): { merchantSecret: string; buyerSecret: string } {
  const active = merchantContext();
  if(active?.externalWallet)throw new Error("Server-side merchant signing is disabled for merchant-controlled wallets.");
  if (active) return { merchantSecret: active.merchantSecret, buyerSecret: active.buyerSecret };
  if (!config.merchantSecret || !config.buyerSecret) {
    throw new Error("Missing MERCHANT_SECRET or BUYER_SECRET. Run npm run setup first.");
  }
  return {
    merchantSecret: config.merchantSecret,
    buyerSecret: config.buyerSecret,
  };
}
