/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { JobsPage } from "./jobs-page.tsx"

type Context = ReturnType<typeof usePlugin>

function onJobsPage(context: Context): boolean {
  const route = context.ui.router.current()
  return route.type === "plugin" && route.name === "jobs"
}

export default Plugin.define({
  id: "opencode-jobs.tui",
  setup(context: Context) {
    const unregisterRoute = context.ui.router.register({
      name: "jobs",
      render: () => <JobsPage />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 20,
      commands: [
        {
          id: "opencode-jobs.tui.open",
          title: "OpenCode Jobs: browse jobs",
          description: "List, search, enable, disable, and copy opencode-jobs scheduled jobs",
          group: "OpenCode Jobs",
          palette: true,
          slash: { name: "jobs" },
          enabled: () => !onJobsPage(context),
          run: () => {
            context.ui.router.navigate({ type: "plugin", name: "jobs" })
          },
        },
      ],
    }))

    return () => {
      unregisterRoute()
    }
  },
})
