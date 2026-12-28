import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function withJsonPayload<T>(
  label: string,
  payload: Record<string, unknown>,
  run: (payloadPath: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), `agentplane-${label}-`));
  const payloadPath = path.join(directory, "payload.json");
  try {
    await writeFile(payloadPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return await run(payloadPath);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => null);
  }
}
