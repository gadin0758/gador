import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MEDIA_WATCH_MODULE_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(__dirname, "module.json"), "utf8")
);

export async function checkCompatibility(context = {}) {
  return {
    ok: true,
    moduleId: MEDIA_WATCH_MODULE_MANIFEST.id,
    exclusiveGroups: MEDIA_WATCH_MODULE_MANIFEST.compatibility?.exclusiveGroups || [],
    sandboxed: Boolean(process.env.GADOR_SANDBOX === "1" || context.sandbox),
  };
}

export async function onInstall() { return { ok: true, moduleId: MEDIA_WATCH_MODULE_MANIFEST.id }; }
export async function onEnable() { return { ok: true, moduleId: MEDIA_WATCH_MODULE_MANIFEST.id }; }
export async function onDisable() { return { ok: true, moduleId: MEDIA_WATCH_MODULE_MANIFEST.id }; }
export async function onUninstall() { return { ok: true, moduleId: MEDIA_WATCH_MODULE_MANIFEST.id }; }

export function getStatus() {
  return {
    id: MEDIA_WATCH_MODULE_MANIFEST.id,
    version: MEDIA_WATCH_MODULE_MANIFEST.version,
    securityTier: "standard",
    presets: ["stable", "economy"],
    sandboxed: process.env.GADOR_SANDBOX === "1",
    ready: true,
  };
}

export async function healthCheck() {
  return {
    healthy: true,
    moduleId: MEDIA_WATCH_MODULE_MANIFEST.id,
    sandboxed: process.env.GADOR_SANDBOX === "1",
  };
}

export default {
  manifest: MEDIA_WATCH_MODULE_MANIFEST,
  checkCompatibility,
  onInstall,
  onEnable,
  onDisable,
  onUninstall,
  getStatus,
  healthCheck,
};
