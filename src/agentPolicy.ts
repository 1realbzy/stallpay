import { config } from "./config.ts";
import type { AgentPolicy } from "./types.ts";

export function defaultPolicy(): AgentPolicy {
  return normalizePolicy({
    enabled: true,
    requireApprovalForMessages: config.agentRequireMessageApproval,
    requireApprovalForMoney: true,
    maxAutoChases: config.agentMaxChases,
    chaseDelayMs: config.agentChaseDelayMs,
  });
}

export function normalizePolicy(input?: Partial<AgentPolicy> | null): AgentPolicy {
  const maxAutoChases = Number(input?.maxAutoChases);
  const chaseDelayMs = Number(input?.chaseDelayMs);
  return {
    enabled: input?.enabled !== false,
    requireApprovalForMessages: input?.requireApprovalForMessages !== false,
    // Money movements cannot skip seller approval. This flag is not configurable.
    requireApprovalForMoney: true,
    maxAutoChases: Number.isInteger(maxAutoChases) ? clamp(maxAutoChases, 0, 20) : 3,
    chaseDelayMs: Number.isFinite(chaseDelayMs) ? clamp(Math.floor(chaseDelayMs), 1_000, 30 * 86_400_000) : 86_400_000,
  };
}

export function formatDelay(ms: number): string {
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  if (ms < 3_600_000) {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  if (ms < 36 * 3_600_000) {
    const hours = Math.max(1, Math.round(ms / 3_600_000));
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const days = Math.max(1, Math.round(ms / 86_400_000));
  return `${days} day${days === 1 ? "" : "s"}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
