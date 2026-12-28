import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyMacosApp } from './verify-macos.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KiB`;
  return `${(kb / 1024).toFixed(2)} MiB`;
}

function resolveVersion(rootDir, overrideVersion) {
  if (overrideVersion !== undefined) {
    if (typeof overrideVersion !== 'string' || !VERSION_RE.test(overrideVersion)) {
      throw new Error(`Invalid version: ${String(overrideVersion)}`);
    }
    return overrideVersion;
  }
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    throw new Error(`Invalid package.json version: ${String(pkg.version)}`);
  }
  return pkg.version;
}

/**
 * Packages a built Chrome Reader.app bundle into release/Chrome-Reader-<version>-macos.zip
 * preserving POSIX executable permissions and rejecting symlinks, then runs verifyMacosApp.
 * @param {{
 *   rootDir?: string;
 *   appDir?: string;
 *   releaseDir?: string;
 *   archivePath?: string;
 *   version?: string;
 *   skipSourceScan?: boolean;
 *   quiet?: boolean;
 * }} [options]
 * @returns {{ version: string; appDir: string; archivePath: string; bytes: number; fileCount: number }}
 */
export function packageMacosApp(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : DEFAULT_ROOT;
  const version = resolveVersion(rootDir, options.version);
  const appDir = options.appDir
    ? path.resolve(options.appDir)
    : path.join(rootDir, 'dist-desktop', 'Chrome Reader.app');
  const releaseDir = options.releaseDir
    ? path.resolve(options.releaseDir)
    : path.join(rootDir, 'release');
  const archivePath = options.archivePath
    ? path.resolve(options.archivePath)
    : path.join(releaseDir, `Chrome-Reader-${version}-macos.zip`);
  const quiet = options.quiet ?? false;

  if (!fs.existsSync(appDir)) {
    throw new Error(`macOS app bundle not found at ${appDir} (run npm run build:macos first)`);
  }

  // Pre-verify the .app bundle before archiving
  verifyMacosApp({
    rootDir,
    appDir,
    expectedVersion: version,
    requireArchive: false,
    skipSourceScan: options.skipSourceScan ?? false,
    throwOnError: true,
  });

  const pyZipScript = `
import os, stat, sys, zipfile

app_dir = os.path.abspath(sys.argv[1])
zip_path = os.path.abspath(sys.argv[2])
bundle_name = os.path.basename(app_dir)
fixed_dt = (2025, 1, 1, 0, 0, 0)

if os.path.islink(app_dir) or not os.path.isdir(app_dir):
    raise AssertionError(f'App bundle must be a real directory (not a symlink): {app_dir}')

os.makedirs(os.path.dirname(zip_path), exist_ok=True)
tmp_zip = zip_path + '.tmp'
if os.path.exists(tmp_zip):
    os.remove(tmp_zip)

file_count = 0

try:
    with zipfile.ZipFile(tmp_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        def write_dir(arc_dir):
            zi = zipfile.ZipInfo(arc_dir.rstrip('/') + '/', date_time=fixed_dt)
            zi.create_system = 3
            zi.external_attr = ((stat.S_IFDIR | 0o755) << 16) | 0x10
            zf.writestr(zi, b'')

        write_dir(bundle_name)

        for root, dirs, files in os.walk(app_dir, followlinks=False):
            dirs[:] = sorted(d for d in dirs if d != 'node_modules')
            files = sorted(
                f for f in files if f not in ('.DS_Store', 'Thumbs.db') and not f.endswith('.map')
            )
            rel_root = os.path.relpath(root, app_dir)
            arc_root = (
                bundle_name
                if rel_root == '.'
                else f"{bundle_name}/{rel_root.replace(os.sep, '/')}"
            )

            for d in dirs:
                d_full = os.path.join(root, d)
                if os.path.islink(d_full):
                    raise AssertionError(f'Symlink directory forbidden in macOS ZIP: {d_full}')
                write_dir(f'{arc_root}/{d}')

            for f in files:
                f_full = os.path.join(root, f)
                st = os.lstat(f_full)
                if stat.S_ISLNK(st.st_mode):
                    raise AssertionError(f'Symlink file forbidden in macOS ZIP: {f_full}')
                if not stat.S_ISREG(st.st_mode):
                    continue
                arc_name = f'{arc_root}/{f}'
                is_exec = (
                    (st.st_mode & 0o111) != 0
                    or arc_name == f'{bundle_name}/Contents/MacOS/ChromeReader'
                )
                perm = 0o755 if is_exec else 0o644
                zi = zipfile.ZipInfo(arc_name, date_time=fixed_dt)
                zi.create_system = 3
                zi.compress_type = zipfile.ZIP_DEFLATED
                zi.external_attr = (stat.S_IFREG | perm) << 16
                with open(f_full, 'rb') as fp:
                    zf.writestr(zi, fp.read(), compress_type=zipfile.ZIP_DEFLATED)
                file_count += 1

    os.replace(tmp_zip, zip_path)
    print(file_count)
except Exception:
    if os.path.exists(tmp_zip):
        os.remove(tmp_zip)
    raise
`;

  const countOut = execFileSync('python3', ['-c', pyZipScript, appDir, archivePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  const fileCount = Number.parseInt(countOut, 10);

  // Post-verify both the .app bundle and the generated .zip archive
  verifyMacosApp({
    rootDir,
    appDir,
    archivePath,
    expectedVersion: version,
    requireArchive: true,
    skipSourceScan: options.skipSourceScan ?? false,
    throwOnError: true,
  });

  const stat = fs.statSync(archivePath);
  if (!quiet) {
    console.log(
      `macOS package ready: ${archivePath} (${fileCount} files, ${formatBytes(stat.size)})`,
    );
  }

  return {
    version,
    appDir,
    archivePath,
    bytes: stat.size,
    fileCount,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg.startsWith('--app-dir=')) {
      opts.appDir = arg.slice('--app-dir='.length);
    } else if (arg === '--app-dir' && argv[i + 1]) {
      opts.appDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--archive=')) {
      opts.archivePath = arg.slice('--archive='.length);
    } else if (arg === '--archive' && argv[i + 1]) {
      opts.archivePath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--release-dir=')) {
      opts.releaseDir = arg.slice('--release-dir='.length);
    } else if (arg === '--release-dir' && argv[i + 1]) {
      opts.releaseDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--version=')) {
      opts.version = arg.slice('--version='.length);
    } else if (arg === '--version' && argv[i + 1]) {
      opts.version = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  try {
    packageMacosApp(cliOpts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
