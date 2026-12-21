package harness

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/timsexperiments/LocalBase/test/harness/fsguard"
)

// BinaryEnv names a local-base binary the black-box suites run instead of building
// cmd/localbase: the parity gate sets it to the Effect build's compiled binary
// (effect/dist/local-base) so the same tests, asserting the same things, run against it.
// The Effect build has no localbase_lab tag: its lab seams (LOCALBASE_LAB_HOST_FILE,
// LOCALBASE_LAB_DEBUG_ADDR) are on in any build not stamped as a release, so the one binary
// serves as both the plain and the lab build.
const BinaryEnv = "LOCALBASE_E2E_BINARY"

// ExternalBinary is the binary BinaryEnv names, as an absolute path, or "" when the suites
// build the Go one.
func ExternalBinary() string {
	p := os.Getenv(BinaryEnv)
	if p == "" {
		return ""
	}
	if abs, err := filepath.Abs(p); err == nil {
		return abs
	}
	return p
}

// BuildGateway puts the gateway binary under test at out: the binary BinaryEnv names (a
// copy, written through fsguard; removing it leaves the original), or cmd/localbase
// built with go build (with the localbase_lab tag when lab is set, and coverage when
// LOCALBASE_CONTRACT_COVERDIR is set).
func BuildGateway(out string, lab bool) error {
	if ext := ExternalBinary(); ext != "" {
		b, err := os.ReadFile(ext)
		if err != nil {
			return fmt.Errorf("%s: %w", BinaryEnv, err)
		}
		return fsguard.WriteFile(out, b, 0o755)
	}
	args := GoBuildArgs(out)
	if lab {
		args = append([]string{args[0], "-tags", "localbase_lab"}, args[1:]...)
	}
	if b, err := exec.Command("go", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("build: %v %s", err, b)
	}
	return nil
}

// SkipIfExternalBinary skips a test that needs the Go build itself (it builds cmd/localbase
// with its own flags or tags, or reads the Go binary's symbols), when BinaryEnv names another.
func SkipIfExternalBinary(t testing.TB, why string) {
	t.Helper()
	if ExternalBinary() != "" {
		t.Skipf("%s is set: %s", BinaryEnv, why)
	}
}
