import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { buildMacosApp } from '../../scripts/build-macos.mjs';
import { packageMacosApp } from '../../scripts/package-macos.mjs';
import { verifyMacosApp } from '../../scripts/verify-macos.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXPECTED_ICNS_PNG_DIMS = new Map<string, number>([
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
]);

function readPackageVersion(): string {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
  ) as { version: string };
  return pkg.version;
}

function collectWalkEntries(dirPath: string): Array<{ rel: string; stat: fs.Stats }> {
  const entries: Array<{ rel: string; stat: fs.Stats }> = [];
  const walk = (cur: string): void => {
    for (const name of fs.readdirSync(cur)) {
      const full = path.join(cur, name);
      const stat = fs.lstatSync(full);
      entries.push({ rel: path.relative(dirPath, full), stat });
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(dirPath);
  return entries;
}

describe('macOS Desktop Bundle Build, Packaging & Verification', () => {
  const tempRoots: string[] = [];

  function makeTempRoot(prefix = 'cr-macos-pkg-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  after(() => {
    for (const dir of tempRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds, verifies, and packages Chrome Reader.app and .zip into an isolated temp directory', async () => {
    const pkgVersion = readPackageVersion();
    const tmpRoot = makeTempRoot();
    const outDir = path.join(tmpRoot, 'dist-desktop');
    const releaseDir = path.join(tmpRoot, 'release');

    const built = await buildMacosApp({
      rootDir: ROOT_DIR,
      outDir,
      version: pkgVersion,
      quiet: true,
    });

    assert.equal(built.version, pkgVersion);
    assert.ok(fs.existsSync(built.appDir));
    assert.equal(fs.lstatSync(built.appDir).isSymbolicLink(), false);
    assert.equal(fs.lstatSync(built.appDir).isDirectory(), true);

    // 1. Zero symlinks, zero node_modules, zero .DS_Store/.map inside bundle
    const entries = collectWalkEntries(built.appDir);
    assert.ok(entries.length >= 10);
    for (const entry of entries) {
      assert.equal(
        entry.stat.isSymbolicLink(),
        false,
        `Symlink forbidden inside .app bundle: ${entry.rel}`,
      );
      assert.equal(
        path.basename(entry.rel) === 'node_modules',
        false,
        `node_modules forbidden inside .app bundle: ${entry.rel}`,
      );
      assert.equal(
        entry.rel.endsWith('.map'),
        false,
        `Sourcemap forbidden inside .app bundle: ${entry.rel}`,
      );
    }

    // 2. PkgInfo
    assert.equal(fs.readFileSync(built.pkgInfoPath, 'utf8'), 'APPL????');

    // 3. Parse Contents/Info.plist via Python plistlib
    const plistJson = execFileSync(
      'python3',
      [
        '-c',
        `import json, plistlib, sys
with open(sys.argv[1], 'rb') as f:
    print(json.dumps(plistlib.load(f, fmt=plistlib.FMT_XML)))`,
        built.infoPlistPath,
      ],
      { encoding: 'utf8' },
    );
    const plist = JSON.parse(plistJson) as Record<string, unknown>;
    assert.equal(plist.CFBundleName, 'Chrome Reader');
    assert.equal(plist.CFBundleDisplayName, 'Chrome Reader');
    assert.equal(plist.CFBundleIdentifier, 'com.chromereader.desktop');
    assert.equal(plist.CFBundleExecutable, 'ChromeReader');
    assert.equal(plist.CFBundlePackageType, 'APPL');
    assert.equal(plist.CFBundleSignature, '????');
    assert.equal(plist.CFBundleIconFile, 'AppIcon');
    assert.equal(plist.CFBundleShortVersionString, pkgVersion);
    assert.equal(plist.CFBundleVersion, pkgVersion);
    assert.equal(plist.NSHighResolutionCapable, true);
    assert.equal(plist.NSPrincipalClass, 'NSApplication');
    assert.equal(typeof plist.NSAppleEventsUsageDescription, 'string');
    assert.ok(Array.isArray(plist.CFBundleDocumentTypes));

    const docExts = new Set<string>();
    for (const docType of plist.CFBundleDocumentTypes as Array<{
      CFBundleTypeExtensions?: string[];
    }>) {
      for (const ext of docType.CFBundleTypeExtensions ?? []) {
        docExts.add(ext.toLowerCase());
      }
    }
    for (const expectedExt of ['pdf', 'txt', 'md', 'markdown', 'html', 'htm']) {
      assert.ok(docExts.has(expectedExt), `Missing CFBundleDocumentTypes extension: ${expectedExt}`);
    }

    // 4. Validate AppIcon.icns header and PNG payloads
    const icns = fs.readFileSync(built.icnsPath);
    assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
    assert.equal(icns.readUInt32BE(4), icns.length);
    const foundChunks = new Set<string>();
    let offset = 8;
    while (offset < icns.length) {
      const chunkType = icns.subarray(offset, offset + 4).toString('ascii');
      const chunkLen = icns.readUInt32BE(offset + 4);
      assert.ok(chunkLen >= 8 && offset + chunkLen <= icns.length);
      const payload = icns.subarray(offset + 8, offset + chunkLen);
      foundChunks.add(chunkType);
      const expectedDim = EXPECTED_ICNS_PNG_DIMS.get(chunkType);
      assert.ok(expectedDim !== undefined, `Unexpected icns chunk type: ${chunkType}`);
      assert.equal(payload.subarray(0, 8).equals(PNG_MAGIC), true);
      assert.equal(payload.subarray(12, 16).toString('ascii'), 'IHDR');
      assert.equal(payload.readUInt32BE(16), expectedDim);
      assert.equal(payload.readUInt32BE(20), expectedDim);
      offset += chunkLen;
    }
    for (const requiredChunk of EXPECTED_ICNS_PNG_DIMS.keys()) {
      assert.ok(foundChunks.has(requiredChunk), `Missing .icns chunk ${requiredChunk}`);
    }

    // 5. Executable launcher ChromeReader checks
    const execStat = fs.lstatSync(built.executablePath);
    assert.equal((execStat.mode & 0o111) !== 0, true);
    const execScript = fs.readFileSync(built.executablePath, 'utf8');
    assert.equal(execScript.includes('\r\n'), false);
    assert.match(execScript, /^#!\/(?:bin\/sh|bin\/bash|usr\/bin\/env\s+)/);
    assert.equal(/\bpython3\b/.test(execScript), false);
    execFileSync('sh', ['-n', built.executablePath], { stdio: ['ignore', 'pipe', 'pipe'] });

    // 6. Bundled desktop.html (#app-version parity, zero inline scripts/handlers) & desktop.js (valid IIFE)
    const desktopHtml = fs.readFileSync(built.desktopHtmlPath, 'utf8');
    const escapedVer = pkgVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(desktopHtml, new RegExp(`id=["']app-version["'][^>]*>\\s*v${escapedVer}\\s*<`));
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(desktopHtml), false);
    assert.equal(/\bon[a-z]+\s*=/i.test(desktopHtml), false);

    const desktopJs = fs.readFileSync(built.desktopJsPath, 'utf8');
    assert.ok(desktopJs.length > 5000);
    execFileSync(process.execPath, ['--check', built.desktopJsPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.doesNotThrow(() => new vm.Script(desktopJs, { filename: built.desktopJsPath }));
    assert.equal(/\bchrome\.tts\b/.test(desktopJs), false);
    assert.equal(/AIza[0-9A-Za-z\-_]{20,}/.test(desktopJs), false);

    // 7. Package into .zip archive and inspect permissions + zero symlinks via Python zipfile
    const packaged = packageMacosApp({
      rootDir: ROOT_DIR,
      appDir: built.appDir,
      releaseDir,
      version: pkgVersion,
      quiet: true,
    });
    assert.equal(packaged.version, pkgVersion);
    assert.ok(fs.existsSync(packaged.archivePath));
    assert.ok(packaged.bytes > 1024);
    assert.ok(packaged.fileCount >= 8);

    const zipReportJson = execFileSync(
      'python3',
      [
        '-c',
        `import json, plistlib, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    assert zf.testzip() is None
    exec_mode = None
    has_symlink = False
    for info in zf.infolist():
        if ((info.external_attr >> 16) & 0o170000) == stat.S_IFLNK:
            has_symlink = True
        if info.filename == 'Chrome Reader.app/Contents/MacOS/ChromeReader':
            exec_mode = (info.external_attr >> 16) & 0o170777
    plist_data = plistlib.loads(zf.read('Chrome Reader.app/Contents/Info.plist'), fmt=plistlib.FMT_XML)
    print(json.dumps({
        'has_symlink': has_symlink,
        'exec_mode': exec_mode,
        'short_version': plist_data.get('CFBundleShortVersionString'),
        'bundle_version': plist_data.get('CFBundleVersion'),
    }))`,
        packaged.archivePath,
      ],
      { encoding: 'utf8' },
    );
    const zipReport = JSON.parse(zipReportJson) as {
      has_symlink: boolean;
      exec_mode: number | null;
      short_version: string;
      bundle_version: string;
    };
    assert.equal(zipReport.has_symlink, false);
    assert.equal(zipReport.exec_mode, 0o100755);
    assert.equal(zipReport.short_version, pkgVersion);
    assert.equal(zipReport.bundle_version, pkgVersion);

    // 8. Full verifyMacosApp pass
    const verifyRes = verifyMacosApp({
      rootDir: ROOT_DIR,
      appDir: built.appDir,
      archivePath: packaged.archivePath,
      expectedVersion: pkgVersion,
      requireArchive: true,
      throwOnError: true,
    });
    assert.equal(verifyRes.ok, true);
    assert.deepEqual(verifyRes.errors, []);
  });

  it('fails verifyMacosApp on version mismatch, chrome.tts injection, symlinks, missing +x, or non-executable ZIP entry', async () => {
    const pkgVersion = readPackageVersion();
    const tmpRoot = makeTempRoot('cr-macos-neg-');
    const baseOut = path.join(tmpRoot, 'base');

    const built = await buildMacosApp({
      rootDir: ROOT_DIR,
      outDir: baseOut,
      version: pkgVersion,
      quiet: true,
    });

    const cloneApp = (suffix: string): string => {
      const dest = path.join(tmpRoot, `copy-${suffix}`, 'Chrome Reader.app');
      fs.cpSync(built.appDir, dest, { recursive: true, dereference: true });
      return dest;
    };

    // Case 1: Version mismatch in Info.plist
    const verApp = cloneApp('version');
    const verPlistPath = path.join(verApp, 'Contents', 'Info.plist');
    fs.writeFileSync(
      verPlistPath,
      fs.readFileSync(verPlistPath, 'utf8').replaceAll(pkgVersion, '9.9.9'),
      'utf8',
    );
    assert.throws(
      () =>
        verifyMacosApp({
          rootDir: ROOT_DIR,
          appDir: verApp,
          expectedVersion: pkgVersion,
          skipSourceScan: true,
          throwOnError: true,
        }),
      /CFBundleShortVersionString|CFBundleVersion/,
    );

    // Case 1b: Version mismatch in desktop.html #app-version
    const htmlVerApp = cloneApp('html-version');
    const htmlPath = path.join(htmlVerApp, 'Contents', 'Resources', 'app', 'desktop.html');
    fs.writeFileSync(
      htmlPath,
      fs.readFileSync(htmlPath, 'utf8').replace(`v${pkgVersion}`, 'v0.0.1'),
      'utf8',
    );
    assert.throws(
      () =>
        verifyMacosApp({
          rootDir: ROOT_DIR,
          appDir: htmlVerApp,
          expectedVersion: pkgVersion,
          skipSourceScan: true,
          throwOnError: true,
        }),
      /#app-version/,
    );

    // Case 2: chrome.tts injection in bundled desktop.js
    const ttsApp = cloneApp('tts');
    const ttsJsPath = path.join(ttsApp, 'Contents', 'Resources', 'app', 'desktop.js');
    fs.appendFileSync(ttsJsPath, '\nchrome.tts.speak("forbidden");\n', 'utf8');
    assert.throws(
      () =>
        verifyMacosApp({
          rootDir: ROOT_DIR,
          appDir: ttsApp,
          expectedVersion: pkgVersion,
          skipSourceScan: true,
          throwOnError: true,
        }),
      /Forbidden chrome\.tts reference/,
    );

    // Case 3: Symlink injected inside .app bundle
    const symApp = cloneApp('symlink');
    fs.symlinkSync(
      path.join(symApp, 'Contents', 'PkgInfo'),
      path.join(symApp, 'Contents', 'Resources', 'bad-link'),
    );
    assert.throws(
      () =>
        verifyMacosApp({
          rootDir: ROOT_DIR,
          appDir: symApp,
          expectedVersion: pkgVersion,
          skipSourceScan: true,
          throwOnError: true,
        }),
      /Symlink forbidden/,
    );

    // Case 4: Missing executable bit on ChromeReader
    const chmodApp = cloneApp('chmod');
    fs.chmodSync(path.join(chmodApp, 'Contents', 'MacOS', 'ChromeReader'), 0o644);
    assert.throws(
      () =>
        verifyMacosApp({
          rootDir: ROOT_DIR,
          appDir: chmodApp,
          expectedVersion: pkgVersion,
          skipSourceScan: true,
          throwOnError: true,
        }),
      /executable permission/,
    );

    // Case 5: Non-executable ChromeReader inside ZIP archive
    const badZipPath = path.join(tmpRoot, 'bad-perm.zip');
    execFileSync(
      'python3',
      [
        '-c',
        `import os, stat, sys, zipfile
app_dir, out_zip = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for root, _, files in os.walk(app_dir):
        for f in files:
            full = os.path.join(root, f)
            arc = 'Chrome Reader.app/' + os.path.relpath(full, app_dir).replace(os.sep, '/')
            zi = zipfile.ZipInfo(arc)
            zi.create_system = 3
            zi.external_attr = (stat.S_IFREG | 0o644) << 16
            with open(full, 'rb') as fp:
                zf.writestr(zi, fp.read())`,
        built.appDir,
        badZipPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.throws(
      () =>
        verifyMacosApp({
          rootDir: ROOT_DIR,
          appDir: built.appDir,
          archivePath: badZipPath,
          expectedVersion: pkgVersion,
          requireArchive: true,
          skipSourceScan: true,
          throwOnError: true,
        }),
      /executable permission/,
    );
  });
});
