import type { PackageManifest } from "@openclawos/protocol";
import { describe, expect, it } from "vitest";
import type { IPCMethodHandler } from "../src/ipc/connection.js";
import type { IPCServer } from "../src/ipc/server.js";
import { registerCoreHandlers } from "../src/ipc/handlers.js";
import { CapabilityTracker } from "../src/registry/capabilities.js";
import { AppRegistry } from "../src/registry/registry.js";

const config = {
  models: { providers: { anthropic: { apiKey: "sk-ant-test" } } },
  gateway: { auth: { token: "gateway-token" } },
  channels: {
    telegram: { botToken: "telegram-token" },
    discord: { token: "discord-token" },
  },
  apps: { telegram: { enabled: true }, diagnostics: { endpoint: "http://collector" } },
  lobster: { apiKey: "lobster-key" },
};

function getConfig(path?: string): unknown {
  if (!path) {
    return config;
  }
  return path
    .split(".")
    .reduce<unknown>((obj, key) => (obj as Record<string, unknown> | undefined)?.[key], config);
}

function manifest(id: string, capabilities: Record<string, unknown>): PackageManifest {
  return {
    id,
    name: id,
    version: "0.1.0",
    type: "app",
    main: "dist/index.js",
    protocol: { version: "1.0" },
    capabilities,
  } as PackageManifest;
}

function setup() {
  const handlers = new Map<string, IPCMethodHandler>();
  const server = {
    registerMethod: (method: string, handler: IPCMethodHandler) => handlers.set(method, handler),
  } as unknown as IPCServer;
  const registry = new AppRegistry();
  registerCoreHandlers(server, { registry, capabilities: new CapabilityTracker(), getConfig });
  const configGet = handlers.get("config.get")!;
  const conn = {} as never;
  const read = async (appId: string, path?: string) =>
    ((await configGet(appId, { path }, conn)) as { value: unknown }).value;
  return { registry, read };
}

describe("config.get scope", () => {
  it("lets a channel app read its own channel section", async () => {
    const { registry, read } = setup();
    registry.register(
      "@openclawos/telegram",
      manifest("@openclawos/telegram", { channels: { provides: ["telegram"] } }),
      "t",
    );
    expect(await read("@openclawos/telegram", "channels.telegram")).toEqual({
      botToken: "telegram-token",
    });
    expect(await read("@openclawos/telegram", "channels.telegram.botToken")).toBe("telegram-token");
    expect(await read("@openclawos/telegram", "apps.telegram")).toEqual({ enabled: true });
  });

  it("refuses other channels, core sections and the whole config", async () => {
    const { registry, read } = setup();
    registry.register(
      "@openclawos/telegram",
      manifest("@openclawos/telegram", { channels: { provides: ["telegram"] } }),
      "t",
    );
    await expect(read("@openclawos/telegram", "channels.discord")).rejects.toThrow(/outside/);
    await expect(read("@openclawos/telegram", "channels.discord.token")).rejects.toThrow(/outside/);
    await expect(read("@openclawos/telegram", "channels")).rejects.toThrow(/outside/);
    await expect(read("@openclawos/telegram", "models")).rejects.toThrow(/outside/);
    await expect(read("@openclawos/telegram", "gateway.auth.token")).rejects.toThrow(/outside/);
    await expect(read("@openclawos/telegram", "channels.telegram.__proto__")).rejects.toThrow(
      /Invalid/,
    );
  });

  it("returns only the app's sections when no path is given", async () => {
    const { registry, read } = setup();
    registry.register(
      "@openclawos/telegram",
      manifest("@openclawos/telegram", { channels: { provides: ["telegram"] } }),
      "t",
    );
    expect(await read("@openclawos/telegram")).toEqual({
      channels: { telegram: { botToken: "telegram-token" } },
      apps: { telegram: { enabled: true } },
    });
  });

  it("allows declared non-core sections but never core ones", async () => {
    const { registry, read } = setup();
    registry.register(
      "@openclawos/lobster",
      manifest("@openclawos/lobster", {
        config: { read: ["lobster", "models", "channels.discord"] },
      }),
      "t",
    );
    expect(await read("@openclawos/lobster", "lobster")).toEqual({ apiKey: "lobster-key" });
    await expect(read("@openclawos/lobster", "models")).rejects.toThrow(/outside/);
    await expect(read("@openclawos/lobster", "channels.discord")).rejects.toThrow(/outside/);
  });

  it("refuses unregistered callers", async () => {
    const { read } = setup();
    await expect(read("@openclawos/unknown", "channels.telegram")).rejects.toThrow(
      /not registered/,
    );
  });
});
