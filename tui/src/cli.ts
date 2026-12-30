// Thin wrapper around the `opencode-jobs` CLI. The CLI's --json output is the
// single source of truth; this plugin never reads the job store directly.

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import type { Job, JobDetail, JobListItem } from "./types.ts"

export type CliErrorKind = "missing-binary" | "cli"

export class JobsCliError extends Error {
  readonly kind: CliErrorKind

  constructor(message: string, kind: CliErrorKind = "cli") {
    super(message)
    this.name = "JobsCliError"
    this.kind = kind
  }
}

const TIMEOUT_MS = 10_000
const MAX_BUFFER = 16 * 1024 * 1024

/** Resolve the CLI binary: OPENCODE_JOBS_BIN overrides PATH lookup. */
export function binaryPath(): string {
  return process.env.OPENCODE_JOBS_BIN?.trim() || "opencode-jobs"
}

function missingBinaryMessage(): string {
  return (
    `opencode-jobs was not found (${binaryPath()}). ` +
    "Install it with: brew tap Martins6/tap && brew install opencode-jobs, or set OPENCODE_JOBS_BIN."
  )
}

function cliError(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as { success?: boolean; error?: unknown }
    if (parsed && parsed.success === false && typeof parsed.error === "string") return parsed.error
  } catch {
    // not JSON; fall through to stderr
  }
  return undefined
}

function exec(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binaryPath(),
      args,
      { cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" && existsSync(cwd)) {
          return reject(new JobsCliError(missingBinaryMessage(), "missing-binary"))
        }
        const message = cliError(String(stdout)) ?? (String(stderr).trim() || error.message)
        reject(new JobsCliError(message, "cli"))
      },
    )
  })
}

function parseJson<T>(stdout: string, context: string): T {
  try {
    return JSON.parse(stdout) as T
  } catch {
    throw new JobsCliError(`Unexpected output from opencode-jobs ${context}`)
  }
}

function toggleError(error: unknown): unknown {
  if (error instanceof JobsCliError && /unknown command/i.test(error.message)) {
    return new JobsCliError(
      "This opencode-jobs version has no enable/disable command. Upgrade opencode-jobs (brew upgrade opencode-jobs) and try again.",
    )
  }
  return error
}

/** List jobs for `directory`'s scope, or across every workspace when all=true. */
export async function listJobs(directory: string, all: boolean): Promise<JobListItem[]> {
  const args = all ? ["list", "--all", "--json"] : ["list", "--json"]
  const stdout = await exec(args, directory)
  const parsed = parseJson<{ jobs?: JobListItem[] }>(stdout, "list")
  return parsed.jobs ?? []
}

/**
 * Fetch a job, its recent runs, and its scheduler status. Runs from the job's
 * workdir so the slug resolves inside its own scope; falls back to --all when
 * the workdir no longer exists or the scope lookup fails.
 */
export async function getJob(
  job: Pick<Job, "slug" | "workdir">,
  directory: string,
  runs = 10,
): Promise<JobDetail> {
  try {
    const stdout = await exec(["get", job.slug, "--json", "--runs", String(runs)], job.workdir)
    return parseJson<JobDetail>(stdout, "get")
  } catch (error) {
    if (error instanceof JobsCliError && error.kind === "missing-binary") throw error
    const stdout = await exec(["get", job.slug, "--all", "--json", "--runs", String(runs)], directory)
    return parseJson<JobDetail>(stdout, "get")
  }
}

/**
 * Toggle a job: disabled jobs are enabled, enabled jobs are disabled. Returns
 * the updated job.
 */
export async function setEnabled(
  job: Pick<Job, "slug" | "workdir" | "disabled">,
  directory: string,
): Promise<Job> {
  const command = job.disabled ? "enable" : "disable"
  const parse = (stdout: string): Job => {
    const parsed = parseJson<{ job?: Job }>(stdout, command)
    if (!parsed.job) throw new JobsCliError(`opencode-jobs ${command} returned no job`)
    return parsed.job
  }
  try {
    return parse(await exec([command, job.slug, "--json"], job.workdir))
  } catch (error) {
    if (error instanceof JobsCliError && error.kind === "missing-binary") throw error
    if (error instanceof JobsCliError && /unknown command/i.test(error.message)) throw toggleError(error)
    try {
      return parse(await exec([command, job.slug, "--all", "--json"], directory))
    } catch (fallbackError) {
      throw toggleError(fallbackError)
    }
  }
}
