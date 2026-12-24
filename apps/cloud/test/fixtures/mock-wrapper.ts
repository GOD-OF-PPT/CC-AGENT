import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Resolves the local `cc-host` binary for Cloud E2E tests, automatically compiling
 * `host/bin/cc-host(.exe)` on demand when missing (e.g. inside a fresh git worktree
 * where `host/bin/` is gitignored).
 */
export function resolveOrBuildHostBinary(repoRoot: string): string {
  const fromEnv = process.env.CC_HOST_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const binName = process.platform === 'win32' ? 'cc-host.exe' : 'cc-host';
  const localBin = path.join(repoRoot, 'host', 'bin', binName);
  if (fs.existsSync(localBin)) return localBin;

  fs.mkdirSync(path.dirname(localBin), { recursive: true });
  execFileSync('go', ['build', '-o', localBin, './cmd/cc-host'], {
    cwd: path.join(repoRoot, 'host'),
    stdio: 'pipe',
  });
  if (!fs.existsSync(localBin)) {
    throw new Error(`cc-host binary not found after go build at ${localBin}`);
  }
  return localBin;
}

/**
 * Writes an executable CLI shim for mock CLI scripts across POSIX (`#!/bin/sh`) and
 * Windows (`.cmd` + `-entry.mjs` compatible with `host/internal/rpc/cmd_unwrap.go`).
 */
export function writeCrossPlatformCliWrapper(
  binDir: string,
  name: string,
  scriptPath: string,
  extraArgs: string[] = [],
): string {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const entryName = `${name}-entry.mjs`;
    const entryPath = path.join(binDir, entryName);
    const scriptUrl = pathToFileURL(path.resolve(scriptPath)).href;
    const entrySource = [
      `const fixedArgs = ${JSON.stringify(extraArgs)};`,
      `process.argv = [process.argv[0], ${JSON.stringify(path.resolve(scriptPath))}, ...fixedArgs, ...process.argv.slice(2)];`,
      `await import(${JSON.stringify(scriptUrl)});`,
      '',
    ].join('\n');
    fs.writeFileSync(entryPath, entrySource, 'utf8');

    const cmdPath = path.join(binDir, `${name}.cmd`);
    const cmdSource = `@echo off\r\nnode "%dp0%\\${entryName}" %*\r\n`;
    fs.writeFileSync(cmdPath, cmdSource, 'utf8');
    return cmdPath;
  }

  const wrapperPath = path.join(binDir, `${name}.sh`);
  const quotedExtra = extraArgs.map((a) => `"${a}"`).join(' ');
  const argsPart = quotedExtra ? `${quotedExtra} "$@"` : `"$@"`;
  const content = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" ${argsPart}\n`;
  fs.writeFileSync(wrapperPath, content, { mode: 0o755 });
  return wrapperPath;
}
