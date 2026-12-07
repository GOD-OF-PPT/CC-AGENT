//go:build !darwin && !windows

package power

type noopInhibitor struct{}

func newPlatformInhibitor() PlatformInhibitor { return noopInhibitor{} }
func (noopInhibitor) AcquirePlatform() error  { return nil }
func (noopInhibitor) ReleasePlatform() error  { return nil }
