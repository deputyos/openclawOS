/**
 * Config Scope
 *
 * Decides which parts of the gateway config an app may read through `config.get`.
 * An app sees only:
 * - `channels.<id>` for each channel it provides (`capabilities.channels.provides`)
 * - `apps.<name>`, its own per-app section (name = manifest id without the npm scope)
 * - extra top-level sections listed in `capabilities.config.read`, as long as they are
 *   not core gateway sections (core sections hold model keys, auth and other secrets)
 */

import type { PackageManifest } from "@openclawos/protocol";

/** Top-level config sections owned by the gateway. Apps can never read these directly. */
export const CORE_CONFIG_ROOTS: ReadonlySet<string> = new Set([
  "meta",
  "auth",
  "env",
  "wizard",
  "diagnostics",
  "logging",
  "update",
  "browser",
  "ui",
  "skills",
  "plugins",
  "models",
  "nodeHost",
  "agents",
  "tools",
  "bindings",
  "broadcast",
  "audio",
  "messages",
  "commands",
  "approvals",
  "session",
  "web",
  "channels",
  "apps",
  "cron",
  "hooks",
  "discovery",
  "canvasHost",
  "talk",
  "gateway",
  "memory",
]);

const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

/** Split a dotted config path, rejecting empty and prototype-related segments. */
export function parseConfigPath(path: string): string[] | null {
  const segments = path.split(".");
  for (const segment of segments) {
    if (!segment || FORBIDDEN_SEGMENTS.has(segment)) {
      return null;
    }
  }
  return segments;
}

function unscopedAppName(appId: string): string {
  return appId.includes("/") ? appId.split("/").at(-1) || appId : appId;
}

/** Resolve the config roots an app may read, as path segment lists. */
export function resolveConfigScope(manifest: PackageManifest): string[][] {
  const roots: string[][] = [];
  const caps = (manifest.capabilities ?? {}) as Record<string, unknown>;

  const provides = (caps.channels as { provides?: unknown } | undefined)?.provides;
  if (Array.isArray(provides)) {
    for (const channelId of provides) {
      if (typeof channelId === "string" && parseConfigPath(channelId)?.length === 1) {
        roots.push(["channels", channelId]);
      }
    }
  }

  const appName = unscopedAppName(manifest.id);
  if (parseConfigPath(appName)?.length === 1) {
    roots.push(["apps", appName]);
  }

  const declared = (caps.config as { read?: unknown } | undefined)?.read;
  if (Array.isArray(declared)) {
    for (const entry of declared) {
      if (typeof entry !== "string") {
        continue;
      }
      const segments = parseConfigPath(entry);
      if (!segments || CORE_CONFIG_ROOTS.has(segments[0])) {
        continue;
      }
      roots.push(segments);
    }
  }

  return roots;
}

/** Whether `path` is inside one of the app's config roots. */
export function isConfigPathInScope(segments: string[], scope: string[][]): boolean {
  return scope.some(
    (root) =>
      segments.length >= root.length && root.every((segment, index) => segments[index] === segment),
  );
}

/**
 * Read the app's scoped view of the config.
 * With no path, returns an object containing only the sections the app may read.
 */
export function readScopedConfig(
  manifest: PackageManifest,
  path: string | undefined,
  getConfig: (path?: string) => unknown,
): unknown {
  const scope = resolveConfigScope(manifest);

  if (!path) {
    const view: Record<string, unknown> = {};
    for (const root of scope) {
      const value = getConfig(root.join("."));
      if (value === undefined) {
        continue;
      }
      let target = view;
      for (const segment of root.slice(0, -1)) {
        const next = target[segment];
        if (!next || typeof next !== "object") {
          target[segment] = {};
        }
        target = target[segment] as Record<string, unknown>;
      }
      target[root[root.length - 1]] = value;
    }
    return view;
  }

  const segments = parseConfigPath(path);
  if (!segments) {
    throw new Error(`Invalid config path "${path}"`);
  }
  if (!isConfigPathInScope(segments, scope)) {
    throw new Error(
      `Config path "${path}" is outside this app's scope. Apps can read channels.<id> for channels they provide, apps.<name>, and non-core sections listed in capabilities.config.read.`,
    );
  }
  return getConfig(segments.join("."));
}
