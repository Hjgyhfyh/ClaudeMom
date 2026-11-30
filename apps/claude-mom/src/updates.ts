// Tauri verifies update packages against the public key in the build configuration.
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "latest"; version: string }
  | { phase: "available"; version: string; notes: string; update: Update }
  | { phase: "downloading"; version: string; percent: number | null }
  | { phase: "installing"; version: string }
  | { phase: "failed"; message: string };

export async function currentVersion(): Promise<string> {
  try {
    return await getVersion();
  } catch {
    return "";
  }
}

export async function checkForUpdate(): Promise<UpdateState> {
  try {
    const update = await check({ timeout: 15_000 });
    if (!update) return { phase: "latest", version: await currentVersion() };
    return { phase: "available", version: update.version, notes: update.body ?? "", update };
  } catch (cause) {
    return { phase: "failed", message: cause instanceof Error ? cause.message : String(cause) };
  }
}

export async function downloadUpdate(update: Update, onProgress: (percent: number | null) => void): Promise<void> {
  let total = 0;
  let received = 0;
  await update.download((event) => {
    if (event.event === "Started") {
      total = event.data.contentLength ?? 0;
      onProgress(total ? 0 : null);
    } else if (event.event === "Progress") {
      received += event.data.chunkLength;
      onProgress(total ? Math.min(100, Math.round((received / total) * 100)) : null);
    }
  });
}

export async function installUpdate(update: Update): Promise<void> {
  await update.install();
  await relaunch();
}
