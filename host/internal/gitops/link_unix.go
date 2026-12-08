//go:build !windows

package gitops

import "os"

func linkSharedDirectoryOS(srcDir, dstDir string) error {
	return os.Symlink(srcDir, dstDir)
}
