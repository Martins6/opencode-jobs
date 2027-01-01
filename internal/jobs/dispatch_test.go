package jobs

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func utcDate(year int, month time.Month, day, hour, minute int) time.Time {
	return time.Date(year, month, day, hour, minute, 0, 0, time.UTC)
}

func TestLatestOnOrBefore(t *testing.T) {
	cases := []struct {
		name string
		cron string
		at   time.Time
		want time.Time
	}{
		{"daily between slots", "0 11,16 * * *", utcDate(2027, 1, 1, 12, 30), utcDate(2027, 1, 1, 11, 0)},
		{"daily exact slot", "0 11,16 * * *", utcDate(2027, 1, 1, 16, 0), utcDate(2027, 1, 1, 16, 0)},
		{"daily just before slot", "0 11,16 * * *", utcDate(2027, 1, 1, 15, 59), utcDate(2027, 1, 1, 11, 0)},
		{"daily yesterday", "0 11,16 * * *", utcDate(2027, 1, 1, 9, 0), utcDate(2026, 12, 31, 16, 0)},
		{"weekly same day after", "0 10 * * 1", utcDate(2027, 1, 4, 12, 0), utcDate(2027, 1, 4, 10, 0)},
		{"weekly earlier in week", "0 10 * * 1", utcDate(2027, 1, 6, 9, 0), utcDate(2027, 1, 4, 10, 0)},
		{"weekly same day before", "0 10 * * 1", utcDate(2027, 1, 4, 8, 0), utcDate(2026, 12, 28, 10, 0)},
		{"dom or dow matches weekday", "0 9 15 * 1", utcDate(2027, 1, 4, 12, 0), utcDate(2027, 1, 4, 9, 0)},
		{"dom or dow matches month day", "0 9 15 * 1", utcDate(2027, 1, 16, 12, 0), utcDate(2027, 1, 15, 9, 0)},
		{"every fifteen minutes", "*/15 * * * *", utcDate(2027, 1, 1, 10, 7), utcDate(2027, 1, 1, 10, 0)},
		{"macro daily at midnight", "@daily", utcDate(2027, 1, 1, 0, 0), utcDate(2027, 1, 1, 0, 0)},
		{"impossible date has no slot", "0 0 30 2 *", utcDate(2027, 1, 1, 0, 0), time.Time{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			spec, err := ParseCron(tc.cron)
			if err != nil {
				t.Fatal(err)
			}
			got := spec.LatestOnOrBefore(tc.at)
			if !got.Equal(tc.want) {
				t.Errorf("LatestOnOrBefore(%s) = %s, want %s", tc.at, got, tc.want)
			}
		})
	}
}

func saveDispatchTestJob(t *testing.T, store *Store, slug, cron, backend string) *Job {
	t.Helper()
	workdir := t.TempDir()
	job := &Job{
		Slug:    slug,
		Name:    slug,
		Cron:    cron,
		Workdir: workdir,
		Prompt:  "hello",
		ScopeID: DeriveScopeID(workdir),
		Backend: backend,
	}
	job.Normalize()
	if err := store.Save(job); err != nil {
		t.Fatal(err)
	}
	return job
}

func stubDispatchStarter(t *testing.T, fn func(jobPath, runID, source string) error) *[]string {
	t.Helper()
	var calls []string
	original := dispatchStarter
	dispatchStarter = func(jobPath, runID, source string) error {
		calls = append(calls, jobPath+"|"+source)
		if fn != nil {
			return fn(jobPath, runID, source)
		}
		return nil
	}
	t.Cleanup(func() { dispatchStarter = original })
	return &calls
}

func TestTickDispatchesDueSharedJobs(t *testing.T) {
	store := &Store{Home: t.TempDir()}
	shared := saveDispatchTestJob(t, store, "shared", "0 9 * * *", BackendLaunchdShared)
	saveDispatchTestJob(t, store, "legacy", "0 9 * * *", BackendLaunchd)
	disabled := saveDispatchTestJob(t, store, "off", "0 9 * * *", BackendLaunchdShared)
	disabled.Disabled = true
	if err := store.Save(disabled); err != nil {
		t.Fatal(err)
	}
	calls := stubDispatchStarter(t, nil)

	if err := recordDispatchBaseline(store, shared, utcDate(2027, 1, 1, 8, 0)); err != nil {
		t.Fatal(err)
	}

	// Before the slot: nothing is due.
	report := Tick(store, utcDate(2027, 1, 1, 8, 30), TickOptions{})
	if len(report.Dispatched) != 0 || len(*calls) != 0 {
		t.Fatalf("unexpected dispatch before slot: %+v, calls=%v", report, *calls)
	}

	// Just after 09:00: the shared job fires once; legacy and disabled are ignored.
	report = Tick(store, utcDate(2027, 1, 1, 9, 0).Add(5*time.Second), TickOptions{})
	if len(report.Dispatched) != 1 || len(*calls) != 1 {
		t.Fatalf("expected one dispatch, got %+v calls=%v", report, *calls)
	}
	if report.Dispatched[0].Slug != "shared" || !report.Dispatched[0].Slot.Equal(utcDate(2027, 1, 1, 9, 0)) {
		t.Fatalf("unexpected dispatch entry: %+v", report.Dispatched[0])
	}
	if want := store.JobPath(shared.ScopeID, shared.Slug) + "|scheduled"; (*calls)[0] != want {
		t.Fatalf("starter called with %q, want %q", (*calls)[0], want)
	}

	// Same minute again: no duplicate dispatch.
	report = Tick(store, utcDate(2027, 1, 1, 9, 0).Add(40*time.Second), TickOptions{})
	if len(report.Dispatched) != 0 || len(*calls) != 1 {
		t.Fatalf("duplicate dispatch in same slot: %+v calls=%v", report, *calls)
	}

	// Two days later with no ticks in between: one catch-up run for the latest slot.
	report = Tick(store, utcDate(2027, 1, 3, 12, 0), TickOptions{})
	if len(report.Dispatched) != 1 || len(*calls) != 2 {
		t.Fatalf("expected one catch-up dispatch, got %+v calls=%v", report, *calls)
	}
	if !report.Dispatched[0].Slot.Equal(utcDate(2027, 1, 3, 9, 0)) {
		t.Fatalf("catch-up slot = %s, want 2027-01-03 09:00", report.Dispatched[0].Slot)
	}
	if len(report.Errors) != 0 {
		t.Fatalf("unexpected errors: %v", report.Errors)
	}
}

func TestTickEstablishesBaselineForNewJobs(t *testing.T) {
	store := &Store{Home: t.TempDir()}
	job := saveDispatchTestJob(t, store, "fresh", "0 9 * * *", BackendLaunchdShared)
	calls := stubDispatchStarter(t, nil)

	// First sighting records the baseline and does not dispatch.
	report := Tick(store, utcDate(2027, 1, 1, 9, 0), TickOptions{})
	if len(report.Dispatched) != 0 || len(*calls) != 0 {
		t.Fatalf("new job dispatched on first sighting: %+v calls=%v", report, *calls)
	}
	state := loadDispatchState(store)
	entry, ok := state.Jobs[dispatchJobKey(job)]
	if !ok || entry != "2027-01-01T09:00:00Z" {
		t.Fatalf("baseline not recorded: %+v", state.Jobs)
	}

	// The next day's slot dispatches normally.
	report = Tick(store, utcDate(2027, 1, 2, 9, 0), TickOptions{})
	if len(report.Dispatched) != 1 || len(*calls) != 1 {
		t.Fatalf("expected next-day dispatch, got %+v calls=%v", report, *calls)
	}
}

func TestTickDryRunDoesNotDispatchOrMutate(t *testing.T) {
	store := &Store{Home: t.TempDir()}
	job := saveDispatchTestJob(t, store, "shared", "0 9 * * *", BackendLaunchdShared)
	calls := stubDispatchStarter(t, nil)
	if err := recordDispatchBaseline(store, job, utcDate(2027, 1, 1, 8, 0)); err != nil {
		t.Fatal(err)
	}

	report := Tick(store, utcDate(2027, 1, 1, 9, 0).Add(time.Second), TickOptions{DryRun: true})
	if len(report.Dispatched) != 1 || len(*calls) != 0 {
		t.Fatalf("dry run should report but not dispatch: %+v calls=%v", report, *calls)
	}
	if got := loadDispatchState(store).Jobs[dispatchJobKey(job)]; got != "2026-12-31T09:00:00Z" {
		t.Fatalf("dry run mutated state: last slot = %q", got)
	}

	// A real tick afterwards still sees the job as due.
	report = Tick(store, utcDate(2027, 1, 1, 9, 0).Add(20*time.Second), TickOptions{})
	if len(report.Dispatched) != 1 || len(*calls) != 1 {
		t.Fatalf("expected real dispatch after dry run, got %+v calls=%v", report, *calls)
	}
}

func TestTickRetriesFailedDispatch(t *testing.T) {
	store := &Store{Home: t.TempDir()}
	job := saveDispatchTestJob(t, store, "shared", "0 9 * * *", BackendLaunchdShared)
	attempts := 0
	calls := stubDispatchStarter(t, func(jobPath, runID, source string) error {
		attempts++
		if attempts == 1 {
			return errors.New("spawn failed")
		}
		return nil
	})
	if err := recordDispatchBaseline(store, job, utcDate(2027, 1, 1, 8, 0)); err != nil {
		t.Fatal(err)
	}

	report := Tick(store, utcDate(2027, 1, 1, 9, 0).Add(time.Second), TickOptions{})
	if len(report.Dispatched) != 1 || report.Dispatched[0].Error == "" || len(report.Errors) != 1 {
		t.Fatalf("expected dispatch failure, got %+v", report)
	}
	if len(*calls) != 1 {
		t.Fatalf("expected one attempt, got %d", len(*calls))
	}

	// The slot was not consumed, so the next tick retries.
	report = Tick(store, utcDate(2027, 1, 1, 9, 0).Add(30*time.Second), TickOptions{})
	if len(report.Dispatched) != 1 || report.Dispatched[0].Error != "" || len(report.Errors) != 0 {
		t.Fatalf("expected retry success, got %+v", report)
	}
	if attempts != 2 || len(*calls) != 2 {
		t.Fatalf("expected two attempts, got %d", attempts)
	}

	// Once handled, no further attempts.
	report = Tick(store, utcDate(2027, 1, 1, 9, 0).Add(50*time.Second), TickOptions{})
	if len(report.Dispatched) != 0 || attempts != 2 {
		t.Fatalf("expected no further dispatch, got %+v attempts=%d", report, attempts)
	}
}

func TestUninstallSharedKeepsAgentWhileOtherJobsRemain(t *testing.T) {
	store := &Store{Home: t.TempDir()}
	first := saveDispatchTestJob(t, store, "first", "0 9 * * *", BackendLaunchdShared)
	second := saveDispatchTestJob(t, store, "second", "0 9 * * *", BackendLaunchdShared)
	if err := recordDispatchBaseline(store, first, utcDate(2027, 1, 1, 8, 0)); err != nil {
		t.Fatal(err)
	}
	if err := recordDispatchBaseline(store, second, utcDate(2027, 1, 1, 8, 0)); err != nil {
		t.Fatal(err)
	}

	// Removing one of two shared jobs must not touch the LaunchAgent.
	if err := Uninstall(first, store); err != nil {
		t.Fatalf("uninstall first: %v", err)
	}
	state := loadDispatchState(store)
	if _, ok := state.Jobs[dispatchJobKey(first)]; ok {
		t.Fatalf("state entry for first was not cleared: %+v", state.Jobs)
	}
	if _, ok := state.Jobs[dispatchJobKey(second)]; !ok {
		t.Fatalf("state entry for second was removed: %+v", state.Jobs)
	}
}

func TestRenderDispatchPlist(t *testing.T) {
	store := &Store{Home: "/tmp/ocj-home"}
	plist := renderDispatchPlist("/usr/local/bin/opencode-jobs", store)
	for _, want := range []string{
		"<string>" + DispatchLabel(store) + "</string>",
		"<string>/usr/local/bin/opencode-jobs</string>",
		"<string>__tick</string>",
		"<string>/tmp/ocj-home</string>",
		"<key>StartInterval</key>",
		"<integer>60</integer>",
		"<key>RunAtLoad</key>",
		"<false/>",
		"<string>/tmp/ocj-home/dispatch.log</string>",
		"<key>PATH</key>",
	} {
		if !strings.Contains(plist, want) {
			t.Errorf("plist missing %q\n%s", want, plist)
		}
	}
	if DispatchLabel(&Store{Home: "/tmp/other"}) == DispatchLabel(store) {
		t.Fatal("distinct stores must not share a dispatcher label")
	}
}
