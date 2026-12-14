//go:build !windows

package rpc

func freshSystemPathDirs() []string {
	return nil
}
