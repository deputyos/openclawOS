/**
 * AppleScript helpers for sending iMessages.
 *
 * The script is a fixed string. The recipient handle and message text are
 * passed to its `on run argv` handler as separate osascript arguments, so
 * they are always data and never part of the script source.
 */

/** Fixed AppleScript that sends `item 2 of argv` to the handle in `item 1 of argv`. */
export const SEND_MESSAGE_SCRIPT = [
  "on run argv",
  "  set targetHandle to item 1 of argv",
  "  set messageText to item 2 of argv",
  '  tell application "Messages"',
  "    set targetService to 1st account whose service type = iMessage",
  "    set targetBuddy to participant targetHandle of targetService",
  "    send messageText to targetBuddy",
  "  end tell",
  "end run",
].join("\n");

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Check a recipient handle (phone number, email address or chat id).
 * A leading "-" is refused so osascript can never read the handle as an option.
 */
export function assertValidHandle(handle: unknown): asserts handle is string {
  const valid =
    typeof handle === "string" &&
    handle.length > 0 &&
    !handle.startsWith("-") &&
    !hasControlCharacter(handle);
  if (!valid) {
    throw new Error("Invalid iMessage handle");
  }
}

/** Build the osascript argument list for sending one message. */
export function buildSendMessageArgs(handle: unknown, text: string): string[] {
  assertValidHandle(handle);
  // osascript stops reading options at the first argument after the script,
  // and passes the rest to `on run argv` unchanged.
  return ["-e", SEND_MESSAGE_SCRIPT, handle, text];
}
