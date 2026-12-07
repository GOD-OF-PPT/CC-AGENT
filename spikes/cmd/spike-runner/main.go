package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"cc-agent/spikes/internal/probes"
)

func main() {
	track := flag.String("track", "all", "comma-separated tracks: all,codex,claude,droid,agy,sessions")
	skipImage := flag.Bool("skip-image", false, "skip live Codex built-in image generation turn")
	outPath := flag.String("out", "out/mac-report.json", "output JSON report path")
	flag.Parse()

	selected := make(map[string]bool)
	for _, t := range strings.Split(*track, ",") {
		selected[strings.TrimSpace(strings.ToLower(t))] = true
	}
	want := func(name string) bool {
		return selected["all"] || selected[name]
	}

	ctx := context.Background()
	rep := probes.Report{
		GeneratedAt: time.Now().Format(time.RFC3339),
		HostOS:      runtime.GOOS + "/" + runtime.GOARCH,
		GoVersion:   runtime.Version(),
	}

	sharedAsset := filepath.Join("out", "spike-icon.png")
	imageForAGY := ""

	if want("codex") {
		fmt.Fprintln(os.Stderr, "[spike-runner] running Codex probe...")
		rep.Codex = probes.RunCodexProbe(ctx, !*skipImage, sharedAsset)
		imageForAGY = rep.Codex.GeneratedImageForNext
	}
	if imageForAGY == "" && want("agy") {
		if err := probes.WriteFallbackBlueCirclePNG(sharedAsset); err == nil {
			imageForAGY = sharedAsset
		}
	}
	if want("claude") {
		fmt.Fprintln(os.Stderr, "[spike-runner] running Claude Code probe...")
		rep.Claude = probes.RunClaudeProbe(ctx)
	}
	if want("droid") {
		fmt.Fprintln(os.Stderr, "[spike-runner] running Factory Droid probe...")
		rep.Droid = probes.RunDroidProbe(ctx)
	}
	if want("agy") {
		fmt.Fprintln(os.Stderr, "[spike-runner] running Antigravity probe...")
		rep.Antigravity = probes.RunAntigravityProbe(ctx, imageForAGY)
	}
	if want("sessions") {
		fmt.Fprintln(os.Stderr, "[spike-runner] running local session store probe...")
		rep.Sessions = probes.RunSessionsProbe()
	}

	b, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "marshal error: %v\n", err)
		os.Exit(1)
	}
	if err := os.MkdirAll(filepath.Dir(*outPath), 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "mkdir error: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile(*outPath, b, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write report error: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("Wrote %s (%d bytes)\n", *outPath, len(b))
}
