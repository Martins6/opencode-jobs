import { test } from "node:test"
import assert from "node:assert/strict"
import { clipboardCommands } from "../src/clipboard.ts"

test("clipboardCommands picks the platform clipboard tool", () => {
  assert.deepEqual(clipboardCommands("darwin"), [{ command: "pbcopy", args: [] }])
  assert.deepEqual(clipboardCommands("win32"), [{ command: "clip", args: [] }])
  const linux = clipboardCommands("linux").map((command) => command.command)
  assert.deepEqual(linux, ["wl-copy", "xclip", "xsel"])
})
