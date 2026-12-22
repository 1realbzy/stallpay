import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export async function awaitFixtureHealth(child: ChildProcess, readOutput: () => string) {
  const deadline = performance.now() + 25_000;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    const bound = /StallPay running on http:\/\/localhost:(\d+)/.exec(readOutput());
    if (!bound) { await delay(100); continue; }
    const base = `http://127.0.0.1:${bound[1]}`;
    try {
      const response = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1_000) });
      if (response.ok) {
        const health = await response.json() as {network?: string; name?: string};
        if (health.network === "testnet" && health.name === "StallPay") return base;
      } else {
        await response.body?.cancel();
      }
    } catch { /* bind/startup in progress */ }
    await delay(100);
  }
  throw new Error("Isolated StallPay health unavailable: " + readOutput().slice(0, 400));
}

export async function stopFixture(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  const timer = new AbortController();
  try {
    if (await Promise.race([exit.then(() => false), delay(2_500, true, { signal: timer.signal })])) {
      child.kill("SIGKILL");
      await exit;
    }
  } finally {
    timer.abort();
  }
}
