#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProfile, verifyExtension } from '../extension/scripts/build-profile.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(REPO_ROOT, 'extension');
const HOST_DIR = path.join(REPO_ROOT, 'host');
const HOST_RELEASE_DIR = path.join(HOST_DIR, 'target', 'release');
const HOST_RELEASE_DEPS_DIR = path.join(HOST_RELEASE_DIR, 'deps');
const IS_WIN = process.platform === 'win32';
const EXE_SUFFIX = IS_WIN ? '.exe' : '';

function printUsage() {
  console.log(`
Usage:
  node scripts/build-all.mjs [options]

Options:
  --status           Show source version, local changes, previous successful build and output directory
  --check            Verify source versions, built extension manifest, and built/installed host binaries match (no build)
  --flavor <name>    Extension build flavor: google (default, includes Flow) | chatgpt | all
  --host-only        Skip extension build; only build & sync Rust host binaries and verify
  --ext-only         Skip Rust host build; only build extension and verify manifest
  --no-sync-local    Do not copy built host binaries to %LOCALAPPDATA%\\GeminiCodingBridge on Windows
  -h, --help         Show this help
`.trim());
}

function formatStamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
}

function runChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: opts.shell ?? false,
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
  });
  if (res.error) {
    throw new Error(`Failed executing "${cmd} ${args.join(' ')}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function readExpectedVersion() {
  const cargoToml = fs.readFileSync(path.join(HOST_DIR, 'Cargo.toml'), 'utf8');
  const m = cargoToml.match(/\[package\]\r?\nname = "gcb-host"\r?\nversion = "([^"]+)"/);
  if (!m?.[1]) {
    throw new Error('Could not parse version from host/Cargo.toml');
  }
  return m[1];
}

function isFileLockedWindows(filePath) {
  if (!IS_WIN || !fs.existsSync(filePath)) return false;
  try {
    const fd = fs.openSync(filePath, 'r+');
    fs.closeSync(fd);
    return false;
  } catch (err) {
    return err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES';
  }
}

function cleanupUnlockedOldBinaries(dir, prefix) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`${prefix}.old`) || (IS_WIN && !name.endsWith('.exe'))) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch {
      // Still held open by a running process; leave it for a later build.
    }
  }
}

function parkLockedFile(filePath, baseName) {
  if (!IS_WIN || !fs.existsSync(filePath)) return null;
  const dir = path.dirname(filePath);
  cleanupUnlockedOldBinaries(dir, baseName);
  if (!isFileLockedWindows(filePath)) return null;
  const ext = path.extname(filePath);
  const stem = path.basename(filePath, ext);
  const parked = path.join(dir, `${stem}.old-${formatStamp()}-${process.pid}${ext}`);
  fs.renameSync(filePath, parked);
  return parked;
}

function parkLockedHostReleaseArtifacts() {
  if (!IS_WIN) return;
  for (const binName of ['gcb-host', 'gcb-setup']) {
    const exePath = path.join(HOST_RELEASE_DIR, `${binName}${EXE_SUFFIX}`);
    const parked = parkLockedFile(exePath, binName);
    if (parked) {
      console.log(`[build-all] Parked running ${binName}.exe -> ${path.basename(parked)}`);
    }
  }
  if (fs.existsSync(HOST_RELEASE_DEPS_DIR)) {
    for (const entry of fs.readdirSync(HOST_RELEASE_DEPS_DIR)) {
      if (!/^(gcb_host|gcb_setup)-[0-9a-f]+\.exe$/i.test(entry)) continue;
      const full = path.join(HOST_RELEASE_DEPS_DIR, entry);
      const stem = path.basename(entry, '.exe');
      const parked = parkLockedFile(full, stem);
      if (parked) {
        console.log(`[build-all] Parked locked dep binary ${entry} -> ${path.basename(parked)}`);
      }
    }
  }
}

function copyExecutableSafely(srcPath, destPath, baseName) {
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });
  cleanupUnlockedOldBinaries(destDir, baseName);
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  fs.copyFileSync(srcPath, tmpPath);
  try {
    if (fs.existsSync(destPath)) {
      if (isFileLockedWindows(destPath)) {
        const parked = parkLockedFile(destPath, baseName);
        if (parked) {
          console.log(`[build-all] Parked running ${destPath} -> ${path.basename(parked)}`);
        }
      } else {
        fs.unlinkSync(destPath);
      }
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function ensureSetupAliasSafely(hostPath, setupPath) {
  const destDir = path.dirname(setupPath);
  fs.mkdirSync(destDir, { recursive: true });
  cleanupUnlockedOldBinaries(destDir, 'gcb-setup');
  if (!IS_WIN) {
    const tmpLink = `${setupPath}.tmp-${process.pid}`;
    try {
      if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink);
    } catch {
      // ignore
    }
    const target =
      path.resolve(path.dirname(hostPath)) === path.resolve(destDir)
        ? path.basename(hostPath)
        : hostPath;
    fs.symlinkSync(target, tmpLink);
    fs.renameSync(tmpLink, setupPath);
    return 'symlink';
  }

  const tmpPath = `${setupPath}.tmp-${process.pid}`;
  let mode = 'hardlink';
  try {
    fs.linkSync(hostPath, tmpPath);
  } catch {
    mode = 'copy';
    fs.copyFileSync(hostPath, tmpPath);
  }
  try {
    if (fs.existsSync(setupPath)) {
      if (isFileLockedWindows(setupPath)) {
        const parked = parkLockedFile(setupPath, 'gcb-setup');
        if (parked) {
          console.log(`[build-all] Parked running ${setupPath} -> ${path.basename(parked)}`);
        }
      } else {
        fs.unlinkSync(setupPath);
      }
    }
    fs.renameSync(tmpPath, setupPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
  return mode;
}

function queryBinaryVersion(exePath, expectedBinName) {
  if (!fs.existsSync(exePath)) {
    return { ok: false, version: null, reason: 'missing' };
  }
  const res = spawnSync(exePath, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (res.error) {
    return { ok: false, version: null, reason: res.error.message };
  }
  if (res.status !== 0) {
    return { ok: false, version: null, reason: `exit ${res.status}: ${(res.stderr || '').trim()}` };
  }
  const out = (res.stdout || '').trim();
  const re = new RegExp(`^${expectedBinName}\\s+([0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$`);
  const m = out.match(re);
  if (!m) {
    return { ok: false, version: null, reason: `unexpected output "${out}"` };
  }
  return { ok: true, version: m[1], reason: null };
}

function resolveDefaultLocalAppDataDir() {
  if (!IS_WIN) return null;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  return path.join(localAppData, 'GeminiCodingBridge');
}

function readRegisteredManifestHostPath() {
  const defaultDir = resolveDefaultLocalAppDataDir();
  if (!defaultDir) return null;
  const manifestPath = path.join(defaultDir, 'com.geminicoding.bridge.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return typeof parsed.path === 'string' && parsed.path.trim() ? parsed.path.trim() : null;
  } catch {
    return null;
  }
}

function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return IS_WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function verifyBuiltArtifacts(
  expectedVersion,
  { checkExt = true, checkHost = true, flavor = 'google' } = {},
) {
  const failures = [];
  console.log(`\n[build-all] Verifying built artifacts against v${expectedVersion}:`);

  if (checkExt) {
    try {
      verifyExtension(buildProfile(flavor), expectedVersion);
    } catch (err) {
      failures.push(err.message);
    }
  }
  if (checkHost) {
    const releaseHost = path.join(HOST_RELEASE_DIR, `gcb-host${EXE_SUFFIX}`);
    const releaseSetup = path.join(HOST_RELEASE_DIR, `gcb-setup${EXE_SUFFIX}`);

    for (const [label, exePath, binName] of [
      [`host/target/release/gcb-host${EXE_SUFFIX}`, releaseHost, 'gcb-host'],
      [`host/target/release/gcb-setup${EXE_SUFFIX}`, releaseSetup, 'gcb-setup'],
    ]) {
      const probe = queryBinaryVersion(exePath, binName);
      const ok = probe.ok && probe.version === expectedVersion;
      console.log(
        `${ok ? 'OK  ' : 'DIFF'} ${label}: ${probe.version ?? `<${probe.reason}>`}`,
      );
      if (!ok) {
        failures.push(`${label} reports ${probe.version ?? probe.reason}, expected ${expectedVersion}`);
      }
    }

    const defaultLocalDir = resolveDefaultLocalAppDataDir();
    if (defaultLocalDir && fs.existsSync(path.join(defaultLocalDir, 'gcb-host.exe'))) {
      const localHost = path.join(defaultLocalDir, 'gcb-host.exe');
      const probe = queryBinaryVersion(localHost, 'gcb-host');
      const ok = probe.ok && probe.version === expectedVersion;
      console.log(`${ok ? 'OK  ' : 'DIFF'} ${localHost}: ${probe.version ?? `<${probe.reason}>`}`);
      if (!ok) {
        failures.push(`Local AppData gcb-host.exe reports ${probe.version ?? probe.reason}, expected ${expectedVersion}`);
      }
    }

    const registeredHost = readRegisteredManifestHostPath();
    if (registeredHost) {
      const alreadyChecked =
        samePath(registeredHost, releaseHost) ||
        (defaultLocalDir && samePath(registeredHost, path.join(defaultLocalDir, 'gcb-host.exe')));
      if (!alreadyChecked) {
        const probe = queryBinaryVersion(registeredHost, 'gcb-host');
        const ok = probe.ok && probe.version === expectedVersion;
        console.log(
          `${ok ? 'OK  ' : 'DIFF'} [registered] ${registeredHost}: ${probe.version ?? `<${probe.reason}>`}`,
        );
        if (!ok) {
          failures.push(
            `Registered Native Messaging host (${registeredHost}) reports ${probe.version ?? probe.reason}, expected ${expectedVersion}`,
          );
        }
      } else {
        console.log(`OK   [registered] ${registeredHost} (verified above)`);
      }
    }
  }

  if (failures.length > 0) {
    console.error('\n[build-all] Version verification FAILED:');
    for (const msg of failures) {
      console.error(`  - ${msg}`);
    }
    process.exit(1);
  }
  console.log(`\n[build-all] All checked artifacts are synchronized at v${expectedVersion}.`);
}

const recordFile = path.join(HOST_DIR, 'target', 'last-unified-build.json');

function git(...args) {
  const result = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function reportBuildStatus(profile, version) {
  const commit = git('rev-parse', 'HEAD');
  const headCargo = git('show', 'HEAD:host/Cargo.toml');
  const headVersion = headCargo?.match(/^version = "([^"]+)"/m)?.[1];
  const changes = git('status', '--porcelain');
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Could not read previous build record.', err.message);
  }
  console.log('[build-all] Last successful unified build', previous?.target ?? 'unknown');
  console.log('[build-all] Source v' + version, 'HEAD', commit || 'unknown');
  console.log('[build-all] Unpacked directory', profile.directory);
  if (changes) console.log('[build-all] Pending changes\n' + changes);
  if (headVersion && headVersion !== version) {
    console.warn('[build-all] Source version already changed from v' + headVersion + '. Review the existing bump before incrementing again.');
  }
  // A dirty tree is not identified by HEAD. Avoid attributing local edits to a clean commit.
  return changes === '' ? commit : undefined;
}

function saveBuildRecord(profile, version, commit) {
  const target = 'v' + version + (commit ? '@' + commit : '');
  const data = { target, version, commit: commit ?? null, flavor: profile.flavor, flow: profile.flow,
    directory: profile.directory, builtAt: new Date().toISOString() };
  const temp = recordFile + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(temp, recordFile);
  if (commit) console.log('[build-all] Copy target', target);
  else console.warn('[build-all] No verified commit for this build. Only the version can be compared.');
  console.log('[build-all] Flavor', profile.flavor, 'flow=' + profile.flow);
  console.log('[build-all] Load unpacked', profile.directory);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    printUsage();
    return;
  }

  const checkOnly = args.includes('--check');
  const hostOnly = args.includes('--host-only');
  const extOnly = args.includes('--ext-only');
  const noSyncLocal = args.includes('--no-sync-local');

  let flavor = 'google';
  const flavorIdx = args.indexOf('--flavor');
  if (flavorIdx !== -1 && args[flavorIdx + 1]) {
    flavor = args[flavorIdx + 1];
  }

  if (hostOnly && extOnly) {
    throw new Error('Cannot combine --host-only and --ext-only');
  }

  console.log('[build-all] Step 1: Checking source version consistency...');
  runChecked(process.execPath, [path.join(REPO_ROOT, 'scripts', 'bump-version.mjs'), '--check']);
  const expectedVersion = readExpectedVersion();
  const profile = buildProfile(flavor);
  const commit = reportBuildStatus(profile, expectedVersion);
  if (args.includes('--status')) return;
  process.env.GCB_BUILD_COMMIT = commit ?? '';

  if (checkOnly) {
    verifyBuiltArtifacts(expectedVersion, {
      checkExt: !hostOnly,
      checkHost: !extOnly,
      flavor,
    });
    return;
  }

  if (!hostOnly) {
    console.log(
      `\n[build-all] Step 2: Building unified extension (flavor=${flavor}, v${expectedVersion})...`,
    );
    runChecked(
      process.execPath,
      [path.join(EXT_DIR, 'scripts', 'build-flavor.mjs'), 'build', flavor],
      { cwd: EXT_DIR },
    );
  }

  if (!extOnly) {
    console.log(`\n[build-all] Step 3: Building unified Rust binary gcb-host (v${expectedVersion})...`);
    parkLockedHostReleaseArtifacts();
    runChecked('cargo', ['build', '--release', '--bin', 'gcb-host'], {
      cwd: HOST_DIR,
    });

    const releaseHost = path.join(HOST_RELEASE_DIR, `gcb-host${EXE_SUFFIX}`);
    const releaseSetup = path.join(HOST_RELEASE_DIR, `gcb-setup${EXE_SUFFIX}`);
    const releaseLinkMode = ensureSetupAliasSafely(releaseHost, releaseSetup);
    console.log(`[build-all] Linked gcb-setup${EXE_SUFFIX} -> gcb-host${EXE_SUFFIX} (${releaseLinkMode})`);

    if (!noSyncLocal && IS_WIN) {
      const defaultLocalDir = resolveDefaultLocalAppDataDir();
      if (
        defaultLocalDir &&
        fs.existsSync(defaultLocalDir) &&
        (fs.existsSync(path.join(defaultLocalDir, 'gcb-host.exe')) ||
          fs.existsSync(path.join(defaultLocalDir, 'com.geminicoding.bridge.json')))
      ) {
        console.log(`\n[build-all] Step 4: Syncing host binary & setup link to ${defaultLocalDir}...`);
        const srcHost = path.join(HOST_RELEASE_DIR, 'gcb-host.exe');
        const dstHost = path.join(defaultLocalDir, 'gcb-host.exe');
        const dstSetup = path.join(defaultLocalDir, 'gcb-setup.exe');
        if (fs.existsSync(srcHost)) {
          copyExecutableSafely(srcHost, dstHost, 'gcb-host');
          console.log(`[build-all] Synced gcb-host.exe -> ${dstHost}`);
          const localLinkMode = ensureSetupAliasSafely(dstHost, dstSetup);
          console.log(`[build-all] Linked gcb-setup.exe -> ${dstHost} (${localLinkMode})`);
        }
      }
    }
  }

  verifyBuiltArtifacts(expectedVersion, {
    checkExt: !hostOnly,
    checkHost: !extOnly,
    flavor,
  });
  if (!extOnly && !hostOnly) saveBuildRecord(profile, expectedVersion, commit);
}

try {
  main();
} catch (err) {
  console.error(`[build-all] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
