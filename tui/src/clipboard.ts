// Clipboard helper: the TUI plugin context does not expose a clipboard API, so
// we use the platform's clipboard command and fall back to reporting failure
// (the page then shows the text in a dialog for manual copy).

import { spawn } from "node:child_process"

export interface ClipboardCommand {
  command: string
  args: string[]
}

export function clipboardCommands(platform: NodeJS.Platform = process.platform): ClipboardCommand[] {
  if (platform === "darwin") return [{ command: "pbcopy", args: [] }]
  if (platform === "win32") return [{ command: "clip", args: [] }]
  return [
    { command: "wl-copy", args: [] },
    { command: "xclip", args: ["-selection", "clipboard"] },
    { command: "xsel", args: ["--clipboard", "--input"] },
  ]
}

function tryCopy(candidate: ClipboardCommand, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const child = spawn(candidate.command, candidate.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    })
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(false)
    }, 2000)
    child.on("error", () => finish(false))
    child.on("close", (code) => finish(code === 0))
    child.stdin.on("error", () => finish(false))
    child.stdin.end(text)
  })
}

/** Copy text to the OS clipboard. Returns true when a clipboard tool accepted it. */
export async function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  for (const candidate of clipboardCommands(platform)) {
    if (await tryCopy(candidate, text)) return true
  }
  return false
}
