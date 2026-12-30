// JSON shapes emitted by `opencode-jobs ... --json`.
// These mirror internal/jobs/job.go (Job, RunRecord) and the wrappers added by
// `list` and `get`.

export interface Job {
  version: number
  scopeId: string
  slug: string
  name: string
  cron: string
  workdir: string
  prompt: string
  agent?: string
  model?: string
  title?: string
  files?: string[]
  session?: string
  continue?: boolean
  server?: string
  standalone?: boolean
  archived?: boolean
  disabled?: boolean
  disableAuto?: boolean
  timeoutSeconds?: number
  env?: Record<string, string>
  backend?: string
  unit?: string
  installedBinary?: string
  createdAt?: string
  updatedAt?: string
  lastRunAt?: string
  lastRunSource?: string
  lastRunStatus?: string
  lastRunExitCode?: number
  lastRunError?: string
}

/** `opencode-jobs list --json` item: the job plus derived status and log path. */
export interface JobListItem extends Job {
  status: string
  logPath: string
}

export interface RunRecord {
  runId: string
  scopeId: string
  slug: string
  source: string
  startedAt: string
  finishedAt: string
  durationMs: number
  status: string
  exitCode: number
  error?: string
  pid?: number
  logPath: string
}

/** `opencode-jobs get <id> --json` payload. */
export interface JobDetail {
  job: Job
  runs: RunRecord[]
  logPath: string
  backendStatus: string
}
