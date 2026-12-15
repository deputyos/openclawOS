/**
 * App confinement
 *
 * Builds the Node.js permission-model flags used to start app processes.
 * Apps may read their own directory and installed dependencies, and may
 * read and write only their own data directory. Child processes, worker
 * threads and native addons are denied unless the owner grants them.
 *
 * This is a seat belt, not a sandbox: Node's documentation states that the
 * permission model does not protect against malicious code. Network access
 * is all-or-nothing (the kernel socket needs it), so declared network hosts
 * are not enforced.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** "enforce" confines apps (default); "off" runs apps with the gateway user's full access. */
export type PermissionModelMode = "enforce" | "off";

export interface ConfinementSupport {
  /** Node supports --permission */
  permission: boolean;
  /** Node supports --allow-net (Node 25+); without it network is not restricted */
  net: boolean;
}

/** Owner-granted exceptions for one app. Never taken from the app's own manifest. */
export interface ConfinementGrants {
  /** Extra paths the app may read */
  fsRead?: string[];
  /** Extra paths the app may read and write */
  fsWrite?: string[];
  /** Allow spawning child processes (this lets the app leave the confinement) */
  childProcess?: boolean;
  /** Allow worker threads */
  worker?: boolean;
  /** Allow native addons (this lets the app leave the confinement) */
  addons?: boolean;
}

export interface ConfinementPlan {
  /** Node flags for the app process */
  execArgv: string[];
  /** Per-app data directory (HOME for the app) */
  dataDir: string;
  /** Per-app temporary directory (TMPDIR for the app) */
  tmpDir: string;
}

const PERMISSION_FLAG_PREFIXES = ["--permission", "--experimental-permission", "--allow-"];

export function detectConfinementSupport(
  flags: ReadonlySet<string> = process.allowedNodeEnvironmentFlags,
): ConfinementSupport {
  return { permission: flags.has("--permission"), net: flags.has("--allow-net") };
}

/** Parent execArgv without any permission-model flags, so the app cannot inherit wider grants. */
export function stripPermissionFlags(execArgv: readonly string[]): string[] {
  return execArgv.filter((arg) => !PERMISSION_FLAG_PREFIXES.some((p) => arg.startsWith(p)));
}

/** Stable, filesystem-safe directory name for an app id. */
export function appDataDirName(appId: string): string {
  const readable = appId.replace(/^@/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const digest = createHash("sha256").update(appId).digest("hex").slice(0, 8);
  return `${readable || "app"}-${digest}`;
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function isWithin(child: string, parents: Iterable<string>): boolean {
  for (const parent of parents) {
    if (child === parent || child.startsWith(parent + path.sep)) {
      return true;
    }
  }
  return false;
}

/** Package directories linked from a node_modules directory (including scoped packages). */
async function linkedPackages(nodeModulesDir: string): Promise<string[]> {
  const out: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(nodeModulesDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(nodeModulesDir, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      out.push(...(await linkedPackages(full)));
      continue;
    }
    if (entry.isSymbolicLink()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Directories an app needs to read to load its code: the app directory, every
 * node_modules directory Node would search from it, and the real location of
 * every linked package (pnpm and workspace links), followed transitively.
 */
export async function resolveCodeReadPaths(appDir: string): Promise<string[]> {
  const roots: string[] = [];
  const pending: string[] = [];

  const add = (dir: string) => {
    if (!isWithin(dir, roots)) {
      roots.push(dir);
      pending.push(dir);
    }
  };

  const realAppDir = (await realpathOrNull(appDir)) ?? path.resolve(appDir);
  add(realAppDir);

  // node_modules directories on the resolution path above the app.
  let current = path.dirname(realAppDir);
  for (;;) {
    const candidate = path.join(current, "node_modules");
    if (await isDirectory(candidate)) {
      add(candidate);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  // Follow links out of each allowed tree's own node_modules.
  const scanned = new Set<string>();
  while (pending.length > 0) {
    const dir = pending.shift()!;
    const nodeModules =
      path.basename(dir) === "node_modules" ? dir : path.join(dir, "node_modules");
    if (scanned.has(nodeModules)) {
      continue;
    }
    scanned.add(nodeModules);
    for (const link of await linkedPackages(nodeModules)) {
      const target = await realpathOrNull(link);
      if (target && !isWithin(target, roots)) {
        add(target);
      }
    }
  }

  return roots;
}

/**
 * Prepare the app's data directory and the Node flags that confine it.
 */
export async function planConfinement(params: {
  appId: string;
  appDir: string;
  dataRoot: string;
  support: ConfinementSupport;
  grants?: ConfinementGrants;
}): Promise<ConfinementPlan> {
  const { appId, appDir, dataRoot, support, grants } = params;
  if (!support.permission) {
    throw new Error(
      `Refusing to start app ${appId}: this Node.js runtime has no --permission support, so the app ` +
        'cannot be confined. Upgrade Node.js, or set permissionModel to "off" to run apps unconfined.',
    );
  }

  await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const dataDir = path.join(await fs.realpath(dataRoot), appDataDirName(appId));
  const tmpDir = path.join(dataDir, "tmp");
  await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });

  const read = new Set<string>(await resolveCodeReadPaths(appDir));
  const write = new Set<string>([dataDir]);
  for (const p of grants?.fsRead ?? []) {
    read.add(path.resolve(p));
  }
  for (const p of grants?.fsWrite ?? []) {
    write.add(path.resolve(p));
  }
  for (const p of write) {
    read.add(p);
  }

  const execArgv = ["--permission"];
  for (const p of read) {
    execArgv.push(`--allow-fs-read=${p}`);
  }
  for (const p of write) {
    execArgv.push(`--allow-fs-write=${p}`);
  }
  // The kernel socket is a network connection under the permission model.
  if (support.net) {
    execArgv.push("--allow-net");
  }
  if (grants?.childProcess) {
    execArgv.push("--allow-child-process");
  }
  if (grants?.worker) {
    execArgv.push("--allow-worker");
  }
  if (grants?.addons) {
    execArgv.push("--allow-addons");
  }

  return { execArgv, dataDir, tmpDir };
}
