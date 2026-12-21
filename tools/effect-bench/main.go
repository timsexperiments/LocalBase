// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

// Create a disposable root with the same Go lab fixtures as the system suite.
package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"time"

	"github.com/timsexperiments/LocalBase/test/lab"
)

func run() error {
	ctx := context.Background()
	if err := os.Unsetenv("LOCALBASE_E2E_BINARY"); err != nil {
		return err
	}
	w, err := lab.NewWorkspace("")
	if err != nil {
		return err
	}
	defer w.Close()
	if err = w.Build(ctx, false); err != nil {
		return err
	}
	g, err := w.Start(ctx, lab.Options{Parallel: "4", QueueCapacity: 1024, CtxSize: 16384})
	if err != nil {
		return err
	}
	if _, err = g.Stop(10 * time.Second); err != nil {
		return err
	}
	cmd := exec.Command("bun", append([]string{"bench/compare.ts"}, os.Args[1:]...)...)
	cmd.Env = append(os.Environ(), "BENCH_ROOT="+g.Root, "BENCH_KEY="+g.Keys.User, "BENCH_BIN="+w.Bin)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	return cmd.Run()
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
