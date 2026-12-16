import type { PackageManifest } from "@openclawos/protocol";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectConfinementSupport,
  planConfinement,
  stripPermissionFlags,
  type ConfinementGrants,
  type PermissionModelMode,
} from "../src/supervisor/confinement.js";
import { AppSupervisor } from "../src/supervisor/supervisor.js";

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixtureManifest = JSON.parse(
  fs.readFileSync(
    path.join(fixturesDir, "confinement-fixture", "openclawos.manifest.json"),
    "utf-8",
  ),
) as PackageManifest;
const support = detectConfinementSupport();

type FixtureResult = Record<string, string | null>;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runFixture(
  permissionModel: PermissionModelMode,
  grants?: ConfinementGrants,
): Promise<{ result: FixtureResult; secretDir: string; dataRoot: string }> {
  // Stands in for the gateway state directory: a config file the app must not read.
  const secretDir = tempDir("openclawos-state-");
  const secretFile = path.join(secretDir, "openclaw.json");
  fs.writeFileSync(secretFile, '{"gateway":{"auth":{"token":"secret"}}}');

  const runDir = tempDir("openclawos-run-");
  const socketPath = path.join(runDir, "kernel.sock");
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const dataRoot = path.join(runDir, "app-data");
  const supervisor = new AppSupervisor({
    appsDir: fixturesDir,
    socketPath,
    permissionModel,
    appDataDir: dataRoot,
    defaultRestartPolicy: "never",
  });
  cleanups.push(() => supervisor.stopAll(2000));

  const app = await supervisor.spawn(fixtureManifest, {
    env: { FIXTURE_SECRET_FILE: secretFile },
    grants,
  });
  const result = await new Promise<FixtureResult>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("fixture did not report")), 15000);
    app.process?.on("message", (message: { type?: string; result?: FixtureResult }) => {
      if (message.type === "fixture.result" && message.result) {
        clearTimeout(timer);
        resolve(message.result);
      }
    });
    app.process?.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fixture exited early with code ${code}`));
    });
  });
  return {
    result,
    secretDir,
    dataRoot: fs.existsSync(dataRoot) ? fs.realpathSync(dataRoot) : dataRoot,
  };
}

describe.skipIf(!support.permission)("app confinement", () => {
  it("confines apps by default: no reads or writes outside the app's own directories", async () => {
    const { result, secretDir, dataRoot } = await runFixture("enforce");

    expect(result.readSecret).toBe("ERR_ACCESS_DENIED");
    expect(result.writeOutside).toBe("ERR_ACCESS_DENIED");
    expect(fs.existsSync(path.join(secretDir, "planted.txt"))).toBe(false);
    expect(result.childProcess).toBe("ERR_ACCESS_DENIED");

    // The app keeps working: own data directory, temp directory, dependencies and kernel socket.
    expect(result.dataDir).toBeTruthy();
    expect(path.dirname(String(result.dataDir))).toBe(dataRoot);
    expect(result.home).toBe(result.dataDir);
    expect(result.writeHome).toBe("ok");
    expect(result.writeTmp).toBe("ok");
    expect(result.loadDependency).toBe("ok");
    expect(result.kernelSocket).toBe("ok");
  });

  it("ignores filesystem access the app declares for itself in its manifest", async () => {
    expect(fixtureManifest.capabilities?.resources?.fs?.read).toContain("/");
    const { result } = await runFixture("enforce");
    expect(result.readSecret).toBe("ERR_ACCESS_DENIED");
  });

  it("applies owner-granted exceptions", async () => {
    const extra = tempDir("openclawos-grant-");
    const { result } = await runFixture("enforce", { fsRead: [extra], childProcess: true });
    expect(result.childProcess).toBe("ok");
    expect(result.readSecret).toBe("ERR_ACCESS_DENIED");
  });

  it("runs apps unconfined only when the owner opts out", async () => {
    const { result } = await runFixture("off");
    expect(result.readSecret).toBe("ok");
    expect(result.dataDir).toBeNull();
  });
});

describe("confinement planning", () => {
  it("refuses to start an app when the runtime cannot confine it", async () => {
    const dataRoot = path.join(tempDir("openclawos-plan-"), "app-data");
    await expect(
      planConfinement({
        appId: "@openclawos/example",
        appDir: path.join(fixturesDir, "confinement-fixture"),
        dataRoot,
        support: { permission: false, net: false },
      }),
    ).rejects.toThrow(/Refusing to start app @openclawos\/example/);
    expect(fs.existsSync(dataRoot)).toBe(false);
  });

  it("does not let an app inherit the gateway's own permission grants", () => {
    expect(
      stripPermissionFlags([
        "--permission",
        "--allow-fs-read=*",
        "--allow-child-process",
        "--experimental-permission",
        "--enable-source-maps",
      ]),
    ).toEqual(["--enable-source-maps"]);
  });

  it("keeps app data directories distinct and inside the data root", async () => {
    const dataRoot = tempDir("openclawos-plan-");
    const a = await planConfinement({
      appId: "@openclawos/a.b",
      appDir: path.join(fixturesDir, "confinement-fixture"),
      dataRoot,
      support: { permission: true, net: false },
    });
    const b = await planConfinement({
      appId: "@openclawos/a_b",
      appDir: path.join(fixturesDir, "confinement-fixture"),
      dataRoot,
      support: { permission: true, net: false },
    });
    expect(a.dataDir).not.toBe(b.dataDir);
    expect(path.dirname(a.dataDir)).toBe(fs.realpathSync(dataRoot));
    expect(a.execArgv).toContain(`--allow-fs-write=${a.dataDir}`);
    expect(a.execArgv).not.toContain("--allow-net");
    expect(
      a.execArgv.some((arg) => arg === "--allow-fs-read=/" || arg === "--allow-fs-read=*"),
    ).toBe(false);
  });
});
