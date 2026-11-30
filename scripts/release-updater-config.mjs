import { readFileSync } from "node:fs";

const repository = process.env.GITHUB_REPOSITORY ?? "";
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) {
  throw new Error("GITHUB_REPOSITORY must contain an owner and repository name");
}

const upstream = "BigPizzaV3/ClaudeMom";
const { plugins: { updater } } = JSON.parse(readFileSync(
  new URL("../apps/claude-mom/src-tauri/tauri.conf.json", import.meta.url), "utf8",
));
const pubkey = process.env.CLAUDEMOM_UPDATER_PUBLIC_KEY?.trim() ||
  (repository.toLowerCase() === upstream.toLowerCase() ? updater.pubkey : "");
if (!pubkey) {
  throw new Error("Set CLAUDEMOM_UPDATER_PUBLIC_KEY to the public key for this repository's release signing key");
}

console.log(JSON.stringify({
  plugins: {
    updater: {
      ...updater,
      pubkey,
      endpoints: [`https://github.com/${repository}/releases/latest/download/latest.json`],
    },
  },
}));
