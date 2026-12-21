package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// treeOf lists every path under dir with its size and mode, so a preview can be shown to leave it as it was.
func treeOf(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		out[p] = info.Mode().String() + " " + info.ModTime().String() + " " + fmt.Sprint(info.Size())
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// reset and uninstall --dry-run say what they'd do and touch nothing, as TS's preview does.
func TestMaintenanceDryRunPreviews(t *testing.T) {
	r := readCopyRoot(t)
	readCopyFixture(t, r, "left", false)
	readCopyFixture(t, r, "reading", true)
	if err := os.MkdirAll(r+"-backups", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(r+"-backups", "b.tar"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := treeOf(t, r)
	type preview struct {
		Action                string
		DryRun                bool
		Root                  string
		Service               string
		Remove                []string
		Recursive             bool
		BackupsLeftBehind     string
		PrivateCopiesToRemove int
		ActiveCopiesRetained  int
	}
	run := func(action string) (preview, string) {
		t.Helper()
		code, out := runApp(t, "--root", r, "--json", action, "--dry-run")
		if code != 0 {
			t.Fatalf("%s --dry-run: %d %s", action, code, out)
		}
		line, rest, _ := strings.Cut(out, "\n")
		var env struct {
			OK   bool
			Data preview
		}
		if err := json.Unmarshal([]byte(line), &env); err != nil || !env.OK {
			t.Fatalf("%s --dry-run: %v %s", action, err, out)
		}
		return env.Data, rest
	}

	reset, said := run("reset")
	backups := backupsLeftBehind(reset.Root)
	if backups == "" {
		t.Fatalf("fixture: no backups seen under %s", reset.Root)
	}
	db := filepath.Join(reset.Root, "local-base.db")
	wantRemove := []string{db, db + "-wal", db + "-shm", db + "-journal", db + "-wal-owner", db + "-wal-owner.tmp"}
	if reset.Action != "reset" || !reset.DryRun || reset.Service != "none" || reset.Recursive ||
		strings.Join(reset.Remove, "|") != strings.Join(wantRemove, "|") || reset.BackupsLeftBehind != backups ||
		reset.PrivateCopiesToRemove != 0 || reset.ActiveCopiesRetained != 0 {
		t.Errorf("reset preview: %+v", reset)
	}
	for _, want := range []string{
		"Preview only. Managed service action: none.",
		"Replace the database including keys and settings with defaults, keeping model files: " + reset.Root,
		"Backups remain at " + backups + ". They may contain secrets.",
		"The executable and external client settings remain. Review local-base backup --dry-run first.",
	} {
		if !strings.Contains(said, want) {
			t.Errorf("reset preview says %q, not %q", said, want)
		}
	}

	un, said := run("uninstall")
	if un.Action != "uninstall" || !un.DryRun || un.Service != "none" || !un.Recursive ||
		len(un.Remove) != 1 || un.Remove[0] != un.Root || un.BackupsLeftBehind != backups ||
		un.PrivateCopiesToRemove != 1 || un.ActiveCopiesRetained != 1 {
		t.Errorf("uninstall preview: %+v", un)
	}
	if !strings.Contains(said, "Delete the entire root including models, logs, keys and settings: "+un.Root) {
		t.Errorf("uninstall preview says %q", said)
	}

	after := treeOf(t, r)
	if len(before) != len(after) {
		t.Errorf("previews changed the root: %d paths before, %d after", len(before), len(after))
	}
	var changed []string
	for p, v := range before {
		if after[p] != v {
			changed = append(changed, p)
		}
	}
	sort.Strings(changed)
	if len(changed) > 0 {
		t.Errorf("previews changed %v", changed)
	}
	// Both private copies are still there.
	if code, out := runApp(t, "--root", r, "--json", "uninstall", "--dry-run"); code != 0 || !strings.Contains(out, `"privateCopiesToRemove":1`) {
		t.Errorf("copies after previews: %d %s", code, out)
	}
}

// --dry-run and --yes together is refused before anything happens, and a real run still works.
func TestMaintenanceDryRunWithYesRefused(t *testing.T) {
	r := readCopyRoot(t)
	for _, action := range []string{"reset", "uninstall"} {
		code, out := runApp(t, "--root", r, "--json", action, "--dry-run", "--yes")
		if code == 0 || !strings.Contains(out, "Choose either --dry-run or --yes.") || !strings.Contains(out, `"invalid_input"`) {
			t.Errorf("%s --dry-run --yes: %d %s", action, code, out)
		}
		if _, err := os.Stat(r); err != nil {
			t.Fatalf("%s --dry-run --yes touched the root: %v", action, err)
		}
	}
	if code, out := runApp(t, "--root", r, "--json", "reset", "--yes"); code != 0 || !strings.Contains(out, `"reset":true`) {
		t.Fatalf("reset --yes: %d %s", code, out)
	}
	if code, out := runApp(t, "--root", r, "--json", "uninstall", "--yes"); code != 0 || !strings.Contains(out, `"removed":true`) {
		t.Fatalf("uninstall --yes: %d %s", code, out)
	}
	if _, err := os.Stat(r); !os.IsNotExist(err) {
		t.Fatalf("uninstall --yes left the root: %v", err)
	}
}
