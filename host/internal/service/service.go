package service

const (
	ServiceName        = "CC-AGENT-Host"
	ServiceDisplayName = "CC-AGENT Local Host Agent"
	ServiceDescription = "Outbound WSS agent connecting local coding CLIs and PTY to CC-AGENT Cloud."
)

type InstallOptions struct {
	BinaryPath string
	ConfigPath string
	Username   string // Windows: .\<User> (D39); optional
	Password   string // Windows service account password if supplied
}

type StatusInfo struct {
	Installed bool
	Running   bool
	Details   string
}
