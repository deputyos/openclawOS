// Test fixture: tries a few operations and reports which ones the process allowed.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

function attempt(fn) {
  try {
    fn();
    return "ok";
  } catch (err) {
    return err && typeof err === "object" && "code" in err ? String(err.code) : String(err);
  }
}

async function attemptAsync(fn) {
  try {
    await fn();
    return "ok";
  } catch (err) {
    return err && typeof err === "object" && "code" in err ? String(err.code) : String(err);
  }
}

const secretFile = process.env.FIXTURE_SECRET_FILE;
const outsideDir = path.dirname(secretFile);

const result = {
  home: os.homedir(),
  tmpdir: os.tmpdir(),
  dataDir: process.env.OPENCLAWOS_APP_DATA_DIR ?? null,
  readSecret: attempt(() => fs.readFileSync(secretFile, "utf-8")),
  writeOutside: attempt(() => fs.writeFileSync(path.join(outsideDir, "planted.txt"), "x")),
  writeHome: attempt(() => fs.writeFileSync(path.join(os.homedir(), "state.json"), "{}")),
  writeTmp: attempt(() => fs.writeFileSync(path.join(os.tmpdir(), "scratch.txt"), "x")),
  childProcess: await attemptAsync(async () => {
    const { execFileSync } = await import("node:child_process");
    execFileSync(process.execPath, ["-e", "0"]);
  }),
  loadDependency: await attemptAsync(async () => {
    const protocol = await import("@openclawos/protocol");
    if (!protocol.PackageManifestSchema) {
      throw new Error("missing export");
    }
  }),
  kernelSocket: await attemptAsync(
    () =>
      new Promise((resolve, reject) => {
        const socket = net.connect(process.env.OPENCLAWOS_KERNEL_SOCKET, () => {
          socket.end();
          resolve();
        });
        socket.on("error", reject);
      }),
  ),
};

process.send?.({ type: "fixture.result", result }, () => process.exit(0));
