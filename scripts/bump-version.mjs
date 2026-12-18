#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

function printUsage() {
  console.log(`
Usage:
  node scripts/bump-version.mjs <patch|minor|major|X.Y.Z> [--dry-run]
  node scripts/bump-version.mjs --check

Examples:
  node scripts/bump-version.mjs patch            # 0.2.6 -> 0.2.7
  node scripts/bump-version.mjs minor            # 0.2.6 -> 0.3.0
  node scripts/bump-version.mjs major            # 0.2.6 -> 1.0.0
  node scripts/bump-version.mjs 0.3.0 --dry-run  # preview changes
  node scripts/bump-version.mjs --check          # verify all 9 version locations match
`.trim());
}

function readText(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function writeText(relPath, content) {
  fs.writeFileSync(path.join(REPO_ROOT, relPath), content, 'utf8');
}

function replaceExactlyOnce(content, regex, replacer, label) {
  const globalFlags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const matcher = new RegExp(regex.source, globalFlags);
  const matches = [...content.matchAll(matcher)];
  if (matches.length !== 1) {
    throw new Error(`[${label}] expected exactly 1 match, found ${matches.length}`);
  }
  return content.replace(regex, replacer);
}

const TARGETS = [
  {
    path: 'extension/package.json',
    read(text) {
      return JSON.parse(text).version;
    },
    update(text, nextVersion) {
      const updated = replaceExactlyOnce(
        text,
        /("name"\s*:\s*"gemini-coding-bridge-extension",\r?\n\s*"version"\s*:\s*")([^"]+)(")/,
        `$1${nextVersion}$3`,
        'extension/package.json',
      );
      if (JSON.parse(updated).version !== nextVersion) {
        throw new Error('[extension/package.json] verification failed');
      }
      return updated;
    },
  },
  {
    path: 'extension/package-lock.json',
    read(text) {
      const parsed = JSON.parse(text);
      const rootVer = parsed.version;
      const pkgVer = parsed.packages?.['']?.version;
      return rootVer === pkgVer ? rootVer : `${rootVer} (packages[""]=${pkgVer})`;
    },
    update(text, nextVersion) {
      let updated = replaceExactlyOnce(
        text,
        /^(\{\r?\n\s*"name"\s*:\s*"gemini-coding-bridge-extension",\r?\n\s*"version"\s*:\s*")([^"]+)(")/,
        `$1${nextVersion}$3`,
        'extension/package-lock.json (root)',
      );
      updated = replaceExactlyOnce(
        updated,
        /("packages"\s*:\s*\{\r?\n\s*""\s*:\s*\{\r?\n\s*"name"\s*:\s*"gemini-coding-bridge-extension",\r?\n\s*"version"\s*:\s*")([^"]+)(")/,
        `$1${nextVersion}$3`,
        'extension/package-lock.json (packages[""])',
      );
      const parsed = JSON.parse(updated);
      if (parsed.version !== nextVersion || parsed.packages?.['']?.version !== nextVersion) {
        throw new Error('[extension/package-lock.json] verification failed');
      }
      return updated;
    },
  },
  {
    path: 'extension/wxt.config.ts',
    read(text) {
      return text.match(/^([ \t]*version:[ \t]*')([^']+)(')/m)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /^([ \t]*version:[ \t]*')([^']+)(')/m,
        `$1${nextVersion}$3`,
        'extension/wxt.config.ts',
      );
    },
  },
  {
    path: 'extension/src/workbench/sidebar/left-pane.ts',
    read(text) {
      return text.match(/(state\?\.hostInfo\?\.hostVersion\s*\?\?\s*manifestVersion\s*\?\?\s*')([^']+)(')/)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /(state\?\.hostInfo\?\.hostVersion\s*\?\?\s*manifestVersion\s*\?\?\s*')([^']+)(')/,
        `$1${nextVersion}$3`,
        'extension/src/workbench/sidebar/left-pane.ts',
      );
    },
  },
  {
    path: 'extension/src/workbench/composer-capabilities-ui.ts',
    read(text) {
      return text.match(/(latestState\?\.hostInfo\?\.hostVersion\s*\?\?\s*manifestVer\s*\?\?\s*')([^']+)(')/)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /(latestState\?\.hostInfo\?\.hostVersion\s*\?\?\s*manifestVer\s*\?\?\s*')([^']+)(')/,
        `$1${nextVersion}$3`,
        'extension/src/workbench/composer-capabilities-ui.ts',
      );
    },
  },
  {
    path: 'host/Cargo.toml',
    read(text) {
      return text.match(/(\[package\]\r?\nname = "gcb-host"\r?\nversion = ")([^"]+)(")/)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /(\[package\]\r?\nname = "gcb-host"\r?\nversion = ")([^"]+)(")/,
        `$1${nextVersion}$3`,
        'host/Cargo.toml',
      );
    },
  },
  {
    path: 'host/Cargo.lock',
    read(text) {
      return text.match(/(\[\[package\]\]\r?\nname = "gcb-host"\r?\nversion = ")([^"]+)(")/)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /(\[\[package\]\]\r?\nname = "gcb-host"\r?\nversion = ")([^"]+)(")/,
        `$1${nextVersion}$3`,
        'host/Cargo.lock',
      );
    },
  },
  {
    path: 'installer/windows/installer.iss',
    read(text) {
      return text.match(/(#define\s+MyAppVersion\s+")([^"]+)(")/)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /(#define\s+MyAppVersion\s+")([^"]+)(")/,
        `$1${nextVersion}$3`,
        'installer/windows/installer.iss',
      );
    },
  },
  {
    path: 'tests/e2e/setup.spec.ts',
    read(text) {
      return text.match(/(本地助手已连接 · v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/)?.[2] ?? null;
    },
    update(text, nextVersion) {
      return replaceExactlyOnce(
        text,
        /(本地助手已连接 · v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/,
        `$1${nextVersion}`,
        'tests/e2e/setup.spec.ts',
      );
    },
  },
];

function collectVersions() {
  return TARGETS.map((target) => ({
    path: target.path,
    version: target.read(readText(target.path)),
  }));
}

function checkVersions() {
  const entries = collectVersions();
  const base = entries[0].version;
  let allMatch = Boolean(base) && SEMVER_RE.test(base);
  for (const entry of entries) {
    const ok = entry.version === base;
    if (!ok) allMatch = false;
    console.log(`${ok ? 'OK  ' : 'DIFF'} ${entry.path}: ${entry.version ?? '<missing>'}`);
  }
  return { allMatch, base, entries };
}

function computeNextVersion(currentVersion, spec) {
  const m = currentVersion?.match(SEMVER_RE);
  if (!m) {
    throw new Error(`Invalid current version: ${currentVersion}`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);

  if (spec === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (spec === 'minor') return `${major}.${minor + 1}.0`;
  if (spec === 'major') return `${major + 1}.0.0`;
  const cleaned = spec.startsWith('v') ? spec.slice(1) : spec;
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid target version "${spec}". Use patch|minor|major or X.Y.Z.`);
  }
  return cleaned;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    printUsage();
    process.exit(args.length === 0 ? 1 : 0);
  }

  const dryRun = args.includes('--dry-run');
  const checkOnly = args.includes('--check');
  const positional = args.filter((a) => !a.startsWith('--'));

  if (checkOnly) {
    const { allMatch, base } = checkVersions();
    if (!allMatch) {
      console.error('\nVersion mismatch detected across files.');
      process.exit(1);
    }
    console.log(`\nAll ${TARGETS.length} version locations match: v${base}`);
    return;
  }

  if (positional.length !== 1) {
    console.error('Error: expected exactly one version argument (patch|minor|major|X.Y.Z).');
    printUsage();
    process.exit(1);
  }

  const cargoTarget = TARGETS.find((t) => t.path === 'host/Cargo.toml');
  const currentVersion = cargoTarget.read(readText(cargoTarget.path));
  const nextVersion = computeNextVersion(currentVersion, positional[0]);

  console.log(`Version bump: ${currentVersion} -> ${nextVersion}${dryRun ? ' (dry-run)' : ''}`);

  const pendingWrites = [];
  for (const target of TARGETS) {
    const before = readText(target.path);
    const beforeVer = target.read(before);
    const after = target.update(before, nextVersion);
    pendingWrites.push({ path: target.path, beforeVer, after });
  }

  for (const item of pendingWrites) {
    if (!dryRun) {
      writeText(item.path, item.after);
    }
    console.log(`${dryRun ? 'PLAN' : 'DONE'} ${item.path}: ${item.beforeVer} -> ${nextVersion}`);
  }

  if (!dryRun) {
    console.log('\nVerifying consistency:');
    const { allMatch } = checkVersions();
    if (!allMatch) {
      console.error('Post-update verification failed!');
      process.exit(1);
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
