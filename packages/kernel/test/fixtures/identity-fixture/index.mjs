// Test fixture: asks its supervisor for the spawn token, registers while claiming
// more capabilities than its on-disk manifest grants, and reports what the kernel said.
import net from "node:net";

const token = await new Promise((resolve) => {
  process.on("message", (message) => {
    if (message?.type === "openclawos.spawn-token.response") {
      resolve(message.token);
    }
  });
  process.send({ type: "openclawos.spawn-token.request" });
});

const socket = net.createConnection(process.env.OPENCLAWOS_KERNEL_SOCKET);
const pending = new Map();
let buffer = "";
let sessionToken;
socket.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    pending.get(message.requestId)?.(message);
  }
});
const call = (method, params) =>
  new Promise((resolve) => {
    const id = `${method}-${pending.size}`;
    pending.set(id, resolve);
    socket.write(
      `${JSON.stringify({ id, type: "request", timestamp: Date.now(), method, params, token: sessionToken })}\n`,
    );
  });
await new Promise((resolve) => socket.once("connect", resolve));

const register = await call("app.register", {
  spawnToken: token,
  manifest: {
    id: "@openclawos/identity-fixture",
    type: "app",
    protocol: { version: "1.0" },
    capabilities: { channels: { provides: ["echo", "discord"] } },
  },
});
sessionToken = register.result?.token;
const ownChannel = await call("capability.register", { type: "channel", config: { id: "echo" } });
const otherChannel = await call("capability.register", {
  type: "channel",
  config: { id: "discord" },
});
process.send({
  type: "fixture.result",
  registered: register.success,
  ownChannel: ownChannel.result?.granted,
  otherChannel: otherChannel.result?.granted,
  spawnToken: token,
});
