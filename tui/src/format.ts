// Pure formatting helpers for the jobs page. No plugin/TUI imports so this
// module is unit-testable under plain Node.

import type { Job, JobListItem } from "./types.ts"

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const CRON_MACROS: Record<string, string> = {
  "@hourly": "hourly",
  "@daily": "daily 00:00",
  "@midnight": "daily 00:00",
  "@weekly": "weekly",
  "@monthly": "monthly",
  "@yearly": "yearly",
  "@annually": "yearly",
}

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

function clockTimes(minute: string, hour: string): string | undefined {
  if (!/^\d{1,2}$/.test(minute)) return undefined
  const m = Number(minute)
  if (m > 59) return undefined
  const labels: string[] = []
  for (const part of hour.split(",")) {
    if (!/^\d{1,2}$/.test(part)) return undefined
    const h = Number(part)
    if (h > 23) return undefined
    labels.push(`${pad(h)}:${pad(m)}`)
  }
  return labels.join(", ")
}

function dayNames(dow: string): string | undefined {
  if (dow === "1-5") return "Mon–Fri"
  const names: string[] = []
  for (const part of dow.split(",")) {
    if (!/^\d$/.test(part)) return undefined
    const value = Number(part)
    if (value > 7) return undefined
    names.push(DAY_NAMES[value % 7] ?? "")
  }
  return names.join(", ")
}

/**
 * A short human label for a five-field cron expression, or undefined when the
 * expression is not one of the common shapes. Mirrors the CLI's describeCron
 * for the shapes people actually use.
 */
export function describeCron(expression: string): string | undefined {
  const expr = expression.trim()
  if (!expr) return undefined
  if (expr in CRON_MACROS) return CRON_MACROS[expr]
  const fields = expr.split(/\s+/)
  if (fields.length !== 5) return undefined
  const [minute, hour, dom, month, dow] = fields

  if (/^\*\/\d+$/.test(minute) && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    const step = minute.slice(2)
    return step === "1" ? "every minute" : `every ${step} min`
  }
  if (/^\*\/\d+$/.test(hour) && minute === "0" && dom === "*" && month === "*" && dow === "*") {
    return `every ${hour.slice(2)}h`
  }

  const time = clockTimes(minute, hour)
  if (!time) return undefined
  if (dom === "*" && month === "*") {
    if (dow === "*") return `daily ${time}`
    const days = dayNames(dow)
    if (days) return `${days} ${time}`
  }
  return undefined
}

/** Local YYYY-MM-DD. */
export function formatDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Local YYYY-MM-DD HH:mm. */
export function formatDateTime(iso: string | undefined): string {
  if (!iso) return "never"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "unknown"
  return `${formatDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Compact relative time such as "just now", "12m ago", "2d ago". */
export function relativeTime(iso: string | undefined, now: number): string {
  if (!iso) return "never"
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return "unknown"
  const seconds = Math.floor((now - time) / 1000)
  if (seconds < 45) return "just now"
  const minutes = Math.max(1, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 14) return `${days}d ago`
  return formatDate(new Date(time))
}

/** Run duration such as "18m02s" or "1h05m". */
export function durationLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-"
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 1) return "<1s"
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return minutes === 0 ? `${seconds}s` : `${minutes}m${pad(seconds)}s`
  return `${Math.floor(minutes / 60)}h${pad(minutes % 60)}m`
}

/** Timeout in seconds such as "30m" or "2h". */
export function timeoutLabel(seconds: number | undefined): string {
  if (!seconds) return "none"
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  if (seconds % 60 === 0) return `${seconds / 60}m`
  return `${seconds}s`
}

/** Truncate to at most width characters, adding an ellipsis. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return ""
  if (text.length <= width) return text
  if (width === 1) return "…"
  return text.slice(0, width - 1) + "…"
}

export type JobGlyph = "ok" | "failed" | "running" | "disabled" | "never"

export const GLYPHS: Record<JobGlyph, string> = {
  ok: "✔",
  failed: "✖",
  running: "▶",
  disabled: "⏸",
  never: "○",
}

/** The job's at-a-glance status glyph. */
export function jobGlyph(job: Pick<JobListItem, "status" | "disabled" | "lastRunStatus">): JobGlyph {
  if (job.status === "running") return "running"
  if (job.disabled) return "disabled"
  if (job.lastRunStatus === "success") return "ok"
  if (job.lastRunStatus === "failed") return "failed"
  return "never"
}

/** Case-insensitive multi-token filter over the fields a user searches by. */
export function matchesQuery(job: Job, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = [
    job.slug,
    job.name,
    job.title ?? "",
    job.cron,
    describeCron(job.cron) ?? "",
    job.workdir,
    job.agent ?? "",
    job.model ?? "",
  ]
    .join("\n")
    .toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

export interface JobGroup {
  scopeId: string
  workdir: string
  jobs: JobListItem[]
}

/** Group jobs by scope (one group per workspace), preserving order. */
export function groupJobs(jobs: readonly JobListItem[]): JobGroup[] {
  const groups: JobGroup[] = []
  const byScope = new Map<string, JobGroup>()
  for (const job of jobs) {
    let group = byScope.get(job.scopeId)
    if (!group) {
      group = { scopeId: job.scopeId, workdir: job.workdir, jobs: [] }
      byScope.set(job.scopeId, group)
      groups.push(group)
    }
    group.jobs.push(job)
  }
  return groups
}

/**
 * The text copied by `c`: a self-contained block that can be pasted as the
 * first message of a new OpenCode session to change the job.
 */
export function buildJobInfoPayload(job: Job): string {
  const state = job.disabled ? "disabled" : "enabled"
  const lastRun = job.lastRunAt
    ? [
        formatDateTime(job.lastRunAt),
        job.lastRunStatus ?? "unknown",
        job.lastRunExitCode !== undefined ? `exit ${job.lastRunExitCode}` : undefined,
        job.lastRunSource,
      ]
        .filter(Boolean)
        .join(" · ")
    : "never"
  const cronLabel = describeCron(job.cron)
  const config = [
    `agent ${job.agent || "default"}`,
    `model ${job.model || "default"}`,
    `timeout ${timeoutLabel(job.timeoutSeconds)}`,
    `auto-approve ${job.disableAuto ? "off" : "on"}`,
    `archived sessions ${job.archived ? "on" : "off"}`,
  ]
  if (job.standalone) config.push("standalone on")
  if (job.continue) config.push("continue on")

  return [
    "opencode-jobs · edit request",
    `id:        ${job.slug}`,
    `scope:     ${job.scopeId}`,
    `workdir:   ${job.workdir}`,
    `name:      ${job.name}`,
    `cron:      ${job.cron}${cronLabel ? ` (${cronLabel}, machine local time)` : ""}`,
    `state:     ${state} · last run ${lastRun}`,
    `config:    ${config.join(" · ")}`,
    "",
    "prompt:",
    job.prompt,
    "",
    "What I want changed:",
    "",
  ].join("\n")
}
