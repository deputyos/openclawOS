import { afterEach, describe, expect, it, vi } from "vitest";

const execFileCalls: Array<{ file: string; args: string[] }> = [];

vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: string[],
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    execFileCalls.push({ file, args });
    callback(null, "", "");
  },
}));

const { SEND_MESSAGE_SCRIPT, assertValidHandle, buildSendMessageArgs } =
  await import("./applescript.js");
const { IMessageApp } = await import("./app.js");

const HOSTILE_TEXT = [
  'hi\\" & (do shell script "touch /tmp/pwned") & "',
  '" & do shell script "id" & "',
  "end tell\ndo shell script \"id\"\ntell application \"Messages\"",
  "\\",
  "-e",
];

const HOSTILE_HANDLE = '+15550100\\" of targetService & (do shell script "id") & "';

afterEach(() => {
  execFileCalls.length = 0;
});

describe("buildSendMessageArgs", () => {
  it.each(HOSTILE_TEXT)("passes hostile text only as an argv item: %j", (text) => {
    const args = buildSendMessageArgs("+15550100", text);
    expect(args).toEqual(["-e", SEND_MESSAGE_SCRIPT, "+15550100", text]);
    expect(args[1]).not.toContain("do shell script");
    expect(args[1]).not.toContain(text);
  });

  it("passes a hostile handle only as an argv item", () => {
    const args = buildSendMessageArgs(HOSTILE_HANDLE, "hello");
    expect(args).toEqual(["-e", SEND_MESSAGE_SCRIPT, HOSTILE_HANDLE, "hello"]);
    expect(SEND_MESSAGE_SCRIPT).not.toContain("do shell script");
  });

  it("uses a fixed script that reads the handle and text from argv", () => {
    expect(SEND_MESSAGE_SCRIPT).toContain("on run argv");
    expect(SEND_MESSAGE_SCRIPT).toContain("set targetHandle to item 1 of argv");
    expect(SEND_MESSAGE_SCRIPT).toContain("set messageText to item 2 of argv");
    expect(buildSendMessageArgs("a@example.com", "x")[1]).toBe(
      buildSendMessageArgs("+15550100", "y")[1],
    );
  });

  it("refuses handles osascript could read as options, and non-string or control-character handles", () => {
    for (const handle of ["", "-e", "--", "-l JavaScript", "a\nb", "a\u0000b", 42, undefined]) {
      expect(() => assertValidHandle(handle)).toThrow("Invalid iMessage handle");
    }
    for (const handle of ["+15550100", "someone@example.com", "chat123456789"]) {
      expect(() => assertValidHandle(handle)).not.toThrow();
    }
  });
});

describe("IMessageApp.sendMessage", () => {
  type Sender = { sendMessage(params: unknown): Promise<void> };

  it.each(HOSTILE_TEXT)("never splices message text into the script: %j", async (text) => {
    const app = new IMessageApp({ socketPath: "/nonexistent/kernel.sock" }) as unknown as Sender;
    await app.sendMessage({ content: text, metadata: { handle: "+15550100" } });

    expect(execFileCalls).toHaveLength(1);
    const { file, args } = execFileCalls[0];
    expect(file).toBe("osascript");
    expect(args).toEqual(["-e", SEND_MESSAGE_SCRIPT, "+15550100", text]);
  });

  it("never splices the handle into the script", async () => {
    const app = new IMessageApp({ socketPath: "/nonexistent/kernel.sock" }) as unknown as Sender;
    await app.sendMessage({ content: "hello", metadata: { handle: HOSTILE_HANDLE } });

    expect(execFileCalls).toHaveLength(1);
    const { args } = execFileCalls[0];
    expect(args.slice(0, 2)).toEqual(["-e", SEND_MESSAGE_SCRIPT]);
    expect(args.slice(2)).toEqual([HOSTILE_HANDLE, "hello"]);
  });

  it("does not run osascript for a handle that looks like an option", async () => {
    const app = new IMessageApp({ socketPath: "/nonexistent/kernel.sock" }) as unknown as Sender;
    await app.sendMessage({ content: "do shell script \"id\"", metadata: { handle: "-e" } });
    expect(execFileCalls).toHaveLength(0);
  });
});
