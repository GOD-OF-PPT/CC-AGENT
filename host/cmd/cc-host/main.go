package main

import (
	"fmt"
	"os"
	"runtime"

	"cc-agent/host/internal/protocol"
)

const HostVersion = "0.1.0"

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "version" || os.Args[1] == "--version") {
		fmt.Printf("cc-host %s (protocol %s, %s/%s)\n", HostVersion, protocol.ProtocolVersion, runtime.GOOS, runtime.GOARCH)
		return
	}
	fmt.Printf("cc-host %s (protocol %s)\n", HostVersion, protocol.ProtocolVersion)
	fmt.Println("Usage: cc-host <pair|run|service|doctor|version>")
}
