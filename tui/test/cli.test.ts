import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { JobsCliError, binaryPath, getJob, listJobs, setEnabled } from "../src/cli.ts"

interface Fixture {
  dir: string
  bin: string
  calls: string
}

async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "jobs-tui-test-"))
  const calls = path.join(dir, "calls.log")
  const script = `#!/bin/sh
echo "$@" >> "${calls}"
case "$1" in
  list)
    if [ "$2" = "--all" ]; then cat "${dir}/list-all.json"; else cat "${dir}/list.json"; fi
    ;;
  get)
    case " $* " in
      *" --all "*) cat "${dir}/get.json" ;;
      *) echo '{"success":false,"error":"workdir does not exist"}'; exit 1 ;;
    esac
    ;;
  enable|disable)
    if [ -f "${dir}/old-cli" ]; then echo '{"success":false,"error":"unknown command"}'; exit 1; fi
    cat "${dir}/job.json"
    ;;
  *)
    echo '{"success":false,"error":"unknown command"}'
    exit 1
    ;;
esac
`
  const bin = path.join(dir, "opencode-jobs")
  await writeFile(bin, script)
  await chmod(bin, 0o755)
  await writeFile(
    path.join(dir, "list.json"),
    JSON.stringify({ jobs: [{ slug: "a", scopeId: "s1", status: "success", logPath: "/l" }] }),
  )
  await writeFile(
    path.join(dir, "list-all.json"),
    JSON.stringify({ jobs: [{ slug: "a", scopeId: "s1" }, { slug: "b", scopeId: "s2" }] }),
  )
  await writeFile(
    path.join(dir, "get.json"),
    JSON.stringify({ job: { slug: "a" }, runs: [], logPath: "/l", backendStatus: "loaded" }),
  )
  await writeFile(
    path.join(dir, "job.json"),
    JSON.stringify({ success: true, job: { slug: "a", disabled: false } }),
  )
  return { dir, bin, calls }
}

async function withBin<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.OPENCODE_JOBS_BIN
  process.env.OPENCODE_JOBS_BIN = bin
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_JOBS_BIN
    else process.env.OPENCODE_JOBS_BIN = previous
  }
}

test("listJobs parses list output for the current scope and all scopes", async () => {
  const fx = await fixture()
  await withBin(fx.bin, async () => {
    const project = await listJobs(fx.dir, false)
    assert.equal(project.length, 1)
    assert.equal(project[0]?.slug, "a")
    const all = await listJobs(fx.dir, true)
    assert.equal(all.length, 2)
  })
})

test("getJob falls back to --all when the job workdir fails", async () => {
  const fx = await fixture()
  await withBin(fx.bin, async () => {
    const detail = await getJob({ slug: "a", workdir: fx.dir }, fx.dir, 3)
    assert.equal(detail.backendStatus, "loaded")
  })
})

test("setEnabled runs enable for disabled jobs and disable for enabled jobs", async () => {
  const fx = await fixture()
  await withBin(fx.bin, async () => {
    const enabled = await setEnabled({ slug: "a", workdir: fx.dir, disabled: true }, fx.dir)
    assert.equal(enabled.disabled, false)
    const disabled = await setEnabled({ slug: "a", workdir: fx.dir, disabled: false }, fx.dir)
    assert.equal(disabled.disabled, false)
    const { readFile } = await import("node:fs/promises")
    const calls = await readFile(fx.calls, "utf8")
    assert.match(calls, /\benable a --json\b/)
    assert.match(calls, /\bdisable a --json\b/)
  })
})

test("missing binary reports a friendly install hint", async () => {
  const previous = process.env.OPENCODE_JOBS_BIN
  process.env.OPENCODE_JOBS_BIN = "/nonexistent/opencode-jobs"
  try {
    await assert.rejects(
      () => listJobs(process.cwd(), false),
      (error: unknown) => {
        assert.ok(error instanceof JobsCliError)
        assert.equal(error.kind, "missing-binary")
        assert.match(error.message, /opencode-jobs was not found/)
        return true
      },
    )
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_JOBS_BIN
    else process.env.OPENCODE_JOBS_BIN = previous
  }
})

test("old CLI without enable/disable gives an upgrade hint", async () => {
  const fx = await fixture()
  await writeFile(path.join(fx.dir, "old-cli"), "")
  await withBin(fx.bin, async () => {
    await assert.rejects(
      () => setEnabled({ slug: "a", workdir: fx.dir, disabled: true }, fx.dir),
      (error: unknown) => {
        assert.ok(error instanceof JobsCliError)
        assert.match(error.message, /no enable\/disable command/)
        return true
      },
    )
  })
})

test("binaryPath defaults to PATH lookup and honors OPENCODE_JOBS_BIN", () => {
  const previous = process.env.OPENCODE_JOBS_BIN
  delete process.env.OPENCODE_JOBS_BIN
  assert.equal(binaryPath(), "opencode-jobs")
  process.env.OPENCODE_JOBS_BIN = " /custom/bin/opencode-jobs "
  assert.equal(binaryPath(), "/custom/bin/opencode-jobs")
  if (previous === undefined) delete process.env.OPENCODE_JOBS_BIN
  else process.env.OPENCODE_JOBS_BIN = previous
})
