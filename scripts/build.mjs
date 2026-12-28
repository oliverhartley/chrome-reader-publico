import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { verifyDist } from './verify-dist.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

function copyDereferenced(srcPath, destPath) {
  if (!fs.existsSync(srcPath)) {
    return false;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.cpSync(srcPath, destPath, {
    recursive: true,
    dereference: true,
    force: true,
  });
  return true;
}

async function bundleIfPresent({ entryRel, outRel, format, external = [] }) {
  const entryPath = path.join(ROOT_DIR, entryRel);
  if (!fs.existsSync(entryPath)) {
    return false;
  }
  const outfile = path.join(ROOT_DIR, outRel);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [entryPath],
    outfile,
    bundle: true,
    format,
    platform: 'browser',
    target: 'chrome120',
    sourcemap: false,
    logLevel: 'info',
    external,
  });
  return true;
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const APP_VERSION_EL_RE =
  /(<([a-zA-Z0-9-]+)\b[^>]*\bid=["']app-version["'][^>]*>)([\s\S]*?)(<\/\2>)/i;

function incrementPatchVersion(version) {
  const parts = version.split('.');
  const lastIdx = parts.length - 1;
  parts[lastIdx] = String(Number.parseInt(parts[lastIdx], 10) + 1);
  return parts.join('.');
}

function syncExtensionVersion({ bump }) {
  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    throw new Error(`Invalid package.json version: ${String(pkg.version)}`);
  }

  if (bump) {
    pkg.version = incrementPatchVersion(pkg.version);
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }

  const version = pkg.version;

  const manifestPath = path.join(SRC_DIR, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== version) {
      manifest.version = version;
      fs.writeFileSync(
        manifestPath,
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8',
      );
    }
  }

  const sidepanelHtmlPath = path.join(SRC_DIR, 'sidepanel', 'sidepanel.html');
  if (fs.existsSync(sidepanelHtmlPath)) {
    const html = fs.readFileSync(sidepanelHtmlPath, 'utf8');
    if (APP_VERSION_EL_RE.test(html)) {
      const nextHtml = html.replace(APP_VERSION_EL_RE, `$1v${version}$4`);
      if (nextHtml !== html) {
        fs.writeFileSync(sidepanelHtmlPath, nextHtml, 'utf8');
      }
    }
  }

  return version;
}

export async function buildExtension(options = {}) {
  const strict = options.strict ?? process.argv.includes('--strict');
  const bump = options.bump ?? process.argv.includes('--bump');

  // 0. Validate and synchronize version across package.json, src/manifest.json, and src/sidepanel/sidepanel.html
  const version = syncExtensionVersion({ bump });

  // 1. Clean dist/ and recreate directory structure
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  // 2. Bundle whichever TypeScript entrypoints currently exist on disk
  const entrypoints = [
    {
      entryRel: 'src/content/extract-injected.ts',
      outRel: 'dist/content/extract-injected.js',
      format: 'iife',
    },
    {
      entryRel: 'src/background/service-worker.ts',
      outRel: 'dist/background/service-worker.js',
      format: 'esm',
    },
    {
      entryRel: 'src/offscreen/offscreen.ts',
      outRel: 'dist/offscreen/offscreen.js',
      format: 'esm',
      external: ['../vendor/pdfjs/pdf.min.mjs'],
    },
    {
      entryRel: 'src/sidepanel/sidepanel.ts',
      outRel: 'dist/sidepanel/sidepanel.js',
      format: 'esm',
      external: ['../vendor/pdfjs/pdf.min.mjs'],
    },
  ];

  const built = [];
  for (const ep of entrypoints) {
    if (await bundleIfPresent(ep)) {
      built.push(ep.outRel);
    }
  }

  // 3. Copy static manifest, icons, optional HTML/CSS, and dereferenced pdf.js assets
  copyDereferenced(
    path.join(SRC_DIR, 'manifest.json'),
    path.join(DIST_DIR, 'manifest.json'),
  );
  copyDereferenced(
    path.join(SRC_DIR, 'icons'),
    path.join(DIST_DIR, 'icons'),
  );
  copyDereferenced(
    path.join(SRC_DIR, 'offscreen', 'offscreen.html'),
    path.join(DIST_DIR, 'offscreen', 'offscreen.html'),
  );
  copyDereferenced(
    path.join(SRC_DIR, 'sidepanel', 'sidepanel.html'),
    path.join(DIST_DIR, 'sidepanel', 'sidepanel.html'),
  );
  copyDereferenced(
    path.join(SRC_DIR, 'sidepanel', 'sidepanel.css'),
    path.join(DIST_DIR, 'sidepanel', 'sidepanel.css'),
  );

  const pdfMinPath = path.join(ROOT_DIR, 'node_modules', 'pdfjs-dist', 'build', 'pdf.min.mjs');
  const pdfWorkerPath = path.join(
    ROOT_DIR,
    'node_modules',
    'pdfjs-dist',
    'build',
    'pdf.worker.min.mjs',
  );
  if (!copyDereferenced(pdfMinPath, path.join(DIST_DIR, 'vendor', 'pdfjs', 'pdf.min.mjs'))) {
    throw new Error(`Missing pdfjs-dist runtime asset: ${pdfMinPath}`);
  }
  if (
    !copyDereferenced(
      pdfWorkerPath,
      path.join(DIST_DIR, 'vendor', 'pdfjs', 'pdf.worker.min.mjs'),
    )
  ) {
    throw new Error(`Missing pdfjs-dist worker asset: ${pdfWorkerPath}`);
  }

  // 4. Verify dist/
  const allCoreEntrypointsPresent =
    fs.existsSync(path.join(SRC_DIR, 'background', 'service-worker.ts')) &&
    fs.existsSync(path.join(SRC_DIR, 'sidepanel', 'sidepanel.html')) &&
    fs.existsSync(path.join(SRC_DIR, 'offscreen', 'offscreen.html'));

  const allowMissingEntrypoints = strict ? false : !allCoreEntrypointsPresent;
  verifyDist({ allowMissingEntrypoints, rootDir: ROOT_DIR });

  console.log(
    `Build succeeded v${version} (${built.length} bundle(s)${allowMissingEntrypoints ? ', partial M1-M4 build' : ', full extension build'}).`,
  );
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  buildExtension().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
