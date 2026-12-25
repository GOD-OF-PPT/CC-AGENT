import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// On Windows NTFS, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` tears down nested mock CLI `node.exe`
// handles asynchronously over ~20-150ms after `cc-host.exe` exits. Default `fs.rmSync`
// (`maxRetries: 0`) on E2E temp directories in `afterAll` can race with `EBUSY`/`EPERM`.
if (process.platform === 'win32') {
  const origRmSync = fs.rmSync.bind(fs);
  const normTmpRoot = path.resolve(os.tmpdir()).toLowerCase();
  fs.rmSync = ((target: fs.PathLike, options?: fs.RmOptions) => {
    if (
      options?.recursive &&
      options.maxRetries === undefined &&
      typeof target === 'string' &&
      path.resolve(target).toLowerCase().startsWith(normTmpRoot)
    ) {
      return origRmSync(target, { ...options, maxRetries: 10, retryDelay: 150 });
    }
    return origRmSync(target, options);
  }) as typeof fs.rmSync;
}

function latestGoSourceMtimeMs(dir: string): number {
  let latest = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return latest;
  }
  for (const entry of entries) {
    if (entry.name === 'bin' || entry.name === '.git' || entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = latestGoSourceMtimeMs(full);
      if (sub > latest) latest = sub;
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.go') || entry.name === 'go.mod' || entry.name === 'go.sum')
    ) {
      try {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > latest) latest = mtime;
      } catch {
        // ignore transient stat race
      }
    }
  }
  return latest;
}

/**
 * Resolves the local `cc-host` binary for Cloud E2E tests, automatically compiling
 * `host/bin/cc-host(.exe)` on demand when missing or older than `host/` Go sources.
 * Uses a per-process temporary output path + atomic rename so parallel Vitest workers
 * on Windows never collide with `Access is denied` on an executing binary.
 */
export function resolveOrBuildHostBinary(repoRoot: string): string {
  const fromEnv = process.env.CC_HOST_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const hostDir = path.join(repoRoot, 'host');
  const binName = process.platform === 'win32' ? 'cc-host.exe' : 'cc-host';
  const localBin = path.join(hostDir, 'bin', binName);
  const latestSrcMs = latestGoSourceMtimeMs(hostDir);
  if (fs.existsSync(localBin)) {
    try {
      if (fs.statSync(localBin).mtimeMs >= latestSrcMs) {
        return localBin;
      }
    } catch {
      return localBin;
    }
  }

  const binDir = path.dirname(localBin);
  fs.mkdirSync(binDir, { recursive: true });
  const tmpBin = path.join(
    binDir,
    `.cc-host-${process.pid}-${Date.now()}${process.platform === 'win32' ? '.exe' : '.tmp'}`,
  );
  try {
    execFileSync('go', ['build', '-o', tmpBin, './cmd/cc-host'], {
      cwd: hostDir,
      stdio: 'pipe',
    });
    if (process.platform === 'darwin') {
      try {
        execFileSync('codesign', ['-s', '-', '-f', tmpBin], { stdio: 'pipe' });
      } catch {
        // ignore if codesign is unavailable
      }
    }
    try {
      fs.renameSync(tmpBin, localBin);
    } catch {
      // Another parallel Vitest worker may have already atomically replaced & spawned localBin on Windows.
      try {
        fs.unlinkSync(tmpBin);
      } catch {
        // ignore
      }
    }
  } finally {
    if (fs.existsSync(tmpBin)) {
      try {
        fs.unlinkSync(tmpBin);
      } catch {
        // ignore
      }
    }
  }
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
    const cmdSource = [
      '@echo off',
      'SETLOCAL',
      'SET "dp0=%~dp0"',
      `node "%dp0%\\${entryName}" %*`,
      '',
    ].join('\r\n');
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
