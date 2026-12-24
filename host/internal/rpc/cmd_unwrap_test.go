package rpc

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestUnwrapWindowsCmdShimNpmCodex(t *testing.T) {
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "node_modules", "@openai", "codex", "bin", "codex.js")
	if err := os.MkdirAll(filepath.Dir(scriptPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(scriptPath, []byte("console.log('codex');\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	cmdPath := filepath.Join(dir, "codex.cmd")
	npmShim := `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
`
	if err := os.WriteFile(cmdPath, []byte(npmShim), 0o644); err != nil {
		t.Fatal(err)
	}

	fakeNode := `C:\Program Files\nodejs\node.exe`
	gotBin, gotArgs, ok := unwrapWindowsCmdShim(
		cmdPath,
		[]string{"app-server", "-c", `mcp_servers.cc_agent.command='C:\Users\KSG\cc-host.exe'`},
		func(name string) (string, error) {
			return fakeNode, nil
		},
	)
	if !ok {
		t.Fatalf("expected npm codex.cmd shim to unwrap cleanly")
	}
	if gotBin != fakeNode {
		t.Fatalf("expected node binary %q, got %q", fakeNode, gotBin)
	}
	if len(gotArgs) != 4 || gotArgs[0] != scriptPath || gotArgs[1] != "app-server" {
		t.Fatalf("unexpected resolved args: %#v", gotArgs)
	}
}

func TestUnwrapWindowsCmdShimLocalNodePreferred(t *testing.T) {
	dir := t.TempDir()
	localNode := filepath.Join(dir, "node.exe")
	scriptPath := filepath.Join(dir, "cli.mjs")
	if err := os.WriteFile(localNode, []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(scriptPath, []byte("export {};"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmdPath := filepath.Join(dir, "tool.cmd")
	if err := os.WriteFile(cmdPath, []byte(`@echo off`+"\r\n"+`node "%~dp0\cli.mjs" %*`+"\r\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	gotBin, gotArgs, ok := unwrapWindowsCmdShim(cmdPath, []string{"--version"}, func(string) (string, error) {
		return "/usr/bin/node", nil
	})
	if !ok || gotBin != localNode || len(gotArgs) != 2 || gotArgs[0] != scriptPath {
		t.Fatalf("expected co-located node.exe preference, got ok=%v bin=%q args=%#v", ok, gotBin, gotArgs)
	}
}

func TestUnwrapWindowsCmdShimNonCmdIgnored(t *testing.T) {
	bin, args, ok := unwrapWindowsCmdShim("/usr/local/bin/codex", []string{"app-server"}, nil)
	if ok || bin != "/usr/local/bin/codex" || len(args) != 1 {
		t.Fatalf("non-.cmd binary must pass through unchanged, got ok=%v bin=%q args=%#v", ok, bin, args)
	}
}

func TestUnwrapWindowsCmdShimSkipsDshDesktopWrapper(t *testing.T) {
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "cli.js")
	if err := os.WriteFile(scriptPath, []byte("console.log('dsh');\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmdPath := filepath.Join(dir, "dsh.cmd")
	wrapper := "@echo off\r\nset \"DSH_BUNDLED_NODE=%~dp0\\node.exe\"\r\nnode \"%~dp0\\cli.js\" %*\r\n"
	if err := os.WriteFile(cmdPath, []byte(wrapper), 0o644); err != nil {
		t.Fatal(err)
	}
	gotBin, _, ok := unwrapWindowsCmdShim(cmdPath, []string{"--profile", "acp"}, func(string) (string, error) {
		return "/usr/bin/node", nil
	})
	if ok || gotBin != cmdPath {
		t.Fatalf("expected DSH Desktop wrapper to bypass unwrapping, got ok=%v bin=%q", ok, gotBin)
	}
}

func TestFindBinaryInDirs(t *testing.T) {
	dir := t.TempDir()
	binName := "dsh"
	content := "#!/bin/sh\n"
	if runtime.GOOS == "windows" {
		binName = "dsh.cmd"
		content = "@echo off\r\n"
	}
	bin := filepath.Join(dir, binName)
	if err := os.WriteFile(bin, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	expectedBin, err := filepath.Abs(bin)
	if err != nil {
		expectedBin = bin
	}
	if got := findBinaryInDirs("dsh", []string{filepath.Join(dir, "missing"), dir}); got != expectedBin {
		t.Fatalf("expected %q, got %q", expectedBin, got)
	}
}
