package jobs

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/Martins6/opencode-jobs/internal/opencode"
)

// The launchd-shared backend installs a single LaunchAgent per store instead of
// one per job. The agent runs `opencode-jobs __tick` every minute; the tick
// computes which jobs are due from their cron expressions and dispatches them
// through __supervise. Because macOS shows one Background Task Management row
// per LaunchAgent, adding a job this way does not add a row to Login Items &
// Extensions -> Allow in the Background.

const (
	dispatchStateVersion = 1
	dispatchIntervalSecs = 60
)

// dispatchStarter launches a detached supervised run; unit tests replace it.
var dispatchStarter = StartDetached

// TickOptions controls a dispatcher pass.
type TickOptions struct {
	DryRun bool
}

// TickDispatch is one job the dispatcher considered due.
type TickDispatch struct {
	ScopeID string    `json:"scopeId"`
	Slug    string    `json:"slug"`
	Slot    time.Time `json:"slot"`
	Error   string    `json:"error,omitempty"`
}

// TickReport summarizes one dispatcher pass.
type TickReport struct {
	Now        time.Time      `json:"now"`
	Dispatched []TickDispatch `json:"dispatched"`
	Errors     []string       `json:"errors,omitempty"`
	Skipped    string         `json:"skipped,omitempty"`
}

// DispatchLabel returns the LaunchAgent label for the store's shared dispatcher.
// The home-directory hash keeps separate stores (for example a test
// OPENCODE_JOBS_HOME) from colliding on the same LaunchAgent.
func DispatchLabel(store *Store) string {
	sum := sha256.Sum256([]byte(store.Home))
	return "com.opencode.jobs.dispatch." + hex.EncodeToString(sum[:])[:8]
}

func dispatchPlistPath(store *Store) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", DispatchLabel(store)+".plist"), nil
}

func dispatchLogPath(store *Store) string {
	return filepath.Join(store.Home, "dispatch.log")
}

func dispatchStatePath(store *Store) string {
	return filepath.Join(store.Home, "dispatch-state.json")
}

func dispatchLockPath(store *Store) string {
	return filepath.Join(store.Home, "dispatch.lock")
}

func dispatchJobKey(j *Job) string {
	return j.ScopeID + "/" + j.Slug
}

// === state ===

type dispatchState struct {
	Version int               `json:"version"`
	Jobs    map[string]string `json:"jobs"` // "scope/slug" -> RFC3339 last handled slot
}

func loadDispatchState(store *Store) dispatchState {
	state := dispatchState{Version: dispatchStateVersion, Jobs: map[string]string{}}
	data, err := os.ReadFile(dispatchStatePath(store))
	if err != nil {
		return state
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return dispatchState{Version: dispatchStateVersion, Jobs: map[string]string{}}
	}
	if state.Jobs == nil {
		state.Jobs = map[string]string{}
	}
	state.Version = dispatchStateVersion
	return state
}

func saveDispatchState(store *Store, state dispatchState) error {
	if err := os.MkdirAll(store.Home, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeFileAtomic(dispatchStatePath(store), data, 0o600)
}

// recordDispatchBaseline marks every slot up to now as handled for one job. It
// runs at install time so a freshly installed or reinstalled job does not
// immediately catch up on slots that passed before the install.
func recordDispatchBaseline(store *Store, j *Job, now time.Time) error {
	spec, err := ParseCron(j.Cron)
	if err != nil {
		return err
	}
	state := loadDispatchState(store)
	key := dispatchJobKey(j)
	if slot := spec.LatestOnOrBefore(now); slot.IsZero() {
		delete(state.Jobs, key)
	} else {
		state.Jobs[key] = slot.UTC().Format(time.RFC3339)
	}
	return saveDispatchState(store, state)
}

func clearDispatchEntry(store *Store, j *Job) {
	state := loadDispatchState(store)
	key := dispatchJobKey(j)
	if _, ok := state.Jobs[key]; !ok {
		return
	}
	delete(state.Jobs, key)
	_ = saveDispatchState(store, state)
}

// === launchd-shared installer ===

func renderDispatchPlist(bin string, store *Store) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	b.WriteString("<plist version=\"1.0\">\n<dict>\n")
	writePlistKey(&b, "Label")
	writePlistString(&b, DispatchLabel(store))
	writePlistKey(&b, "ProgramArguments")
	b.WriteString("\t<array>\n")
	for _, arg := range []string{bin, "__tick", store.Home} {
		writePlistStringIndent(&b, arg, "\t\t")
	}
	b.WriteString("\t</array>\n")
	writePlistKey(&b, "EnvironmentVariables")
	b.WriteString("\t<dict>\n")
	writePlistKeyIndent(&b, "PATH", "\t\t")
	writePlistStringIndent(&b, opencode.EnhancedPath(os.Getenv("PATH")), "\t\t")
	b.WriteString("\t</dict>\n")
	writePlistKey(&b, "StartInterval")
	b.WriteString(fmt.Sprintf("\t<integer>%d</integer>\n", dispatchIntervalSecs))
	writePlistKey(&b, "RunAtLoad")
	b.WriteString("\t<false/>\n")
	writePlistKey(&b, "ProcessType")
	writePlistString(&b, "Background")
	writePlistKey(&b, "StandardOutPath")
	writePlistString(&b, dispatchLogPath(store))
	writePlistKey(&b, "StandardErrorPath")
	writePlistString(&b, dispatchLogPath(store))
	b.WriteString("</dict>\n</plist>\n")
	return b.String()
}

func installLaunchdShared(j *Job, bin string, store *Store) (*BackendRef, error) {
	plistPath, err := dispatchPlistPath(store)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return nil, err
	}
	uid := strconv.Itoa(os.Getuid())
	label := DispatchLabel(store)
	// Best-effort removal of any previous instance.
	_, _ = runCommand("launchctl", "bootout", "gui/"+uid+"/"+label)
	_, _ = runCommand("launchctl", "bootout", "gui/"+uid, plistPath)
	_, _ = runCommand("launchctl", "unload", plistPath)

	if err := writeFileAtomic(plistPath, []byte(renderDispatchPlist(bin, store)), 0o644); err != nil {
		return nil, err
	}
	if output, err := runCommand("launchctl", "bootstrap", "gui/"+uid, plistPath); err != nil {
		// Older macOS releases still accept the legacy loader.
		if output2, err2 := runCommand("launchctl", "load", "-w", plistPath); err2 != nil {
			return nil, fmt.Errorf("launchctl bootstrap failed: %s; launchctl load failed: %s", output, output2)
		}
	}
	_, _ = runCommand("launchctl", "enable", "gui/"+uid+"/"+label)
	if err := recordDispatchBaseline(store, j, time.Now()); err != nil {
		return nil, err
	}
	return &BackendRef{Name: BackendLaunchdShared, Unit: label, Paths: []string{plistPath}}, nil
}

// otherSharedJobs lists enabled launchd-shared jobs other than j.
func otherSharedJobs(store *Store, j *Job) ([]*Job, error) {
	list, err := store.List(true)
	if err != nil {
		return nil, err
	}
	var out []*Job
	for _, candidate := range list {
		if candidate.Disabled || candidate.Backend != BackendLaunchdShared {
			continue
		}
		if candidate.ScopeID == j.ScopeID && candidate.Slug == j.Slug {
			continue
		}
		out = append(out, candidate)
	}
	return out, nil
}

func uninstallLaunchdShared(j *Job, store *Store) error {
	clearDispatchEntry(store, j)
	others, err := otherSharedJobs(store, j)
	if err != nil {
		return err
	}
	if len(others) > 0 {
		return nil
	}

	plistPath, err := dispatchPlistPath(store)
	if err != nil {
		return err
	}
	uid := strconv.Itoa(os.Getuid())
	label := DispatchLabel(store)
	_, _ = runCommand("launchctl", "bootout", "gui/"+uid+"/"+label)
	_, _ = runCommand("launchctl", "bootout", "gui/"+uid, plistPath)
	_, _ = runCommand("launchctl", "unload", plistPath)
	if err := os.Remove(plistPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func statusLaunchdShared(store *Store) string {
	uid := strconv.Itoa(os.Getuid())
	if _, err := runCommand("launchctl", "print", "gui/"+uid+"/"+DispatchLabel(store)); err == nil {
		return "loaded"
	}
	return "not loaded"
}

// === dispatcher tick ===

// Tick runs one dispatcher pass over every launchd-shared job. A job is due
// when its most recent cron slot is newer than the last slot recorded in the
// dispatch state; slots missed while the machine was asleep are caught up once
// on the next tick, matching launchd's StartCalendarInterval behavior.
func Tick(store *Store, now time.Time, opts TickOptions) TickReport {
	report := TickReport{Now: now, Dispatched: []TickDispatch{}}
	if store == nil || strings.TrimSpace(store.Home) == "" {
		report.Errors = append(report.Errors, "dispatch store home is empty")
		return report
	}

	release, ok, err := acquireDispatchLock(store)
	if err != nil {
		report.Errors = append(report.Errors, "cannot acquire dispatch lock: "+err.Error())
		return report
	}
	if !ok {
		report.Skipped = "another tick is running"
		return report
	}
	defer release()

	list, err := store.List(true)
	if err != nil {
		report.Errors = append(report.Errors, "cannot list jobs: "+err.Error())
		return report
	}

	state := loadDispatchState(store)
	changed := false
	active := make(map[string]struct{})
	for _, job := range list {
		if job.Disabled || job.Backend != BackendLaunchdShared {
			continue
		}
		key := dispatchJobKey(job)
		active[key] = struct{}{}
		spec, err := ParseCron(job.Cron)
		if err != nil {
			report.Errors = append(report.Errors, fmt.Sprintf("%s: %v", key, err))
			continue
		}
		slot := spec.LatestOnOrBefore(now)
		if slot.IsZero() {
			continue
		}

		lastRaw, seen := state.Jobs[key]
		if !seen {
			// First sighting: record the baseline instead of firing for a slot
			// that may have passed while the job was not being dispatched.
			if !opts.DryRun {
				state.Jobs[key] = slot.UTC().Format(time.RFC3339)
				changed = true
			}
			continue
		}
		last, parseErr := time.Parse(time.RFC3339, lastRaw)
		if parseErr == nil && !slot.After(last) {
			continue
		}

		item := TickDispatch{ScopeID: job.ScopeID, Slug: job.Slug, Slot: slot}
		if !opts.DryRun {
			if startErr := dispatchStarter(store.JobPath(job.ScopeID, job.Slug), NewRunID(), "scheduled"); startErr != nil {
				item.Error = startErr.Error()
				report.Errors = append(report.Errors, fmt.Sprintf("%s: %v", key, startErr))
			} else {
				state.Jobs[key] = slot.UTC().Format(time.RFC3339)
				changed = true
			}
		}
		report.Dispatched = append(report.Dispatched, item)
	}

	for key := range state.Jobs {
		if _, ok := active[key]; !ok {
			delete(state.Jobs, key)
			changed = true
		}
	}
	if changed && !opts.DryRun {
		if err := saveDispatchState(store, state); err != nil {
			report.Errors = append(report.Errors, "cannot save dispatch state: "+err.Error())
		}
	}
	return report
}

// acquireDispatchLock guards a tick with a pid lock file. It returns ok=false
// when another live tick holds the lock.
func acquireDispatchLock(store *Store) (func(), bool, error) {
	if err := os.MkdirAll(store.Home, 0o700); err != nil {
		return nil, false, err
	}
	path := dispatchLockPath(store)
	for attempt := 0; attempt < 2; attempt++ {
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			_, _ = fmt.Fprintf(file, "%d\n", os.Getpid())
			_ = file.Close()
			return func() { _ = os.Remove(path) }, true, nil
		}
		if !os.IsExist(err) {
			return nil, false, err
		}
		data, readErr := os.ReadFile(path)
		if readErr == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(data))); convErr == nil && pid > 0 && ProcessAlive(pid) {
				return nil, false, nil
			}
		}
		_ = os.Remove(path)
	}
	return nil, false, nil
}
