import { mkdir, readFile, rename, open, rmdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPolicy, normalizePolicy } from "./agentPolicy.ts";
import type { IncomingPayment, Invoice, StoreData } from "./types.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const dataDir = process.env.STALLPAY_DATA_DIR ? path.resolve(process.env.STALLPAY_DATA_DIR) : path.join(root, "data");
export const storePath = path.join(dataDir, "store.json");

export function emptyStore(): StoreData {
  return {
    invoices: [],
    payments: [],
    cursor: "",
    policy: defaultPolicy(),
    proposals: [],
    decisions: [],
  };
}

export async function loadStore(): Promise<StoreData> {
  try {
    const raw = await readFile(storePath, "utf8");
    const parsed = JSON.parse(raw) as StoreData;
    return {
      invoices: parsed.invoices ?? [],
      payments: parsed.payments ?? [],
      cursor: parsed.cursor ?? "",
      policy: normalizePolicy(parsed.policy),
      proposals: parsed.proposals ?? [],
      decisions: parsed.decisions ?? [],
      agentLastRunAt: parsed.agentLastRunAt,
      cashouts: parsed.cashouts ?? [],
      financialOperations: parsed.financialOperations ?? [],
      observedPayouts: parsed.observedPayouts ?? [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
    throw error;
  }
}

// Durable single-host file store. Exclusive lock directories serialize all
// cooperating server/CLI processes. A crash leaves a stale lock, intentionally
// failing closed until an operator establishes the owner is gone.
export async function withFileLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  const deadline = Date.now() + 10_000;
  while (true) {
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw new Error("Storage lock unavailable; reconcile before retrying.");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  try { return await task(); } finally { await rmdir(lock); }
}
export async function atomicWriteJson(target: string, value: unknown): Promise<void> {
  const folder = path.dirname(target);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.tmp`;
  const file = await open(temp, "w", 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + "\n", "utf8"); await file.sync(); } finally { await file.close(); }
  await rename(temp, target);
  // Directory fsync is supported on the intended Linux deployment; Windows
  // exposes no equivalent through this interface.
  if (process.platform !== "win32") {
    const dir = await open(folder, "r");
    try { await dir.sync(); } finally { await dir.close(); }
  }
}
export async function saveStore(store: StoreData): Promise<void> {
  await atomicWriteJson(storePath, store);
}

// Runs async tasks one at a time, in call order. A failed task does not block the next.
export function createLock() {
  let tail: Promise<unknown> = Promise.resolve();
  return function run<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task, task);
    tail = result.catch(() => undefined);
    return result;
  };
}

const storeLock = createLock();

// Serialised: some mutations await Horizon, and the server's poll loop runs
// alongside API requests, so two overlapping read-modify-writes could
// otherwise drop each other's changes (for example a just-created invoice).
export function updateStore(mutate: (store: StoreData) => void | Promise<void>): Promise<StoreData> {
  return storeLock(() => withFileLock(storePath, async () => {
    const store = await loadStore();
    await mutate(store);
    await saveStore(store);
    return store;
  }));
}

export function getInvoice(store: StoreData, idOrMemo: string): Invoice | undefined {
  return store.invoices.find((invoice) => invoice.id === idOrMemo || invoice.memo === idOrMemo);
}

export function latestInvoice(store: StoreData): Invoice | undefined {
  return store.invoices.at(-1);
}

export function knownPayment(store: StoreData, id: string): IncomingPayment | undefined {
  return store.payments.find((payment) => payment.id === id);
}
