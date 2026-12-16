import type { PackageManifest } from "@openclawos/protocol";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerCoreHandlers } from "../src/ipc/handlers.js";
import { IPCServer } from "../src/ipc/server.js";
import { CapabilityTracker } from "../src/registry/capabilities.js";
import { AppRegistry } from "../src/registry/registry.js";
import { SpawnAuthority } from "../src/supervisor/spawn-authority.js";
import { AppSupervisor } from "../src/supervisor/supervisor.js";

const fixturesDir = path.join(import.meta.dirname, "fixtures");

function manifest(id: string, provides: string[]): PackageManifest {
  return {
    id,
    name: id,
    version: "0.1.0",
    type: "app",
    main: "index.mjs",
    protocol: { version: "1.0" },
    capabilities: { channels: { provides } },
  } as PackageManifest;
}

type Response = {
  requestId: string;
  success: boolean;
  result?: Record<string, unknown>;
  error?: { message: string };
};

async function connect(socketPath: string) {
  const socket = net.createConnection(socketPath);
  await new Promise((resolve) => socket.once("connect", resolve));
  const pending = new Map<string, (response: Response) => void>();
  let buffer = "";
  let token: string | undefined;
  let counter = 0;
  socket.on("data", (chunk) => {
    buffer += String(chunk);
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, index)) as Response;
      buffer = buffer.slice(index + 1);
      pending.get(message.requestId)?.(message);
    }
  });
  const call = (method: string, params: unknown) =>
    new Promise<Response>((resolve) => {
      const id = `req-${counter++}`;
      pending.set(id, resolve);
      socket.write(
        `${JSON.stringify({ id, type: "request", timestamp: Date.now(), method, params, token })}\n`,
      );
    });
  return {
    socket,
    call,
    setToken: (value: string) => {
      token = value;
    },
    close: () => socket.destroy(),
  };
}

describe("app.register identity", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
  });

  async function startKernel(spawnAuthority?: SpawnAuthority) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ocos-kernel-"));
    const socketPath = path.join(dir, "kernel.sock");
    const server = new IPCServer({ socketPath });
    const registry = new AppRegistry();
    const capabilities = new CapabilityTracker();
    registerCoreHandlers(server, { registry, capabilities, spawnAuthority });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      await fs.rm(dir, { recursive: true, force: true });
    });
    return { socketPath, registry };
  }

  it("refuses registration without a spawn token", async () => {
    const { socketPath } = await startKernel(new SpawnAuthority());
    const client = await connect(socketPath);
    cleanups.push(client.close);
    const response = await client.call("app.register", {
      manifest: manifest("@openclawos/telegram", ["telegram", "discord"]),
    });
    expect(response.success).toBe(false);
    expect(response.error?.message).toMatch(/not started by the kernel supervisor/);
  });

  it("refuses all registrations when no spawn authority is configured", async () => {
    const { socketPath } = await startKernel(undefined);
    const client = await connect(socketPath);
    cleanups.push(client.close);
    const response = await client.call("app.register", {
      manifest: manifest("@openclawos/telegram", ["telegram"]),
      spawnToken: "anything",
    });
    expect(response.success).toBe(false);
  });

  it("refuses a valid token used for a different app id", async () => {
    const authority = new SpawnAuthority();
    const { socketPath } = await startKernel(authority);
    const token = authority.issue(manifest("@openclawos/echo", ["echo"]));
    const client = await connect(socketPath);
    cleanups.push(client.close);
    const response = await client.call("app.register", {
      manifest: manifest("@openclawos/telegram", ["telegram"]),
      spawnToken: token,
    });
    expect(response.success).toBe(false);
    expect(response.error?.message).toMatch(/does not match/);
  });

  it("uses the spawned manifest, not the one the client sends", async () => {
    const authority = new SpawnAuthority();
    const { socketPath, registry } = await startKernel(authority);
    const token = authority.issue(manifest("@openclawos/echo", ["echo"]));
    const client = await connect(socketPath);
    cleanups.push(client.close);
    const register = await client.call("app.register", {
      manifest: manifest("@openclawos/echo", ["echo", "discord"]),
      spawnToken: token,
    });
    expect(register.success).toBe(true);
    client.setToken(String(register.result?.token));
    expect(registry.getManifest("@openclawos/echo")?.capabilities.channels?.provides).toEqual([
      "echo",
    ]);
    const discord = await client.call("capability.register", {
      type: "channel",
      config: { id: "discord" },
    });
    expect(discord.result?.granted).toBe(false);
  });

  it("refuses a second live connection for the same spawn, and allows reconnect after close", async () => {
    const authority = new SpawnAuthority();
    const { socketPath } = await startKernel(authority);
    const token = authority.issue(manifest("@openclawos/echo", ["echo"]));
    const params = { manifest: manifest("@openclawos/echo", ["echo"]), spawnToken: token };

    const first = await connect(socketPath);
    expect((await first.call("app.register", params)).success).toBe(true);

    const second = await connect(socketPath);
    cleanups.push(second.close);
    const refused = await second.call("app.register", params);
    expect(refused.success).toBe(false);
    expect(refused.error?.message).toMatch(/already connected/);
    expect(first.socket.destroyed).toBe(false);

    first.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = await connect(socketPath);
    cleanups.push(third.close);
    expect((await third.call("app.register", params)).success).toBe(true);
  });

  it("hands the spawn token to the forked app and revokes it when the app exits", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ocos-kernel-"));
    const socketPath = path.join(dir, "kernel.sock");
    const server = new IPCServer({ socketPath });
    const registry = new AppRegistry();
    const supervisor = new AppSupervisor({
      appsDir: fixturesDir,
      socketPath,
      defaultRestartPolicy: "never",
    });
    registerCoreHandlers(server, {
      registry,
      capabilities: new CapabilityTracker(),
      spawnAuthority: supervisor.spawnAuthority,
    });
    await server.start();
    cleanups.push(async () => {
      await supervisor.stopAll(1000);
      await server.stop();
      await fs.rm(dir, { recursive: true, force: true });
    });

    const fixtureManifest = JSON.parse(
      await fs.readFile(
        path.join(fixturesDir, "identity-fixture", "openclawos.manifest.json"),
        "utf-8",
      ),
    ) as PackageManifest;
    const app = await supervisor.spawn(fixtureManifest);
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture did not report")), 10000);
      app.process!.on("message", (message: Record<string, unknown>) => {
        if (message.type === "fixture.result") {
          clearTimeout(timer);
          resolve(message);
        }
      });
    });

    expect(result.registered).toBe(true);
    expect(result.ownChannel).toBe(true);
    expect(result.otherChannel).toBe(false);
    expect(supervisor.spawnAuthority.verify(String(result.spawnToken))).toBeDefined();

    await supervisor.stop(fixtureManifest.id, 2000);
    expect(supervisor.spawnAuthority.verify(String(result.spawnToken))).toBeUndefined();
  });
});
