/** @jsxImportSource @opentui/solid */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { Accessor } from "solid-js"
import { TextAttributes } from "@opentui/core"
import type { InputRenderable, RGBA, ScrollBoxRenderable } from "@opentui/core"
import { usePlugin } from "@opencode/plugin/tui"
import { getJob, listJobs, setEnabled } from "./cli.ts"
import { copyToClipboard } from "./clipboard.ts"
import {
  GLYPHS,
  buildJobInfoPayload,
  describeCron,
  durationLabel,
  formatDateTime,
  groupJobs,
  jobGlyph,
  matchesQuery,
  relativeTime,
  timeoutLabel,
} from "./format.ts"
import type { Job, JobDetail, JobListItem } from "./types.ts"

type Scope = "project" | "all"
type View = "list" | "detail"

type ListEntry =
  | { kind: "header"; key: string; workdir: string; count: number }
  | { kind: "job"; key: string; job: JobListItem; index: number }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function lastRunGlyph(job: Pick<Job, "lastRunStatus">): string {
  if (job.lastRunStatus === "success") return "✔"
  if (job.lastRunStatus === "failed") return "✖"
  return "•"
}

function padEnd(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length)
}

export function JobsPage() {
  const context = usePlugin()
  const theme = () => context.theme

  const [scope, setScope] = createSignal<Scope>("project")
  const [view, setView] = createSignal<View>("list")
  const [query, setQuery] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  const [projectJobs, setProjectJobs] = createSignal<JobListItem[]>([])
  const [allJobs, setAllJobs] = createSignal<JobListItem[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>()
  const [selected, setSelected] = createSignal(0)
  const [detail, setDetail] = createSignal<JobDetail | undefined>()
  const [detailLoading, setDetailLoading] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const [updatedAt, setUpdatedAt] = createSignal<Date | undefined>()

  let listScroll: ScrollBoxRenderable | undefined
  let detailScroll: ScrollBoxRenderable | undefined
  let searchInput: InputRenderable | undefined
  let loadSeq = 0

  const directory = () => context.location?.directory ?? context.data.location.default().directory

  const jobs = createMemo(() => (scope() === "project" ? projectJobs() : allJobs()))
  const filtered = createMemo(() => jobs().filter((job) => matchesQuery(job, query())))
  const groups = createMemo(() => groupJobs(filtered()))
  const flatJobs = createMemo(() => groups().flatMap((group) => group.jobs))
  const safeSelected = createMemo(() => Math.min(selected(), Math.max(0, flatJobs().length - 1)))
  const selectedJob = createMemo(() => flatJobs()[safeSelected()])

  const entries = createMemo<ListEntry[]>(() => {
    const out: ListEntry[] = []
    let index = 0
    for (const group of groups()) {
      if (scope() === "all") {
        out.push({
          kind: "header",
          key: `h:${group.scopeId}`,
          workdir: group.workdir,
          count: group.jobs.length,
        })
      }
      for (const job of group.jobs) {
        out.push({ kind: "job", key: `j:${job.scopeId}:${job.slug}`, job, index: index++ })
      }
    }
    return out
  })

  async function refresh() {
    const seq = ++loadSeq
    try {
      const dir = directory()
      const [project, all] = await Promise.all([listJobs(dir, false), listJobs(dir, true)])
      if (seq !== loadSeq) return
      setProjectJobs(project)
      setAllJobs(all)
      setError(undefined)
      setUpdatedAt(new Date())
      setNow(Date.now())
    } catch (err) {
      if (seq !== loadSeq) return
      setError(errorText(err))
    } finally {
      if (seq === loadSeq) setLoading(false)
    }
  }

  onMount(() => {
    void refresh()
    const timer = setInterval(() => {
      if (view() === "list" && !busy() && !searching()) void refresh()
    }, 15000)
    onCleanup(() => clearInterval(timer))
  })

  // While the search input is open, switch to a dedicated input mode so the
  // page's letter bindings are not reachable and typing goes to the input.
  createEffect(() => {
    if (!searching()) return
    const pop = context.keymap.mode.push("opencode-jobs.search")
    onCleanup(pop)
  })

  function revealSelection() {
    const scroll = listScroll
    if (!scroll) return
    const index = entries().findIndex((entry) => entry.kind === "job" && entry.index === safeSelected())
    if (index < 0) return
    const target = scroll.getChildren()[index]
    if (!target) return
    const y = target.y - scroll.y
    if (y >= scroll.height) scroll.scrollBy(y - scroll.height + 1)
    if (y < 0) scroll.scrollBy(y)
  }

  createEffect(() => {
    safeSelected()
    entries()
    setTimeout(revealSelection, 0)
  })

  function move(delta: number) {
    const count = flatJobs().length
    if (count === 0) return
    setSelected(Math.max(0, Math.min(count - 1, safeSelected() + delta)))
    setNow(Date.now())
  }

  function scrollDetail(delta: number) {
    detailScroll?.scrollBy(delta)
  }

  function toggleScope() {
    setScope((current) => (current === "project" ? "all" : "project"))
    setSelected(0)
  }

  function clearFilter() {
    setQuery("")
    setSelected(0)
  }

  function startSearch() {
    setSearching(true)
  }

  function goHome() {
    context.ui.router.navigate({ type: "home" })
  }

  async function openDetail() {
    const job = selectedJob()
    if (!job) return
    setView("detail")
    setDetail(undefined)
    setDetailLoading(true)
    try {
      const loaded = await getJob(job, directory(), 10)
      setDetail(loaded)
    } catch (err) {
      setView("list")
      await context.ui.dialog.alert({ title: "opencode-jobs", message: errorText(err) })
    } finally {
      setDetailLoading(false)
    }
  }

  function backToList() {
    setView("list")
    setDetail(undefined)
    setDetailLoading(false)
  }

  function currentJob(): Job | undefined {
    return view() === "detail" ? (detail()?.job ?? selectedJob()) : selectedJob()
  }

  async function toggle() {
    if (busy()) return
    const job = currentJob()
    if (!job) return
    const enabling = Boolean(job.disabled)
    if (!enabling) {
      const confirmed = await context.ui.dialog.confirm({
        title: `Disable ${job.name}?`,
        message: "Its schedule stops until you enable it again. The job definition, logs, and run history are kept.",
        label: { confirm: "Disable", cancel: "Cancel" },
      })
      if (!confirmed) return
    }
    setBusy(true)
    try {
      await setEnabled(job, directory())
      context.ui.toast.show({
        title: "OpenCode Jobs",
        message: enabling ? `Enabled ${job.slug}` : `Disabled ${job.slug}`,
        variant: "success",
      })
      await refresh()
      if (view() === "detail") {
        setDetail(await getJob(job, directory(), 10))
      }
    } catch (err) {
      await context.ui.dialog.alert({ title: "opencode-jobs", message: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  async function copy() {
    if (busy()) return
    const job = currentJob()
    if (!job) return
    setBusy(true)
    try {
      const payload = buildJobInfoPayload(job)
      const copied = await copyToClipboard(payload)
      if (copied) {
        context.ui.toast.show({
          title: "OpenCode Jobs",
          message: "Copied — paste into a new session to change this job",
          variant: "success",
        })
      } else {
        await context.ui.dialog.alert({ title: "Copy failed — copy manually", message: payload })
      }
    } finally {
      setBusy(false)
    }
  }

  async function refreshNow() {
    await refresh()
    if (view() === "detail") {
      const job = detail()?.job
      if (job) {
        try {
          setDetail(await getJob(job, directory(), 10))
        } catch (err) {
          await context.ui.dialog.alert({ title: "opencode-jobs", message: errorText(err) })
        }
      }
    }
  }

  const enabled = () => !busy()
  const inList = () => view() === "list" && !busy()

  context.keymap.layer(() => ({
    commands: [
      { bind: "up", run: () => (view() === "list" ? move(-1) : scrollDetail(-1)), enabled: enabled },
      { bind: "k", run: () => (view() === "list" ? move(-1) : scrollDetail(-1)), enabled: enabled },
      { bind: "down", run: () => (view() === "list" ? move(1) : scrollDetail(1)), enabled: enabled },
      { bind: "j", run: () => (view() === "list" ? move(1) : scrollDetail(1)), enabled: enabled },
      {
        bind: "pagedown",
        run: () => {
          if (view() === "detail") scrollDetail(10)
        },
        enabled: enabled,
      },
      {
        bind: "pageup",
        run: () => {
          if (view() === "detail") scrollDetail(-10)
        },
        enabled: enabled,
      },
      { bind: "return", run: () => void openDetail(), enabled: inList },
      { bind: "tab", run: toggleScope, enabled: inList },
      { bind: "/", run: startSearch, enabled: inList },
      { bind: "e", run: () => void toggle(), enabled: enabled },
      { bind: "c", run: () => void copy(), enabled: enabled },
      { bind: "r", run: () => void refreshNow(), enabled: enabled },
      {
        bind: "escape",
        run: () => {
          if (view() === "detail") backToList()
          else if (query()) clearFilter()
          else goHome()
        },
        enabled: enabled,
      },
      { bind: "q", run: goHome, enabled: enabled },
    ],
  }))

  context.keymap.layer(() => ({
    mode: "opencode-jobs.search",
    commands: [
      {
        bind: "escape",
        run: () => {
          clearFilter()
          setSearching(false)
        },
      },
      { bind: "return", run: () => setSearching(false) },
    ],
  }))

  function glyphColor(job: JobListItem): RGBA {
    switch (jobGlyph(job)) {
      case "running":
        return theme().text.feedback.warning.base
      case "ok":
        return theme().text.feedback.success.base
      case "failed":
        return theme().text.feedback.error.base
      case "disabled":
      case "never":
      default:
        return theme().text.muted
    }
  }

  function metaLine(job: JobListItem): string {
    const parts = [job.slug, describeCron(job.cron) ?? job.cron]
    if (job.lastRunAt) parts.push(`${lastRunGlyph(job)} ${relativeTime(job.lastRunAt, now())}`)
    else parts.push("never run")
    const who = job.agent || "default agent"
    parts.push(job.timeoutSeconds ? `${who} · ${timeoutLabel(job.timeoutSeconds)}` : who)
    return parts.join(" · ")
  }

  function detailField(label: string, value: string) {
    return (
      <text fg={theme().text.base} wrapMode="word">
        <span style={{ fg: theme().text.muted }}>{padEnd(label, 11)}</span>
        {value}
      </text>
    )
  }

  function detailScheduleLine(job: Job): string {
    const label = describeCron(job.cron)
    return `${job.cron}${label ? ` — ${label}` : ""} (machine local time)`
  }

  function detailStateLine(info: JobDetail): string {
    const job = info.job
    const state = job.disabled ? "disabled · no schedule installed" : `enabled · scheduler ${info.backendStatus}`
    return state
  }

  function detailLastRunLine(job: Job): string {
    if (!job.lastRunAt) return "never"
    const parts = [formatDateTime(job.lastRunAt), job.lastRunSource || "manual", job.lastRunStatus || "unknown"]
    if (job.lastRunExitCode !== undefined) parts.push(`exit ${job.lastRunExitCode}`)
    if (job.lastRunError) parts.push(job.lastRunError)
    return parts.join(" · ")
  }

  function detailAgentLine(job: Job): string {
    return [
      job.agent || "default",
      `model ${job.model || "default"}`,
      `timeout ${timeoutLabel(job.timeoutSeconds)}`,
      `auto-approve ${job.disableAuto ? "off" : "on"}`,
    ].join(" · ")
  }

  function detailFlagsLine(job: Job): string | undefined {
    const flags: string[] = [`archived sessions ${job.archived ? "on" : "off"}`]
    if (job.standalone) flags.push("standalone on")
    if (job.continue) flags.push("continue on")
    if (job.session) flags.push(`session ${job.session}`)
    if (job.server) flags.push(`server ${job.server}`)
    if (job.files?.length) flags.push(`files ${job.files.length}`)
    if (job.env && Object.keys(job.env).length > 0) flags.push(`env ${Object.keys(job.env).join(", ")}`)
    return flags.join(" · ")
  }

  const PROMPT_PREVIEW_LINES = 40

  return (
    <box flexDirection="column" flexGrow={1} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
      <Show
        when={view() === "list"}
        fallback={
          <box flexDirection="column" flexGrow={1}>
            <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
              ← {detail()?.job.name ?? selectedJob()?.name ?? "Job"}
            </text>
            <Show when={detailLoading()}>
              <text fg={theme().text.muted}>Loading job…</text>
            </Show>
            <Show when={detail()}>
              {(info: Accessor<JobDetail>) => {
                const job = () => info().job
                const promptLines = () => job().prompt.split("\n")
                const preview = () => promptLines().slice(0, PROMPT_PREVIEW_LINES).join("\n")
                const hidden = () => Math.max(0, promptLines().length - PROMPT_PREVIEW_LINES)
                return (
                  <scrollbox
                    flexGrow={1}
                    scrollbarOptions={{ visible: false }}
                    ref={(r: ScrollBoxRenderable) => {
                      detailScroll = r
                    }}
                  >
                    <box flexDirection="column" paddingTop={1}>
                      <text fg={theme().text.muted} wrapMode="word">
                        {`${job().slug} · ${info().job.disabled ? "disabled" : "enabled"} · ${info().runs.length} recent runs`}
                      </text>
                      <text> </text>
                      {detailField("Schedule", detailScheduleLine(job()))}
                      {detailField("State", detailStateLine(info()))}
                      {detailField("Last run", detailLastRunLine(job()))}
                      {detailField("Agent", detailAgentLine(job()))}
                      <Show when={detailFlagsLine(job())}>
                        {(flags: Accessor<string>) => detailField("Flags", flags())}
                      </Show>
                      {detailField("Workdir", context.ui.format.path(job().workdir))}
                      {detailField("Log", context.ui.format.path(info().logPath))}
                      <text> </text>
                      <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                        Recent runs
                      </text>
                      <Show
                        when={info().runs.length > 0}
                        fallback={<text fg={theme().text.muted}>No runs recorded yet.</text>}
                      >
                        <For each={info().runs}>
                          {(run) => (
                            <text fg={run.status === "success" ? theme().text.base : theme().text.feedback.error.base} wrapMode="none">
                              {`${formatDateTime(run.startedAt)}  ${run.status === "success" ? "✔" : "✖"} ${run.status}  exit ${run.exitCode}  ${durationLabel(run.durationMs)}  ${run.source}`}
                            </text>
                          )}
                        </For>
                      </Show>
                      <text> </text>
                      <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                        Prompt · {job().prompt.length} chars · {promptLines().length} lines
                      </text>
                      <box border={["left"]} borderColor={theme().border.base} paddingLeft={1} marginTop={1}>
                        <text fg={theme().text.base} wrapMode="word">
                          {preview()}
                        </text>
                      </box>
                      <Show when={hidden() > 0}>
                        <text fg={theme().text.muted}>
                          {`… ${hidden()} more lines (c copies the full prompt)`}
                        </text>
                      </Show>
                    </box>
                  </scrollbox>
                )
              }}
            </Show>
          </box>
        }
      >
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
            OpenCode Jobs
          </text>
          <text fg={theme().text.muted}>
            {updatedAt() ? `updated ${formatDateTime(updatedAt()!.toISOString()).slice(11)}` : ""}
          </text>
        </box>

        <box flexDirection="row" gap={2} paddingTop={1}>
          <text
            fg={scope() === "project" ? theme().text.base : theme().text.muted}
            attributes={scope() === "project" ? TextAttributes.BOLD : undefined}
          >
            {`${scope() === "project" ? "▸ " : "  "}This project (${projectJobs().length})`}
          </text>
          <text
            fg={scope() === "all" ? theme().text.base : theme().text.muted}
            attributes={scope() === "all" ? TextAttributes.BOLD : undefined}
          >
            {`${scope() === "all" ? "▸ " : "  "}All projects (${allJobs().length})`}
          </text>
        </box>

        <box flexDirection="row" paddingTop={1}>
          <Show
            when={searching()}
            fallback={
              <text fg={query() ? theme().text.base : theme().text.muted}>
                {query()
                  ? `/${query()}  ·  ${flatJobs().length} of ${jobs().length} shown  ·  / edit · esc clear`
                  : "/ search"}
              </text>
            }
          >
            <text fg={theme().text.muted}>/ </text>
            <input
              flexGrow={1}
              value={query()}
              placeholder="search jobs by name, id, schedule, workdir…"
              placeholderColor={theme().text.faint}
              focusedBackgroundColor={theme().background.raised.base}
              focusedTextColor={theme().text.base}
              cursorColor={theme().text.base}
              onInput={(value: string) => {
                setQuery(value)
                setSelected(0)
              }}
              ref={(r: InputRenderable) => {
                searchInput = r
                setTimeout(() => {
                  if (searchInput && !searchInput.isDestroyed) searchInput.focus()
                }, 1)
              }}
            />
          </Show>
        </box>

        <text fg={theme().border.base}>{"─".repeat(Math.max(10, context.renderer.width - 4))}</text>

        <Show when={error()}>
          {(message: Accessor<string>) => (
            <box flexDirection="column" paddingTop={1}>
              <text fg={theme().text.feedback.error.base} wrapMode="word">
                {message()}
              </text>
              <text fg={theme().text.muted}>r retry · esc back</text>
            </box>
          )}
        </Show>

        <Show when={!error()}>
          <Show when={!loading()} fallback={<text fg={theme().text.muted}>Loading jobs…</text>}>
            <Show
              when={flatJobs().length > 0}
              fallback={
                <box flexDirection="column" paddingTop={1}>
                  <text fg={theme().text.muted}>
                    {query()
                      ? `No jobs match “${query()}”. esc clears the search.`
                      : scope() === "project"
                        ? "No jobs in this project."
                        : "No jobs in any workspace."}
                  </text>
                  <Show when={!query() && scope() === "project" && allJobs().length > 0}>
                    <text fg={theme().text.muted}>
                      {`Press tab to see all projects (${allJobs().length}).`}
                    </text>
                  </Show>
                </box>
              }
            >
              <scrollbox
                flexGrow={1}
                scrollbarOptions={{ visible: false }}
                ref={(r: ScrollBoxRenderable) => {
                  listScroll = r
                }}
              >
                <For each={entries()}>
                  {(entry) =>
                    entry.kind === "header" ? (
                      <box paddingTop={1}>
                        <text fg={theme().text.faint} wrapMode="none">
                          {`${context.ui.format.path(entry.workdir)}  (${entry.count})`}
                        </text>
                      </box>
                    ) : (
                      <box
                        flexDirection="column"
                        backgroundColor={entry.index === safeSelected() ? theme().background.raised.high : undefined}
                        paddingLeft={1}
                        paddingRight={1}
                      >
                        <box flexDirection="row">
                          <text fg={glyphColor(entry.job)}>{`${GLYPHS[jobGlyph(entry.job)]} `}</text>
                          <text
                            fg={entry.job.disabled ? theme().text.muted : theme().text.base}
                            attributes={entry.index === safeSelected() ? TextAttributes.BOLD : undefined}
                            wrapMode="none"
                          >
                            {entry.job.name}
                          </text>
                          <Show when={entry.job.disabled}>
                            <text fg={theme().text.muted}>{"  [disabled]"}</text>
                          </Show>
                          <Show when={entry.job.status === "running"}>
                            <text fg={theme().text.feedback.warning.base}>{"  [running]"}</text>
                          </Show>
                        </box>
                        <box flexDirection="row">
                          <text fg={theme().text.muted} wrapMode="none">
                            {`   ${metaLine(entry.job)}`}
                          </text>
                        </box>
                      </box>
                    )
                  }
                </For>
              </scrollbox>
            </Show>
          </Show>
        </Show>

        <text fg={theme().border.base}>{"─".repeat(Math.max(10, context.renderer.width - 4))}</text>
        <text fg={theme().text.muted} wrapMode="word">
          ↑↓ move · ⏎ detail · e enable/disable · c copy · / search · tab scope · r refresh · esc back
        </text>
      </Show>

      <Show when={view() === "detail"}>
        <text fg={theme().text.muted} wrapMode="word">
          ↑↓ scroll · e enable/disable · c copy · r refresh · esc back
        </text>
      </Show>
    </box>
  )
}
