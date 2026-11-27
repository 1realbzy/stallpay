import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPolicy, normalizePolicy } from "./agentPolicy.ts";
import type { IncomingPayment, Invoice, StoreData } from "./types.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const dataDir = path.join(root, "data");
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
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
    throw error;
  }
}

export async function saveStore(store: StoreData): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const temp = `${storePath}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(store, null, 2) + "\n", "utf8");
  await rename(temp, storePath);
}

export async function updateStore(mutate: (store: StoreData) => void | Promise<void>): Promise<StoreData> {
  const store = await loadStore();
  await mutate(store);
  await saveStore(store);
  return store;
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
