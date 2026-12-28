import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

const VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const APP_VERSION_EL_RE =
  /(<([a-zA-Z0-9-]+)\b[^>]*\bid=["']app-version["'][^>]*>)([\s\S]*?)(<\/\2>)/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, ' ');
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit non-interlaced RGB or RGBA PNG buffer into raw RGBA pixels.
 * @param {Buffer} pngBuf
 * @returns {{ width: number; height: number; rgba: Uint8Array }}
 */
export function decodePngRgba(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];
  let sawIhdr = false;
  let sawIend = false;

  while (pos + 12 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(pos);
    const type = pngBuf.subarray(pos + 4, pos + 8).toString('ascii');
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuf.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }
    const data = pngBuf.subarray(dataStart, dataEnd);
    const expectedCrc = pngBuf.readUInt32BE(dataEnd);
    const actualCrc = crc32(pngBuf.subarray(pos + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG CRC mismatch in chunk "${type}"`);
    }

    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Invalid PNG IHDR length');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      interlace = data[12];
      if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
        throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`);
      }
      if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error('Unsupported PNG compression, filter, or interlace method');
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }

    pos = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('Incomplete PNG structure');
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const expectedRawLen = height * (1 + stride);
  if (raw.length !== expectedRawLen) {
    throw new Error(`Unexpected PNG inflated length: ${raw.length} !== ${expectedRawLen}`);
  }

  const unfiltered = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowInStart = y * (1 + stride);
    const filterType = raw[rowInStart];
    const rowOutStart = y * stride;
    const prevRowOutStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const val = raw[rowInStart + 1 + x];
      const a = x >= bpp ? unfiltered[rowOutStart + x - bpp] : 0;
      const b = y > 0 ? unfiltered[prevRowOutStart + x] : 0;
      const c = y > 0 && x >= bpp ? unfiltered[prevRowOutStart + x - bpp] : 0;

      let recon;
      if (filterType === 0) {
        recon = val;
      } else if (filterType === 1) {
        recon = (val + a) & 0xff;
      } else if (filterType === 2) {
        recon = (val + b) & 0xff;
      } else if (filterType === 3) {
        recon = (val + ((a + b) >> 1)) & 0xff;
      } else if (filterType === 4) {
        recon = (val + paethPredictor(a, b, c)) & 0xff;
      } else {
        throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
      }
      unfiltered[rowOutStart + x] = recon;
    }
  }

  if (colorType === 6) {
    return { width, height, rgba: unfiltered };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < unfiltered.length; i += 3, j += 4) {
    rgba[j] = unfiltered[i];
    rgba[j + 1] = unfiltered[i + 1];
    rgba[j + 2] = unfiltered[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

/**
 * Resizes an RGBA pixel buffer via premultiplied-alpha bilinear filtering.
 * @param {Uint8Array} srcRgba
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} dstW
 * @param {number} dstH
 * @returns {Uint8Array}
 */
export function resizeRgbaBilinear(srcRgba, srcW, srcH, dstW, dstH) {
  const dst = new Uint8Array(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy += 1) {
    const sy = Math.max(0, Math.min(srcH - 1, ((dy + 0.5) * srcH) / dstH - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;

    for (let dx = 0; dx < dstW; dx += 1) {
      const sx = Math.max(0, Math.min(srcW - 1, ((dx + 0.5) * srcW) / dstW - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const a00 = srcRgba[i00 + 3];
      const a10 = srcRgba[i10 + 3];
      const a01 = srcRgba[i01 + 3];
      const a11 = srcRgba[i11 + 3];

      const alpha = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      const outIdx = (dy * dstW + dx) * 4;

      if (alpha <= 1e-4) {
        dst[outIdx] = 0;
        dst[outIdx + 1] = 0;
        dst[outIdx + 2] = 0;
        dst[outIdx + 3] = 0;
        continue;
      }

      const pr =
        srcRgba[i00] * a00 * w00 +
        srcRgba[i10] * a10 * w10 +
        srcRgba[i01] * a01 * w01 +
        srcRgba[i11] * a11 * w11;
      const pg =
        srcRgba[i00 + 1] * a00 * w00 +
        srcRgba[i10 + 1] * a10 * w10 +
        srcRgba[i01 + 1] * a01 * w01 +
        srcRgba[i11 + 1] * a11 * w11;
      const pb =
        srcRgba[i00 + 2] * a00 * w00 +
        srcRgba[i10 + 2] * a10 * w10 +
        srcRgba[i01 + 2] * a01 * w01 +
        srcRgba[i11 + 2] * a11 * w11;

      dst[outIdx] = Math.max(0, Math.min(255, Math.round(pr / alpha)));
      dst[outIdx + 1] = Math.max(0, Math.min(255, Math.round(pg / alpha)));
      dst[outIdx + 2] = Math.max(0, Math.min(255, Math.round(pb / alpha)));
      dst[outIdx + 3] = Math.max(0, Math.min(255, Math.round(alpha)));
    }
  }
  return dst;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  if (data.length > 0) {
    data.copy(out, 8);
  }
  const crcVal = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crcVal, 8 + data.length);
  return out;
}

/**
 * Encodes a raw RGBA buffer as an 8-bit RGBA PNG.
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {Buffer}
 */
export function encodePngRgba(rgba, width, height) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter adaptive
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const scanlines = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const outRow = y * (1 + stride);
    scanlines[outRow] = 0; // filter None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(scanlines, outRow + 1);
  }

  const compressed = zlib.deflateSync(scanlines, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates a valid macOS .icns icon archive from src/icons/*.png.
 * Includes PNG icon elements: icp4 (16x16), icp5 (32x32), icp6 (64x64),
 * ic07 (128x128), ic08 (256x256), and ic09 (512x512).
 * @param {string} iconsDir
 * @returns {Buffer}
 */
export function buildIcnsBuffer(iconsDir) {
  const icon16Path = path.join(iconsDir, 'icon-16.png');
  const icon32Path = path.join(iconsDir, 'icon-32.png');
  const icon128Path = path.join(iconsDir, 'icon-128.png');

  for (const required of [icon16Path, icon32Path, icon128Path]) {
    if (!fs.existsSync(required)) {
      throw new Error(`Missing required icon PNG for .icns generation: ${required}`);
    }
  }

  const png16 = fs.readFileSync(icon16Path);
  const png32 = fs.readFileSync(icon32Path);
  const png128 = fs.readFileSync(icon128Path);

  const decoded16 = decodePngRgba(png16);
  const decoded32 = decodePngRgba(png32);
  const decoded128 = decodePngRgba(png128);
  if (decoded16.width !== 16 || decoded16.height !== 16) {
    throw new Error(`Expected icon-16.png to be 16x16, got ${decoded16.width}x${decoded16.height}`);
  }
  if (decoded32.width !== 32 || decoded32.height !== 32) {
    throw new Error(`Expected icon-32.png to be 32x32, got ${decoded32.width}x${decoded32.height}`);
  }
  if (decoded128.width !== 128 || decoded128.height !== 128) {
    throw new Error(
      `Expected icon-128.png to be 128x128, got ${decoded128.width}x${decoded128.height}`,
    );
  }

  const png64 = encodePngRgba(
    resizeRgbaBilinear(decoded128.rgba, 128, 128, 64, 64),
    64,
    64,
  );
  const png256 = encodePngRgba(
    resizeRgbaBilinear(decoded128.rgba, 128, 128, 256, 256),
    256,
    256,
  );
  const png512 = encodePngRgba(
    resizeRgbaBilinear(decoded128.rgba, 128, 128, 512, 512),
    512,
    512,
  );

  const entries = [
    ['icp4', png16],
    ['icp5', png32],
    ['icp6', png64],
    ['ic07', png128],
    ['ic08', png256],
    ['ic09', png512],
  ];

  let totalLength = 8;
  for (const [, data] of entries) {
    totalLength += 8 + data.length;
  }

  const out = Buffer.allocUnsafe(totalLength);
  out.write('icns', 0, 4, 'ascii');
  out.writeUInt32BE(totalLength, 4);

  let offset = 8;
  for (const [chunkType, data] of entries) {
    out.write(chunkType, offset, 4, 'ascii');
    out.writeUInt32BE(8 + data.length, offset + 4);
    data.copy(out, offset + 8);
    offset += 8 + data.length;
  }

  return out;
}

/**
 * Generates an Apple XML 1.0 Info.plist string for the macOS app bundle.
 * @param {{ version: string; appName?: string; bundleIdentifier?: string }} params
 * @returns {string}
 */
export function buildInfoPlistXml({
  version,
  appName = 'Chrome Reader',
  bundleIdentifier = 'com.chromereader.desktop',
}) {
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new Error(`Invalid macOS bundle version: ${String(version)}`);
  }

  const v = escapeXml(version);
  const name = escapeXml(appName);
  const id = escapeXml(bundleIdentifier);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDevelopmentRegion</key>
\t<string>en</string>
\t<key>CFBundleDisplayName</key>
\t<string>${name}</string>
\t<key>CFBundleDocumentTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleTypeExtensions</key>
\t\t\t<array>
\t\t\t\t<string>pdf</string>
\t\t\t</array>
\t\t\t<key>CFBundleTypeName</key>
\t\t\t<string>PDF Document</string>
\t\t\t<key>CFBundleTypeRole</key>
\t\t\t<string>Viewer</string>
\t\t\t<key>LSHandlerRank</key>
\t\t\t<string>Alternate</string>
\t\t\t<key>LSItemContentTypes</key>
\t\t\t<array>
\t\t\t\t<string>com.adobe.pdf</string>
\t\t\t</array>
\t\t</dict>
\t\t<dict>
\t\t\t<key>CFBundleTypeExtensions</key>
\t\t\t<array>
\t\t\t\t<string>txt</string>
\t\t\t</array>
\t\t\t<key>CFBundleTypeName</key>
\t\t\t<string>Plain Text Document</string>
\t\t\t<key>CFBundleTypeRole</key>
\t\t\t<string>Viewer</string>
\t\t\t<key>LSHandlerRank</key>
\t\t\t<string>Alternate</string>
\t\t\t<key>LSItemContentTypes</key>
\t\t\t<array>
\t\t\t\t<string>public.plain-text</string>
\t\t\t</array>
\t\t</dict>
\t\t<dict>
\t\t\t<key>CFBundleTypeExtensions</key>
\t\t\t<array>
\t\t\t\t<string>md</string>
\t\t\t\t<string>markdown</string>
\t\t\t</array>
\t\t\t<key>CFBundleTypeName</key>
\t\t\t<string>Markdown Document</string>
\t\t\t<key>CFBundleTypeRole</key>
\t\t\t<string>Viewer</string>
\t\t\t<key>LSHandlerRank</key>
\t\t\t<string>Alternate</string>
\t\t\t<key>LSItemContentTypes</key>
\t\t\t<array>
\t\t\t\t<string>net.daringfireball.markdown</string>
\t\t\t</array>
\t\t</dict>
\t\t<dict>
\t\t\t<key>CFBundleTypeExtensions</key>
\t\t\t<array>
\t\t\t\t<string>html</string>
\t\t\t\t<string>htm</string>
\t\t\t</array>
\t\t\t<key>CFBundleTypeName</key>
\t\t\t<string>HTML Document</string>
\t\t\t<key>CFBundleTypeRole</key>
\t\t\t<string>Viewer</string>
\t\t\t<key>LSHandlerRank</key>
\t\t\t<string>Alternate</string>
\t\t\t<key>LSItemContentTypes</key>
\t\t\t<array>
\t\t\t\t<string>public.html</string>
\t\t\t</array>
\t\t</dict>
\t</array>
\t<key>CFBundleExecutable</key>
\t<string>ChromeReader</string>
\t<key>CFBundleIconFile</key>
\t<string>AppIcon</string>
\t<key>CFBundleIdentifier</key>
\t<string>${id}</string>
\t<key>CFBundleInfoDictionaryVersion</key>
\t<string>6.0</string>
\t<key>CFBundleName</key>
\t<string>${name}</string>
\t<key>CFBundlePackageType</key>
\t<string>APPL</string>
\t<key>CFBundleShortVersionString</key>
\t<string>${v}</string>
\t<key>CFBundleSignature</key>
\t<string>????</string>
\t<key>CFBundleVersion</key>
\t<string>${v}</string>
\t<key>LSMinimumSystemVersion</key>
\t<string>12.0</string>
\t<key>NSAppleEventsUsageDescription</key>
\t<string>Chrome Reader uses Apple Events when you request active browser tab capture from Safari or Google Chrome.</string>
\t<key>NSHighResolutionCapable</key>
\t<true/>
\t<key>NSPrincipalClass</key>
\t<string>NSApplication</string>
</dict>
</plist>
`;
}

function resolvePackageVersion(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing package.json at ${pkgPath}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    throw new Error(`Invalid package.json version: ${String(pkg.version)}`);
  }
  return pkg.version;
}

function copyRegularFilesNoSymlinks(srcDir, destDir, options = {}) {
  const { excludeNames = new Set(), filterFn = null } = options;
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Source directory missing: ${srcDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir);
  for (const entry of entries) {
    if (
      excludeNames.has(entry) ||
      entry === '.DS_Store' ||
      entry === 'Thumbs.db' ||
      entry === 'node_modules'
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry);
    const stat = fs.lstatSync(srcPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink forbidden in macOS bundle source: ${srcPath}`);
    }
    if (stat.isDirectory()) {
      copyRegularFilesNoSymlinks(srcPath, path.join(destDir, entry), options);
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    if (filterFn && !filterFn(entry, srcPath)) {
      continue;
    }
    fs.copyFileSync(srcPath, path.join(destDir, entry));
    fs.chmodSync(path.join(destDir, entry), 0o644);
  }
}

function syncDesktopHtmlVersion(rawHtml, version) {
  const stripped = stripHtmlComments(rawHtml);
  const checkMatch = APP_VERSION_EL_RE.exec(stripped);
  if (!checkMatch) {
    throw new Error('Missing #app-version element in src/desktop/desktop.html');
  }
  if (!APP_VERSION_EL_RE.test(rawHtml)) {
    throw new Error('Could not locate #app-version element outside comments in desktop.html');
  }
  const expectedText = `v${version}`;
  const updatedHtml = rawHtml.replace(APP_VERSION_EL_RE, `$1${expectedText}$4`);
  const verifyMatch = APP_VERSION_EL_RE.exec(stripHtmlComments(updatedHtml));
  if (!verifyMatch || verifyMatch[3].trim() !== expectedText) {
    throw new Error(
      `Failed to synchronize #app-version to "${expectedText}" in desktop.html`,
    );
  }
  return updatedHtml;
}

/**
 * Builds the standalone macOS Chrome Reader.app bundle inside outDir (default: dist-desktop/).
 * Never modifies dist/.
 * @param {{
 *   rootDir?: string;
 *   outDir?: string;
 *   version?: string;
 *   srcDesktopDir?: string;
 *   iconsDir?: string;
 *   appName?: string;
 *   quiet?: boolean;
 * }} [options]
 */
export async function buildMacosApp(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : DEFAULT_ROOT_DIR;
  const outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(rootDir, 'dist-desktop');
  const appName = options.appName ?? 'Chrome Reader';
  const version = options.version ?? resolvePackageVersion(rootDir);
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new Error(`Invalid version "${String(version)}" for macOS build`);
  }

  const srcDesktopDir = options.srcDesktopDir
    ? path.resolve(options.srcDesktopDir)
    : path.join(rootDir, 'src', 'desktop');
  const iconsDir = options.iconsDir
    ? path.resolve(options.iconsDir)
    : path.join(rootDir, 'src', 'icons');
  const quiet = options.quiet ?? false;

  const desktopTsEntry = path.join(srcDesktopDir, 'desktop.ts');
  const desktopCssEntry = path.join(srcDesktopDir, 'desktop.css');
  const desktopHtmlSrc = path.join(srcDesktopDir, 'desktop.html');
  const macosSrcDir = path.join(srcDesktopDir, 'macos');
  const launcherSrc = path.join(macosSrcDir, 'ChromeReader.sh');
  const jxaEntrySrc = path.join(macosSrcDir, 'app.jxa');

  for (const requiredFile of [
    desktopTsEntry,
    desktopCssEntry,
    desktopHtmlSrc,
    launcherSrc,
    jxaEntrySrc,
  ]) {
    if (!fs.existsSync(requiredFile)) {
      throw new Error(`Missing required desktop source file: ${requiredFile}`);
    }
    if (fs.lstatSync(requiredFile).isSymbolicLink()) {
      throw new Error(`Symlink forbidden for desktop source file: ${requiredFile}`);
    }
  }

  const appDir = path.join(outDir, `${appName}.app`);
  const contentsDir = path.join(appDir, 'Contents');
  const macosExecDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const appResourcesDir = path.join(resourcesDir, 'app');
  const macosResourcesDir = path.join(resourcesDir, 'macos');
  const iconsResourcesDir = path.join(resourcesDir, 'icons');

  // 1. Clean only target .app bundle inside outDir (never touch dist/)
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(macosExecDir, { recursive: true });
  fs.mkdirSync(appResourcesDir, { recursive: true });
  fs.mkdirSync(macosResourcesDir, { recursive: true });

  // 2. Write Contents/Info.plist and Contents/PkgInfo
  const infoPlistPath = path.join(contentsDir, 'Info.plist');
  fs.writeFileSync(infoPlistPath, buildInfoPlistXml({ version, appName }), 'utf8');
  fs.chmodSync(infoPlistPath, 0o644);

  const pkgInfoPath = path.join(contentsDir, 'PkgInfo');
  fs.writeFileSync(pkgInfoPath, Buffer.from('APPL????', 'ascii'));
  fs.chmodSync(pkgInfoPath, 0o644);

  // 3. Copy executable POSIX launcher script with 0o755
  const executablePath = path.join(macosExecDir, 'ChromeReader');
  const launcherRaw = fs.readFileSync(launcherSrc, 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(executablePath, launcherRaw, 'utf8');
  fs.chmodSync(executablePath, 0o755);

  // 4. Generate deterministic AppIcon.icns from src/icons/
  const icnsPath = path.join(resourcesDir, 'AppIcon.icns');
  fs.writeFileSync(icnsPath, buildIcnsBuffer(iconsDir));
  fs.chmodSync(icnsPath, 0o644);

  // 5. Copy synced desktop.html and icon assets
  const desktopHtmlPath = path.join(appResourcesDir, 'desktop.html');
  const rawHtml = fs.readFileSync(desktopHtmlSrc, 'utf8');
  const syncedHtml = syncDesktopHtmlVersion(rawHtml, version);
  fs.writeFileSync(desktopHtmlPath, syncedHtml, 'utf8');
  fs.chmodSync(desktopHtmlPath, 0o644);

  copyRegularFilesNoSymlinks(iconsDir, iconsResourcesDir);
  if (/\bsrc=["'](?:\.\/)?icons\//i.test(syncedHtml)) {
    copyRegularFilesNoSymlinks(iconsDir, path.join(appResourcesDir, 'icons'));
  }

  // 6. Bundle desktop.css and desktop.js via esbuild (self-contained IIFE for file:// WKWebView)
  const desktopCssPath = path.join(appResourcesDir, 'desktop.css');
  await esbuild.build({
    entryPoints: [desktopCssEntry],
    outfile: desktopCssPath,
    bundle: true,
    minify: false,
    sourcemap: false,
    logLevel: quiet ? 'silent' : 'info',
    loader: {
      '.png': 'dataurl',
      '.svg': 'dataurl',
      '.woff2': 'dataurl',
    },
  });
  fs.chmodSync(desktopCssPath, 0o644);

  const desktopJsPath = path.join(appResourcesDir, 'desktop.js');
  await esbuild.build({
    entryPoints: [desktopTsEntry],
    outfile: desktopJsPath,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['safari16', 'es2022'],
    sourcemap: false,
    logLevel: quiet ? 'silent' : 'info',
    loader: {
      '.png': 'dataurl',
      '.svg': 'dataurl',
      '.woff2': 'dataurl',
    },
  });
  fs.chmodSync(desktopJsPath, 0o644);

  // 7. Copy JXA host scripts (app.jxa + sibling .js files, excluding ChromeReader.sh)
  copyRegularFilesNoSymlinks(macosSrcDir, macosResourcesDir, {
    excludeNames: new Set(['ChromeReader.sh']),
    filterFn: (entry) => entry === 'app.jxa' || entry.endsWith('.js'),
  });

  if (!quiet) {
    console.log(`Built macOS app bundle v${version}: ${appDir}`);
  }

  return {
    version,
    outDir,
    appDir,
    contentsDir,
    infoPlistPath,
    pkgInfoPath,
    executablePath,
    icnsPath,
    appResourcesDir,
    macosResourcesDir,
    desktopHtmlPath,
    desktopCssPath,
    desktopJsPath,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[i + 1];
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
  buildMacosApp(cliOpts).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
