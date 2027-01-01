package cli

import (
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/Martins6/opencode-jobs/internal/jobs"
)

// disable removes the job's scheduler entry but keeps the job definition,
// logs, and run history. The job can still be run manually with `run`.
func (a *App) disable(args []string) error {
	fs := newFlagSet("disable")
	all := fs.Bool("all", false, "search every workspace")
	jsonOut := fs.Bool("json", false, "output JSON")
	help, err := parseFlags(fs, args)
	if err != nil {
		return err
	}
	if help {
		printDisableUsage(a.Out)
		return nil
	}
	if fs.NArg() != 1 {
		return errors.New("usage: opencode-jobs disable <job-id> [--all]")
	}
	job, err := a.findJob(fs.Arg(0), *all)
	if err != nil {
		return err
	}

	changed := false
	if !job.Disabled {
		if a.Store.IsRunning(job) {
			return fmt.Errorf("job %s is running; wait for it to finish before disabling", job.Slug)
		}
		if err := jobs.Uninstall(job, a.Store); err != nil {
			return err
		}
		job.Disabled = true
		job.UpdatedAt = time.Now().UTC()
		if err := a.Store.Save(job); err != nil {
			// Best effort: put the previous scheduler entry back.
			job.Disabled = false
			if bin, binErr := jobs.SelfPath(); binErr == nil {
				_, _ = jobs.Install(job, bin, a.Store)
			}
			return err
		}
		changed = true
	}

	if a.JSON || *jsonOut {
		return a.writeJSON(map[string]any{"success": true, "job": job, "changed": changed})
	}
	if changed {
		fmt.Fprintf(a.Out, "Disabled job %s (schedule removed; definition, logs, and run history kept)\n", job.Slug)
		fmt.Fprintf(a.Out, "Re-enable it with: opencode-jobs enable %s\n", job.Slug)
	} else {
		fmt.Fprintf(a.Out, "Job %s is already disabled.\n", job.Slug)
	}
	return nil
}

// enable reinstalls the scheduler entry for a disabled job with the current
// binary and clears the disabled flag.
func (a *App) enable(args []string) error {
	fs := newFlagSet("enable")
	all := fs.Bool("all", false, "search every workspace")
	jsonOut := fs.Bool("json", false, "output JSON")
	help, err := parseFlags(fs, args)
	if err != nil {
		return err
	}
	if help {
		printEnableUsage(a.Out)
		return nil
	}
	if fs.NArg() != 1 {
		return errors.New("usage: opencode-jobs enable <job-id> [--all]")
	}
	job, err := a.findJob(fs.Arg(0), *all)
	if err != nil {
		return err
	}

	changed := false
	var ref *jobs.BackendRef
	if job.Disabled {
		bin, err := jobs.SelfPath()
		if err != nil {
			return err
		}
		ref, err = jobs.Install(job, bin, a.Store)
		if err != nil {
			return err
		}
		job.Disabled = false
		job.Backend = ref.Name
		job.Unit = ref.Unit
		job.InstalledBinary = bin
		job.UpdatedAt = time.Now().UTC()
		if err := a.Store.Save(job); err != nil {
			_ = jobs.Uninstall(job, a.Store)
			return err
		}
		changed = true
	}

	if a.JSON || *jsonOut {
		payload := map[string]any{"success": true, "job": job, "changed": changed}
		if ref != nil {
			payload["scheduler"] = ref
		}
		return a.writeJSON(payload)
	}
	if changed {
		fmt.Fprintf(a.Out, "Enabled job %s (%s %s)\n", job.Slug, ref.Name, ref.Unit)
	} else {
		fmt.Fprintf(a.Out, "Job %s is already enabled.\n", job.Slug)
	}
	return nil
}

func printDisableUsage(out io.Writer) {
	fmt.Fprint(out, `Usage: opencode-jobs disable <job-id> [--all] [--json]

Removes the job's scheduler entry while keeping the job definition, logs, and
run history. Use 'opencode-jobs enable' to schedule it again.
`)
}

func printEnableUsage(out io.Writer) {
	fmt.Fprint(out, `Usage: opencode-jobs enable <job-id> [--all] [--json]

Reinstalls the scheduler entry for a disabled job using the current binary.
The job runs on its cron schedule again.
`)
}
