import { test } from "node:test"
import assert from "node:assert/strict"
import {
  GLYPHS,
  buildJobInfoPayload,
  describeCron,
  durationLabel,
  formatDate,
  formatDateTime,
  groupJobs,
  jobGlyph,
  matchesQuery,
  relativeTime,
  timeoutLabel,
  truncate,
} from "../src/format.ts"
import type { Job, JobListItem } from "../src/types.ts"

const baseJob: Job = {
  version: 1,
  scopeId: "demo-123456789abc",
  slug: "daily",
  name: "Daily",
  cron: "0 9 * * *",
  workdir: "/tmp/project",
  prompt: "Say hello.\nSecond line.",
  lastRunAt: "2026-12-28T08:00:00Z",
  lastRunSource: "scheduled",
  lastRunStatus: "success",
  lastRunExitCode: 0,
}

function listItem(overrides: Partial<JobListItem>): JobListItem {
  return { ...baseJob, status: "success", logPath: "/tmp/log", ...overrides }
}

test("describeCron handles common shapes", () => {
  assert.equal(describeCron("0 9 * * *"), "daily 09:00")
  assert.equal(describeCron("0 9 * * 1"), "Mon 09:00")
  assert.equal(describeCron("30 8 * * 1-5"), "Mon–Fri 08:30")
  assert.equal(describeCron("*/15 * * * *"), "every 15 min")
  assert.equal(describeCron("0 */6 * * *"), "every 6h")
  assert.equal(describeCron("@daily"), "daily 00:00")
  assert.equal(describeCron("0 9,17 * * *"), "daily 09:00, 17:00")
  assert.equal(describeCron("0 0 1 * *"), undefined)
  assert.equal(describeCron("not a cron"), undefined)
  assert.equal(describeCron(""), undefined)
})

test("relativeTime", () => {
  const now = Date.parse("2026-12-30T12:00:00Z")
  assert.equal(relativeTime(undefined, now), "never")
  assert.equal(relativeTime("2026-12-30T11:59:40Z", now), "just now")
  assert.equal(relativeTime("2026-12-30T11:45:00Z", now), "15m ago")
  assert.equal(relativeTime("2026-12-30T06:00:00Z", now), "6h ago")
  assert.equal(relativeTime("2026-12-28T11:00:00Z", now), "2d ago")
  const old = "2026-11-01T10:00:00Z"
  assert.equal(relativeTime(old, now), formatDate(new Date(old)))
})

test("durationLabel", () => {
  assert.equal(durationLabel(1082000), "18m02s")
  assert.equal(durationLabel(45000), "45s")
  assert.equal(durationLabel(400), "<1s")
  assert.equal(durationLabel(3900000), "1h05m")
  assert.equal(durationLabel(-1), "-")
})

test("timeoutLabel", () => {
  assert.equal(timeoutLabel(1800), "30m")
  assert.equal(timeoutLabel(7200), "2h")
  assert.equal(timeoutLabel(90), "90s")
  assert.equal(timeoutLabel(0), "none")
  assert.equal(timeoutLabel(undefined), "none")
})

test("truncate", () => {
  assert.equal(truncate("hello", 10), "hello")
  assert.equal(truncate("hello world", 8), "hello w…")
  assert.equal(truncate("abc", 0), "")
})

test("jobGlyph prefers running, then disabled, then last result", () => {
  assert.equal(jobGlyph(listItem({ status: "running" })), "running")
  assert.equal(jobGlyph(listItem({ disabled: true })), "disabled")
  assert.equal(jobGlyph(listItem({ lastRunStatus: "failed", status: "failed" })), "failed")
  assert.equal(jobGlyph(listItem({ lastRunStatus: "success" })), "ok")
  assert.equal(jobGlyph(listItem({ lastRunStatus: undefined, lastRunAt: undefined, status: "never" })), "never")
  assert.equal(GLYPHS.ok, "✔")
  assert.equal(GLYPHS.disabled, "⏸")
})

test("matchesQuery searches across fields with AND semantics", () => {
  assert.equal(matchesQuery(baseJob, ""), true)
  assert.equal(matchesQuery(baseJob, "daily"), true)
  assert.equal(matchesQuery(baseJob, "daily 09:00"), true)
  assert.equal(matchesQuery(baseJob, "/tmp"), true)
  assert.equal(matchesQuery(baseJob, "weekly"), false)
  assert.equal(matchesQuery({ ...baseJob, agent: "local-assistant" }, "local"), true)
})

test("groupJobs groups by scope preserving order", () => {
  const jobs = [
    listItem({ slug: "a", scopeId: "s1", workdir: "/a" }),
    listItem({ slug: "b", scopeId: "s2", workdir: "/b" }),
    listItem({ slug: "c", scopeId: "s1", workdir: "/a" }),
  ]
  const groups = groupJobs(jobs)
  assert.equal(groups.length, 2)
  assert.deepEqual(
    groups.map((g) => g.scopeId),
    ["s1", "s2"],
  )
  assert.deepEqual(
    groups[0]?.jobs.map((j) => j.slug),
    ["a", "c"],
  )
})

test("buildJobInfoPayload is a self-contained edit request", () => {
  const payload = buildJobInfoPayload(baseJob)
  const lines = payload.split("\n")
  assert.equal(lines[0], "opencode-jobs · edit request")
  assert.ok(payload.includes("id:        daily"))
  assert.ok(payload.includes("scope:     demo-123456789abc"))
  assert.ok(payload.includes("workdir:   /tmp/project"))
  assert.ok(payload.includes("cron:      0 9 * * * (daily 09:00, machine local time)"))
  assert.ok(payload.includes("state:     enabled · last run "))
  assert.ok(payload.includes("success · exit 0 · scheduled"))
  assert.ok(payload.includes("config:    agent default · model default · timeout none · auto-approve on"))
  assert.ok(payload.includes("prompt:\nSay hello.\nSecond line."))
  assert.ok(payload.endsWith("What I want changed:\n"))

  const disabled = buildJobInfoPayload({ ...baseJob, disabled: true, lastRunAt: undefined })
  assert.ok(disabled.includes("state:     disabled · last run never"))

  const configured = buildJobInfoPayload({
    ...baseJob,
    agent: "local-assistant",
    model: "provider/model",
    timeoutSeconds: 1800,
    disableAuto: true,
    archived: true,
    standalone: true,
  })
  assert.ok(
    configured.includes(
      "config:    agent local-assistant · model provider/model · timeout 30m · auto-approve off · archived sessions on · standalone on",
    ),
  )
})

test("formatDateTime", () => {
  // Just check shape; the value is rendered in local time.
  const rendered = formatDateTime("2026-12-28T08:00:00Z")
  assert.match(rendered, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.equal(formatDateTime(undefined), "never")
  assert.equal(formatDateTime("not a date"), "unknown")
})
