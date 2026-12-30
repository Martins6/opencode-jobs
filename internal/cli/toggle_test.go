package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Martins6/opencode-jobs/internal/jobs"
)

// setupToggleEnv prepares an isolated store with one installed-less job named
// "daily" in the current scope, plus a fake crontab so the cron backend can be
// exercised without touching the real system crontab.
func setupToggleEnv(t *testing.T) (*jobs.Store, *jobs.Job, string) {
	t.Helper()
	t.Setenv("OPENCODE_JOBS_HOME", t.TempDir())
	workdir, err := jobs.ResolveWorkdir(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	prev, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(workdir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(prev) })

	cronStore := fakeCrontab(t)
	t.Setenv("OPENCODE_JOBS_BACKEND", "cron")

	store, err := jobs.NewStore()
	if err != nil {
		t.Fatal(err)
	}
	job := &jobs.Job{
		Slug:    "daily",
		Name:    "Daily",
		Cron:    "0 9 * * *",
		Workdir: workdir,
		Prompt:  "hello",
		ScopeID: jobs.DeriveScopeID(workdir),
	}
	job.Normalize()
	if err := store.Save(job); err != nil {
		t.Fatal(err)
	}
	return store, job, cronStore
}

// fakeCrontab installs a `crontab` shim on PATH backed by a temp file and
// returns the file path.
func fakeCrontab(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	store := filepath.Join(dir, "crontab.txt")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = \"-l\" ]; then\n" +
		"  if [ -f '" + store + "' ]; then cat '" + store + "'; else exit 1; fi\n" +
		"else\n" +
		"  cat \"$1\" > '" + store + "'\n" +
		"fi\n"
	bin := filepath.Join(dir, "crontab")
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return store
}

func runCLI(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := Run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

type toggleResult struct {
	Success   bool             `json:"success"`
	Changed   bool             `json:"changed"`
	Job       jobs.Job         `json:"job"`
	Scheduler *jobs.BackendRef `json:"scheduler"`
	Error     string           `json:"error"`
}

func TestDisableEnableCycle(t *testing.T) {
	store, job, cronStore := setupToggleEnv(t)
	key := job.ScopeID + "." + job.Slug

	// Disable: the job has no scheduler entry yet, so nothing is uninstalled.
	code, out, errOut := runCLI(t, "disable", "daily", "--json")
	if code != 0 {
		t.Fatalf("disable exit=%d stderr=%s stdout=%s", code, errOut, out)
	}
	var disabled toggleResult
	if err := json.Unmarshal([]byte(out), &disabled); err != nil {
		t.Fatalf("disable JSON: %v\n%s", err, out)
	}
	if !disabled.Success || !disabled.Changed || !disabled.Job.Disabled {
		t.Fatalf("disable result = %+v", disabled)
	}
	loaded, err := store.Load(job.ScopeID, "daily")
	if err != nil {
		t.Fatal(err)
	}
	if !loaded.Disabled {
		t.Fatal("job file was not marked disabled")
	}

	// list and get surface the disabled state.
	_, out, _ = runCLI(t, "list", "--json")
	if !strings.Contains(out, `"status": "disabled"`) {
		t.Fatalf("list --json does not report disabled: %s", out)
	}
	_, out, _ = runCLI(t, "get", "daily", "--json")
	if !strings.Contains(out, `"backendStatus": "disabled"`) {
		t.Fatalf("get --json does not report disabled backend: %s", out)
	}

	// A second disable is a reported no-op.
	code, out, _ = runCLI(t, "disable", "daily", "--json")
	if code != 0 {
		t.Fatalf("second disable exit=%d", code)
	}
	var again toggleResult
	if err := json.Unmarshal([]byte(out), &again); err != nil {
		t.Fatal(err)
	}
	if again.Changed {
		t.Fatal("second disable should not change anything")
	}

	// Enable installs the scheduler entry with the cron backend.
	code, out, errOut = runCLI(t, "enable", "daily", "--json")
	if code != 0 {
		t.Fatalf("enable exit=%d stderr=%s stdout=%s", code, errOut, out)
	}
	var enabled toggleResult
	if err := json.Unmarshal([]byte(out), &enabled); err != nil {
		t.Fatalf("enable JSON: %v\n%s", err, out)
	}
	if !enabled.Changed || enabled.Job.Disabled || enabled.Job.Backend != "cron" || enabled.Scheduler == nil {
		t.Fatalf("enable result = %+v", enabled)
	}
	crontab, err := os.ReadFile(cronStore)
	if err != nil {
		t.Fatalf("crontab was not written: %v", err)
	}
	if !strings.Contains(string(crontab), "# BEGIN opencode-jobs:"+key) {
		t.Fatalf("crontab missing job block:\n%s", crontab)
	}
	_, out, _ = runCLI(t, "get", "daily", "--json")
	if !strings.Contains(out, `"backendStatus": "installed"`) {
		t.Fatalf("get --json after enable: %s", out)
	}

	// Disable again removes the scheduled block but keeps the job file.
	code, out, errOut = runCLI(t, "disable", "daily", "--json")
	if code != 0 {
		t.Fatalf("disable exit=%d stderr=%s stdout=%s", code, errOut, out)
	}
	crontab, err = os.ReadFile(cronStore)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(crontab), "# BEGIN opencode-jobs:"+key) {
		t.Fatalf("crontab still has the job block after disable:\n%s", crontab)
	}
	if _, err := store.Load(job.ScopeID, "daily"); err != nil {
		t.Fatalf("job file lost after disable: %v", err)
	}
}

func TestDisableRefusesRunningJob(t *testing.T) {
	store, job, _ := setupToggleEnv(t)
	release, err := store.AcquireLock(job, jobs.LockInfo{PID: os.Getpid(), RunID: "test", Source: "manual"})
	if err != nil {
		t.Fatal(err)
	}
	defer release()

	code, out, _ := runCLI(t, "disable", "daily", "--json")
	if code == 0 {
		t.Fatalf("disable should fail for a running job: %s", out)
	}
	if !strings.Contains(out, "running") {
		t.Fatalf("error should mention running: %s", out)
	}
	loaded, err := store.Load(job.ScopeID, "daily")
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Disabled {
		t.Fatal("running job was marked disabled")
	}
}

func TestUpdateKeepsDisabledJobDisabled(t *testing.T) {
	_, _, cronStore := setupToggleEnv(t)
	if code, out, errOut := runCLI(t, "disable", "daily", "--json"); code != 0 {
		t.Fatalf("disable exit=%d stderr=%s stdout=%s", code, errOut, out)
	}

	code, out, errOut := runCLI(t, "update", "daily", "--cron", "0 10 * * *", "--json")
	if code != 0 {
		t.Fatalf("update exit=%d stderr=%s stdout=%s", code, errOut, out)
	}
	var updated toggleResult
	if err := json.Unmarshal([]byte(out), &updated); err != nil {
		t.Fatalf("update JSON: %v\n%s", err, out)
	}
	if !updated.Job.Disabled {
		t.Fatalf("update re-enabled a disabled job: %+v", updated)
	}
	if updated.Job.Cron != "0 10 * * *" {
		t.Fatalf("cron not updated: %q", updated.Job.Cron)
	}
	if updated.Job.Backend != "" {
		t.Fatalf("update installed a scheduler entry for a disabled job: %q", updated.Job.Backend)
	}
	if _, err := os.Stat(cronStore); err == nil {
		data, _ := os.ReadFile(cronStore)
		if strings.Contains(string(data), "opencode-jobs") {
			t.Fatalf("crontab was touched by update on a disabled job:\n%s", data)
		}
	}
	_, out, _ = runCLI(t, "update", "daily", "--name", "Daily renamed")
	if !strings.Contains(out, "still disabled") {
		t.Fatalf("update text output should mention disabled: %s", out)
	}
}

func TestReinstallSkipsDisabledJobs(t *testing.T) {
	_, job, cronStore := setupToggleEnv(t)
	if code, out, errOut := runCLI(t, "disable", "daily", "--json"); code != 0 {
		t.Fatalf("disable exit=%d stderr=%s stdout=%s", code, errOut, out)
	}

	code, out, errOut := runCLI(t, "reinstall", "--all", "--json")
	if code != 0 {
		t.Fatalf("reinstall exit=%d stderr=%s stdout=%s", code, errOut, out)
	}
	var payload struct {
		Success bool `json:"success"`
		Jobs    []struct {
			Slug    string `json:"slug"`
			Skipped bool   `json:"skipped"`
			Reason  string `json:"reason"`
			Success bool   `json:"success"`
		} `json:"jobs"`
	}
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("reinstall JSON: %v\n%s", err, out)
	}
	if len(payload.Jobs) != 1 || !payload.Jobs[0].Skipped || payload.Jobs[0].Reason != "disabled" {
		t.Fatalf("reinstall should skip the disabled job: %+v", payload)
	}
	if _, err := os.Stat(cronStore); err == nil {
		data, _ := os.ReadFile(cronStore)
		if strings.Contains(string(data), "# BEGIN opencode-jobs:"+job.ScopeID+"."+job.Slug) {
			t.Fatalf("reinstall installed a disabled job:\n%s", data)
		}
	}

	// Explicitly naming a disabled job also skips it.
	code, out, _ = runCLI(t, "reinstall", "daily", "--json")
	if code != 0 {
		t.Fatalf("reinstall daily exit=%d out=%s", code, out)
	}
	if !strings.Contains(out, `"skipped": true`) {
		t.Fatalf("reinstall daily should skip: %s", out)
	}
}

func TestDoctorAndCleanupShowDisabled(t *testing.T) {
	setupToggleEnv(t)
	if code, out, errOut := runCLI(t, "disable", "daily", "--json"); code != 0 {
		t.Fatalf("disable exit=%d stderr=%s stdout=%s", code, errOut, out)
	}

	code, out, errOut := runCLI(t, "doctor", "--json")
	if code != 0 && out == "" {
		t.Fatalf("doctor exit=%d stderr=%s", code, errOut)
	}
	var report struct {
		Jobs []struct {
			Slug   string   `json:"slug"`
			Status string   `json:"status"`
			Issues []string `json:"issues"`
		} `json:"jobs"`
	}
	if err := json.Unmarshal([]byte(out), &report); err != nil {
		t.Fatalf("doctor JSON: %v\n%s", err, out)
	}
	if len(report.Jobs) != 1 {
		t.Fatalf("doctor jobs = %+v", report.Jobs)
	}
	if report.Jobs[0].Status != "disabled" {
		t.Fatalf("doctor status = %q, want disabled", report.Jobs[0].Status)
	}
	if len(report.Jobs[0].Issues) != 0 {
		t.Fatalf("disabled job should have no issues, got %v", report.Jobs[0].Issues)
	}

	code, out, _ = runCLI(t, "cleanup", "--json")
	if code != 0 {
		t.Fatalf("cleanup exit=%d out=%s", code, out)
	}
	if !strings.Contains(out, `"status": "disabled"`) {
		t.Fatalf("cleanup should report disabled: %s", out)
	}
}
