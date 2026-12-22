import { Networks } from "@stellar/stellar-sdk";
import { config } from "./config.ts";
import { mockAnchorEndpoints, mockAnchorFetch } from "./mockAnchor.ts";
import { discoverAnchor, type AnchorEndpoints, type FetchLike } from "./sep24.ts";

export type AnchorChoice = "mock" | "testanchor" | "seevcash";

export function parseAnchorChoice(value: unknown): AnchorChoice {
  if (value === undefined) return "mock";
  if (value === "mock" || value === "testanchor" || value === "seevcash") return value;
  throw new Error("Unsupported withdrawal provider.");
}

export async function anchorFor(choice: AnchorChoice): Promise<{ endpoints: AnchorEndpoints; fetchImpl: FetchLike }> {
  if (config.networkPassphrase !== Networks.TESTNET ||
      new URL(config.horizonUrl).origin !== "https://horizon-testnet.stellar.org") {
    throw new Error("Withdrawals require Stellar Testnet and the official Testnet Horizon.");
  }
  switch (choice) {
    case "mock": return { endpoints: mockAnchorEndpoints(), fetchImpl: mockAnchorFetch() };
    case "testanchor": return {
      endpoints: await discoverAnchor("testanchor.stellar.org"),
      fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(12_000) }),
    };
    case "seevcash": throw new Error("SeevCash disabled: verified Testnet discovery and sandbox access are required.");
    default: throw new Error("Unsupported withdrawal provider.");
  }
}
