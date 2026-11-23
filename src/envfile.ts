import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT_DIR } from "./config.ts";

const envPath = path.join(ROOT_DIR, ".env");

export async function upsertEnv(values: Record<string, string>): Promise<void> {
  let current = "";
  try {
    current = await readFile(envPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const example = await readFile(path.join(ROOT_DIR, ".env.example"), "utf8");
    current = example;
  }

  let next = current.endsWith("\n") || current.length === 0 ? current : current + "\n";
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    if (pattern.test(next)) next = next.replace(pattern, line);
    else next += `\n${line}\n`;
  }
  await writeFile(envPath, next, { mode: 0o600 });
}
