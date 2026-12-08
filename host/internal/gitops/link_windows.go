//go:build windows

package gitops

import (
	"os"
	"os/exec"
)

func linkSharedDirectoryOS(srcDir, dstDir string) error {
	// Windows Directory Junction (`mklink /J`) works without Administrator privileges!
	cmd := exec.Command("cmd", buildWindowsJunctionArgs(dstDir, srcDir)...)
	if err := cmd.Run(); err == nil {
		return nil
	}
	return os.Symlink(srcDir, dstDir)
}
