import { mkdir, rename, open, rmdir } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { currentMerchantId } from "./merchantContext.ts";
import { databaseDir, readDomain, writeDomain, serializeDomain, type DomainSnapshot } from "./database.ts";
import { defaultPolicy, normalizePolicy } from "./agentPolicy.ts";
import type { IncomingPayment, Invoice, StoreData } from "./types.ts";

export const dataDir = databaseDir;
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

const collections = ["invoices","payments","proposals","decisions","cashouts","financialOperations","observedPayouts"] as const;
export function encodeStore(store:StoreData) {
  const entries = collections.flatMap(kind=>(store[kind] ?? []).map(value=>({kind,id:value.id,value})));
  return {metadata:{cursor:store.cursor,policy:store.policy,...(store.agentLastRunAt ? {agentLastRunAt:store.agentLastRunAt}:{})},entries};
}
function decodeStore(snapshot:DomainSnapshot):StoreData {
  if (!snapshot.version) return emptyStore();
  const data = {...snapshot.metadata,...Object.fromEntries(collections.map(kind=>[kind,snapshot.entries.filter(row=>row.kind===kind).map(row=>row.value)]))} as StoreData;
  return {...data,cursor:data.cursor ?? "",policy:normalizePolicy(data.policy)};
}
function loadStoreSnapshot(merchant:string) {
  const snapshot=readDomain("store",merchant);
  if (!snapshot.version && merchant==="local-demo" && existsSync(storePath)) throw new Error("Legacy JSON store detected; run the explicit database migration before starting.");
  return snapshot;
}
export async function loadStore(): Promise<StoreData> {
  return decodeStore(loadStoreSnapshot(currentMerchantId()));
}

// Legacy explicit-path fixtures only. Runtime storage uses SQLite transactions.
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
  const merchant=currentMerchantId();
  await serializeDomain("store",async()=>{const current=loadStoreSnapshot(merchant);const encoded=encodeStore(store);writeDomain("store",current.version,encoded.metadata,encoded.entries,merchant);},merchant);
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

// Mutations can await read-only Horizon calls, so avoid holding a database
// writer lock over network I/O. Serialize a tenant locally, then CAS the
// snapshot revision in one short BEGIN IMMEDIATE transaction. A competing
// process cannot overwrite newer data; conflicts fail closed, never replay.
export function updateStore(mutate: (store: StoreData) => void | Promise<void>): Promise<StoreData> {
  const merchant=currentMerchantId();
  return serializeDomain("store",async()=>{
    const snapshot=loadStoreSnapshot(merchant);
    const store=decodeStore(snapshot);
    const prior=JSON.stringify(store);
    await mutate(store);
    if(JSON.stringify(store)!==prior){
      const encoded=encodeStore(store);
      writeDomain("store",snapshot.version,encoded.metadata,encoded.entries,merchant);
    }
    return store;
  },merchant);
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
