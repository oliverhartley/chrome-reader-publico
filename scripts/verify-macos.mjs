import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const GOOGLE_API_KEY_RE = /AIza[0-9A-Za-z\-_]{20,}/;
const CHROME_TTS_RE = /\bchrome\.tts\b/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const APP_VERSION_RE =
  /<([a-zA-Z0-9-]+)\b[^>]*\bid=["']app-version["'][^>]*>([\s\S]*?)<\/\1>/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const REQUIRED_DOC_EXTENSIONS = ['pdf', 'txt', 'md', 'markdown', 'html', 'htm'];
const ICNS_PNG_EXPECTED_DIMS = new Map([
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
  ['ic11', 32],
  ['ic12', 64],
  ['ic13', 256],
  ['ic14', 512],
]);
const CODE_SCAN_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.html', '.jxa', '.sh']);
const TEXT_SCAN_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.html',
  '.css',
  '.md',
  '.txt',
  '.jxa',
  '.sh',
  '.plist',
]);

function walkFiles(dirPath, onEntry) {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  const entries = fs.readdirSync(dirPath);
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry);
    const stat = fs.lstatSync(fullPath);
    onEntry(fullPath, entry, stat);
    if (!stat.isSymbolicLink() && stat.isDirectory() && entry !== 'node_modules') {
      walkFiles(fullPath, onEntry);
    }
  }
}

function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, ' ');
}

function stripShellComments(shText) {
  return shText
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('#')) return '';
      return line;
    })
    .join('\n');
}

function stripJsComments(code, options = {}) {
  const { stripStrings = false } = options;
  let out = '';
  let i = 0;
  const n = code.length;
  let state = 'normal'; // 'normal' | 'sq' | 'dq' | 'tpl' | 'line' | 'block' | 'regex'
  let inRegexClass = false;
  let prevNonWs = '';
  let prevWord = '';

  const REGEX_PREV_WORDS = new Set([
    'return',
    'throw',
    'case',
    'else',
    'typeof',
    'void',
    'delete',
    'await',
    'yield',
    'in',
    'instanceof',
    'of',
    'new',
  ]);

  while (i < n) {
    const ch = code[i];
    const next = i + 1 < n ? code[i + 1] : '';

    if (state === 'line') {
      if (ch === '\n') {
        state = 'normal';
        out += '\n';
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'normal';
        out += ' ';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    if (state === 'sq' || state === 'dq' || state === 'tpl') {
      if (ch === '\\' && i + 1 < n) {
        if (!stripStrings) out += ch + next;
        i += 2;
        continue;
      }
      if (
        (state === 'sq' && ch === "'") ||
        (state === 'dq' && ch === '"') ||
        (state === 'tpl' && ch === '`')
      ) {
        out += ch;
        state = 'normal';
        prevNonWs = ch;
        prevWord = '';
      } else if (!stripStrings) {
        out += ch;
      } else if (ch === '\n') {
        out += '\n';
      }
      i += 1;
      continue;
    }

    if (state === 'regex') {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '[') {
        inRegexClass = true;
      } else if (ch === ']') {
        inRegexClass = false;
      } else if (ch === '/' && !inRegexClass) {
        state = 'normal';
        prevNonWs = '/';
        prevWord = '';
      }
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      state = 'line';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block';
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = 'sq';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = 'dq';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      state = 'tpl';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/') {
      const regexAllowed =
        prevNonWs === '' ||
        '(=,:;![?&|{}~+-*%^<>'.includes(prevNonWs) ||
        REGEX_PREV_WORDS.has(prevWord);
      if (regexAllowed) {
        state = 'regex';
        inRegexClass = false;
        out += ch;
        i += 1;
        continue;
      }
    }

    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      prevWord += ch;
      prevNonWs = ch;
    } else if (!/\s/.test(ch)) {
      prevWord = '';
      prevNonWs = ch;
    }
    i += 1;
  }

  return out;
}

function checkDesktopHtmlSecurityAndAssets(htmlPath, appResourcesDir, expectedVersion, errors) {
  const displayPath = 'Contents/Resources/app/desktop.html';
  const raw = fs.readFileSync(htmlPath, 'utf8');
  if (raw.trim().length < 200) {
    errors.push(`${displayPath}: appears unexpectedly small/stub (${raw.length} bytes)`);
  }
  const html = stripHtmlComments(raw);

  // Check <script> tags: disallow inline scripts, inline bodies, and type="module" over file://
  const scriptTagRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let sawDesktopJs = false;
  let match;
  while ((match = scriptTagRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
    if (!srcMatch) {
      errors.push(`${displayPath}: inline <script> without src attribute is forbidden`);
    } else {
      const srcVal = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '';
      if (srcVal === 'desktop.js' || srcVal === './desktop.js') {
        sawDesktopJs = true;
      }
      if (!/^(?:https?:|data:|blob:)/i.test(srcVal)) {
        const assetPath = path.resolve(appResourcesDir, srcVal);
        if (!fs.existsSync(assetPath)) {
          errors.push(`${displayPath}: referenced script missing in bundle: ${srcVal}`);
        }
      }
    }
    if (body.trim().length > 0) {
      errors.push(`${displayPath}: <script> element must not contain inline code`);
    }
    if (/\btype\s*=\s*["']?module["']?/i.test(attrs)) {
      errors.push(
        `${displayPath}: <script type="module"> fails over file:// in WKWebView (use classic IIFE desktop.js)`,
      );
    }
  }
  if (!sawDesktopJs) {
    errors.push(`${displayPath}: missing <script src="desktop.js"></script> entrypoint`);
  }

  // Check inline on*= attributes
  let i = 0;
  while (i < html.length) {
    if (html[i] === '<' && i + 1 < html.length && /[A-Za-z]/.test(html[i + 1])) {
      let j = i + 1;
      let quote = null;
      while (j < html.length) {
        const c = html[j];
        if (quote) {
          if (c === quote) quote = null;
        } else {
          if (c === '"' || c === "'") quote = c;
          else if (c === '>') break;
        }
        j += 1;
      }
      const tagBody = html.slice(i + 1, j);
      let k = 0;
      while (k < tagBody.length && !/\s/.test(tagBody[k])) k += 1;
      while (k < tagBody.length) {
        while (k < tagBody.length && /\s/.test(tagBody[k])) k += 1;
        if (k >= tagBody.length || tagBody[k] === '/') break;
        const nameStart = k;
        while (k < tagBody.length && !/[\s=/>]/.test(tagBody[k])) k += 1;
        const attrName = tagBody.slice(nameStart, k);
        if (/^on[a-z]+$/i.test(attrName)) {
          let lookahead = k;
          while (lookahead < tagBody.length && /\s/.test(tagBody[lookahead])) lookahead += 1;
          if (tagBody[lookahead] === '=') {
            errors.push(`${displayPath}: inline event handler "${attrName}=" is forbidden`);
          }
        }
        while (k < tagBody.length && /\s/.test(tagBody[k])) k += 1;
        if (tagBody[k] === '=') {
          k += 1;
          while (k < tagBody.length && /\s/.test(tagBody[k])) k += 1;
          if (k < tagBody.length && (tagBody[k] === '"' || tagBody[k] === "'")) {
            const q = tagBody[k];
            k += 1;
            while (k < tagBody.length && tagBody[k] !== q) k += 1;
            if (k < tagBody.length) k += 1;
          } else {
            while (k < tagBody.length && !/[\s>]/.test(tagBody[k])) k += 1;
          }
        }
      }
      i = j + 1;
    } else {
      i += 1;
    }
  }

  // Check #app-version parity
  const expectedVersionText = `v${expectedVersion}`;
  const versionMatch = APP_VERSION_RE.exec(html);
  if (!versionMatch) {
    errors.push(`${displayPath}: missing #app-version element`);
  } else {
    const actual = versionMatch[2].trim();
    if (actual !== expectedVersionText) {
      errors.push(
        `${displayPath}: #app-version is "${actual}", expected "${expectedVersionText}"`,
      );
    }
  }

  // Check relative href / img src assets inside bundle
  const localRefRe = /\b(?:href|src)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let refMatch;
  while ((refMatch = localRefRe.exec(html)) !== null) {
    const refVal = refMatch[1] ?? refMatch[2] ?? '';
    if (!refVal || /^(?:https?:|data:|blob:|mailto:|#)/i.test(refVal)) {
      continue;
    }
    const cleanRef = refVal.split(/[?#]/)[0];
    const resolved = path.resolve(appResourcesDir, cleanRef);
    if (!fs.existsSync(resolved)) {
      errors.push(`${displayPath}: referenced asset missing in bundle: ${refVal}`);
    }
  }
}

function validateInfoPlistWithPython(plistPath, expectedVersion, errors) {
  const raw = fs.readFileSync(plistPath, 'utf8');
  if (!raw.includes('<?xml') || !raw.includes('<!DOCTYPE plist')) {
    errors.push('Contents/Info.plist: missing XML 1.0 or Apple plist DOCTYPE declaration');
  }

  const pyScript = `
import json, plistlib, sys
with open(sys.argv[1], 'rb') as f:
    data = plistlib.load(f, fmt=plistlib.FMT_XML)
print(json.dumps(data))
`;
  let parsed;
  try {
    const out = execFileSync('python3', ['-c', pyScript, plistPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    parsed = JSON.parse(out);
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim() : String(err);
    errors.push(`Contents/Info.plist: failed Python plistlib XML parse (${detail})`);
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('Contents/Info.plist: root plist value must be a <dict>');
    return null;
  }

  const exactExpected = {
    CFBundleName: 'Chrome Reader',
    CFBundleDisplayName: 'Chrome Reader',
    CFBundleIdentifier: 'com.chromereader.desktop',
    CFBundleExecutable: 'ChromeReader',
    CFBundlePackageType: 'APPL',
    CFBundleSignature: '????',
    CFBundleIconFile: 'AppIcon',
    NSPrincipalClass: 'NSApplication',
    CFBundleShortVersionString: expectedVersion,
    CFBundleVersion: expectedVersion,
  };
  for (const [key, expectedVal] of Object.entries(exactExpected)) {
    if (parsed[key] !== expectedVal) {
      errors.push(
        `Contents/Info.plist: ${key} is ${JSON.stringify(parsed[key])}, expected ${JSON.stringify(expectedVal)}`,
      );
    }
  }

  if (typeof parsed.LSMinimumSystemVersion !== 'string' || parsed.LSMinimumSystemVersion.trim() === '') {
    errors.push('Contents/Info.plist: LSMinimumSystemVersion must be a non-empty string');
  }
  if (parsed.NSHighResolutionCapable !== true) {
    errors.push('Contents/Info.plist: NSHighResolutionCapable must be boolean true');
  }
  if (
    typeof parsed.NSAppleEventsUsageDescription !== 'string' ||
    parsed.NSAppleEventsUsageDescription.trim().length < 10
  ) {
    errors.push('Contents/Info.plist: NSAppleEventsUsageDescription must be a descriptive string');
  }

  const docTypes = parsed.CFBundleDocumentTypes;
  if (!Array.isArray(docTypes) || docTypes.length === 0) {
    errors.push('Contents/Info.plist: CFBundleDocumentTypes must be a non-empty array');
  } else {
    const foundExts = new Set();
    for (const dt of docTypes) {
      if (dt && typeof dt === 'object' && Array.isArray(dt.CFBundleTypeExtensions)) {
        for (const ext of dt.CFBundleTypeExtensions) {
          if (typeof ext === 'string') foundExts.add(ext.toLowerCase());
        }
      }
    }
    for (const reqExt of REQUIRED_DOC_EXTENSIONS) {
      if (!foundExts.has(reqExt)) {
        errors.push(`Contents/Info.plist: CFBundleDocumentTypes missing ".${reqExt}" extension`);
      }
    }
  }

  return parsed;
}

function validateIcnsFile(icnsPath, errors) {
  const buf = fs.readFileSync(icnsPath);
  if (buf.length < 16) {
    errors.push('Contents/Resources/AppIcon.icns: file too small to be valid .icns');
    return;
  }
  if (buf.subarray(0, 4).toString('ascii') !== 'icns') {
    errors.push('Contents/Resources/AppIcon.icns: missing "icns" magic header');
    return;
  }
  const declaredLen = buf.readUInt32BE(4);
  if (declaredLen !== buf.length) {
    errors.push(
      `Contents/Resources/AppIcon.icns: header length (${declaredLen}) !== file size (${buf.length})`,
    );
    return;
  }

  let offset = 8;
  const seenTypes = new Set();
  let validPngCount = 0;

  while (offset < buf.length) {
    if (offset + 8 > buf.length) {
      errors.push(`Contents/Resources/AppIcon.icns: truncated chunk header at offset ${offset}`);
      return;
    }
    const chunkType = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkLen = buf.readUInt32BE(offset + 4);
    if (chunkLen < 8 || offset + chunkLen > buf.length) {
      errors.push(
        `Contents/Resources/AppIcon.icns: invalid chunk "${chunkType}" length ${chunkLen} at offset ${offset}`,
      );
      return;
    }
    const payload = buf.subarray(offset + 8, offset + chunkLen);
    seenTypes.add(chunkType);

    if (ICNS_PNG_EXPECTED_DIMS.has(chunkType)) {
      const expectedDim = ICNS_PNG_EXPECTED_DIMS.get(chunkType);
      if (payload.length < 24 || !payload.subarray(0, 8).equals(PNG_SIGNATURE)) {
        errors.push(
          `Contents/Resources/AppIcon.icns: chunk "${chunkType}" does not start with PNG magic`,
        );
      } else {
        const ihdrType = payload.subarray(12, 16).toString('ascii');
        const w = payload.readUInt32BE(16);
        const h = payload.readUInt32BE(20);
        if (ihdrType !== 'IHDR' || w !== expectedDim || h !== expectedDim) {
          errors.push(
            `Contents/Resources/AppIcon.icns: chunk "${chunkType}" expected ${expectedDim}x${expectedDim} PNG, got ${w}x${h}`,
          );
        } else {
          validPngCount += 1;
        }
      }
    }

    offset += chunkLen;
  }

  if (validPngCount === 0 || !seenTypes.has('ic07')) {
    errors.push(
      'Contents/Resources/AppIcon.icns: missing required PNG icon chunks (including ic07 128x128)',
    );
  }
}

function validateZipArchive(archivePath, expectedVersion, errors) {
  if (!fs.existsSync(archivePath)) {
    errors.push(`macOS ZIP archive missing: ${archivePath}`);
    return;
  }

  const pyScript = `
import json, plistlib, stat, sys, zipfile

zip_path = sys.argv[1]
expected_version = sys.argv[2]

required_entries = {
    'Chrome Reader.app/Contents/Info.plist',
    'Chrome Reader.app/Contents/PkgInfo',
    'Chrome Reader.app/Contents/MacOS/ChromeReader',
    'Chrome Reader.app/Contents/Resources/AppIcon.icns',
    'Chrome Reader.app/Contents/Resources/macos/app.jxa',
    'Chrome Reader.app/Contents/Resources/app/desktop.html',
    'Chrome Reader.app/Contents/Resources/app/desktop.css',
    'Chrome Reader.app/Contents/Resources/app/desktop.js',
}

with zipfile.ZipFile(zip_path, 'r') as zf:
    bad = zf.testzip()
    if bad is not None:
        raise AssertionError(f'Corrupt ZIP entry CRC: {bad}')

    infos = zf.infolist()
    names = set()
    exec_info = None
    for info in infos:
        name = info.filename
        names.add(name)
        if name.startswith('/') or '..' in name.split('/'):
            raise AssertionError(f'Unsafe ZIP path traversal entry: {name}')
        if 'node_modules/' in name or name.endswith('node_modules'):
            raise AssertionError(f'Forbidden node_modules in ZIP: {name}')
        if name.endswith('.DS_Store') or name.endswith('Thumbs.db') or name.endswith('.map'):
            raise AssertionError(f'Forbidden metadata/sourcemap in ZIP: {name}')

        file_type = (info.external_attr >> 16) & 0o170000
        if file_type == stat.S_IFLNK:
            raise AssertionError(f'Symlink entry forbidden in macOS ZIP: {name}')

        if name == 'Chrome Reader.app/Contents/MacOS/ChromeReader':
            exec_info = info

    missing = sorted(required_entries - names)
    if missing:
        raise AssertionError(f'ZIP missing required bundle entries: {", ".join(missing)}')

    assert exec_info is not None
    exec_mode = (exec_info.external_attr >> 16) & 0o777
    exec_type = (exec_info.external_attr >> 16) & 0o170000
    if exec_type != stat.S_IFREG:
        raise AssertionError(f'ChromeReader in ZIP must be a regular file (type={oct(exec_type)})')
    if (exec_mode & 0o111) == 0:
        raise AssertionError(f'ChromeReader in ZIP lacks executable permission bits (mode={oct(exec_mode)})')

    plist_data = plistlib.loads(zf.read('Chrome Reader.app/Contents/Info.plist'), fmt=plistlib.FMT_XML)
    if plist_data.get('CFBundleShortVersionString') != expected_version or plist_data.get('CFBundleVersion') != expected_version:
        raise AssertionError(
            f"ZIP Info.plist version mismatch: short={plist_data.get('CFBundleShortVersionString')} version={plist_data.get('CFBundleVersion')} expected={expected_version}"
        )

    print(json.dumps({
        'entries': len(infos),
        'files': len([i for i in infos if not i.is_dir()]),
        'exec_mode': oct(exec_mode),
    }))
`;

  try {
    execFileSync('python3', ['-c', pyScript, archivePath, expectedVersion], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim() : String(err);
    errors.push(`ZIP archive verification failed (${archivePath}): ${detail}`);
  }
}

function scanDirectoryForChromeTtsAndSecrets(targetPath, rootDir, errors, options = {}) {
  const { checkChromeTts = true, checkSecrets = true } = options;
  if (!fs.existsSync(targetPath)) {
    return;
  }

  const checkSingleFile = (filePath, entryName) => {
    const rel = path.relative(rootDir, filePath) || filePath;
    if (rel.includes('node_modules')) return;
    const ext = path.extname(entryName).toLowerCase();

    if (checkChromeTts && CODE_SCAN_EXTS.has(ext)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      let stripped = raw;
      if (ext === '.html') {
        stripped = stripHtmlComments(raw);
      } else if (ext === '.sh') {
        stripped = stripShellComments(raw);
      } else {
        stripped = stripJsComments(raw);
      }
      if (CHROME_TTS_RE.test(stripped)) {
        errors.push(`Forbidden chrome.tts reference in ${rel}`);
      }
    }

    if (checkSecrets && TEXT_SCAN_EXTS.has(ext)) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (GOOGLE_API_KEY_RE.test(content)) {
        errors.push(`Potential Google API key literal found in ${rel}`);
      }
    }
  };

  const targetStat = fs.lstatSync(targetPath);
  if (targetStat.isSymbolicLink()) {
    errors.push(`Symlink forbidden at scanned path: ${path.relative(rootDir, targetPath)}`);
    return;
  }
  if (targetStat.isFile()) {
    checkSingleFile(targetPath, path.basename(targetPath));
    return;
  }

  walkFiles(targetPath, (fullPath, entryName, stat) => {
    if (stat.isSymbolicLink() || stat.isDirectory()) return;
    checkSingleFile(fullPath, entryName);
  });
}

/**
 * Verifies the macOS .app bundle (and optional .zip release archive).
 * @param {{
 *   rootDir?: string;
 *   appDir?: string;
 *   archivePath?: string;
 *   requireArchive?: boolean;
 *   expectedVersion?: string;
 *   skipSourceScan?: boolean;
 *   throwOnError?: boolean;
 * }} [options]
 * @returns {{ ok: boolean; errors: string[]; version: string | null; appDir: string; archiveChecked: string | null }}
 */
export function verifyMacosApp(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : DEFAULT_ROOT;
  const errors = [];

  let pkgVersion = null;
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    errors.push(`package.json missing at ${pkgPath}`);
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
        errors.push(`package.json: invalid version "${String(pkg.version)}"`);
      } else {
        pkgVersion = pkg.version;
      }
    } catch (err) {
      errors.push(
        `package.json: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  const expectedVersion = options.expectedVersion ?? pkgVersion;
  if (!expectedVersion || !VERSION_RE.test(expectedVersion)) {
    errors.push(`Invalid expectedVersion: ${String(expectedVersion)}`);
  }

  const appDir = options.appDir
    ? path.resolve(options.appDir)
    : path.join(rootDir, 'dist-desktop', 'Chrome Reader.app');

  // 1. Bundle existence, zero symlinks, zero node_modules
  if (!fs.existsSync(appDir)) {
    errors.push(`macOS app bundle missing: ${appDir} (run npm run build:macos first)`);
  } else {
    const outDirParent = path.dirname(appDir);
    if (fs.existsSync(outDirParent) && fs.lstatSync(outDirParent).isSymbolicLink()) {
      errors.push(`Bundle parent directory must not be a symlink: ${outDirParent}`);
    }
    const appStat = fs.lstatSync(appDir);
    if (appStat.isSymbolicLink()) {
      errors.push(`macOS app bundle must not be a symlink: ${appDir}`);
    } else if (!appStat.isDirectory()) {
      errors.push(`macOS app bundle must be a directory: ${appDir}`);
    } else {
      walkFiles(appDir, (fullPath, entryName, stat) => {
        const rel = path.relative(appDir, fullPath);
        if (stat.isSymbolicLink()) {
          errors.push(`Symlink forbidden inside .app bundle: ${rel}`);
        }
        if (entryName === 'node_modules') {
          errors.push(`node_modules forbidden inside .app bundle: ${rel}`);
        }
        if (entryName === '.DS_Store' || entryName === 'Thumbs.db' || entryName.endsWith('.map')) {
          errors.push(`Forbidden artifact inside .app bundle: ${rel}`);
        }
      });
    }
  }

  const contentsDir = path.join(appDir, 'Contents');
  const infoPlistPath = path.join(contentsDir, 'Info.plist');
  const pkgInfoPath = path.join(contentsDir, 'PkgInfo');
  const executablePath = path.join(contentsDir, 'MacOS', 'ChromeReader');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const icnsPath = path.join(resourcesDir, 'AppIcon.icns');
  const macosResDir = path.join(resourcesDir, 'macos');
  const appResDir = path.join(resourcesDir, 'app');
  const appJxaPath = path.join(macosResDir, 'app.jxa');
  const desktopHtmlPath = path.join(appResDir, 'desktop.html');
  const desktopCssPath = path.join(appResDir, 'desktop.css');
  const desktopJsPath = path.join(appResDir, 'desktop.js');

  // 2. Info.plist
  if (!fs.existsSync(infoPlistPath) || !fs.lstatSync(infoPlistPath).isFile()) {
    errors.push('Contents/Info.plist: missing file');
  } else if (expectedVersion) {
    validateInfoPlistWithPython(infoPlistPath, expectedVersion, errors);
  }

  // 3. PkgInfo
  if (!fs.existsSync(pkgInfoPath) || !fs.lstatSync(pkgInfoPath).isFile()) {
    errors.push('Contents/PkgInfo: missing file');
  } else {
    const pkgInfo = fs.readFileSync(pkgInfoPath, 'utf8');
    if (pkgInfo !== 'APPL????') {
      errors.push(`Contents/PkgInfo: expected "APPL????", got ${JSON.stringify(pkgInfo)}`);
    }
  }

  // 4. Contents/MacOS/ChromeReader
  if (!fs.existsSync(executablePath) || !fs.lstatSync(executablePath).isFile()) {
    errors.push('Contents/MacOS/ChromeReader: missing executable');
  } else {
    const execStat = fs.lstatSync(executablePath);
    if ((execStat.mode & 0o111) === 0) {
      errors.push('Contents/MacOS/ChromeReader: missing executable permission (mode & 0o111 === 0)');
    }
    const execContent = fs.readFileSync(executablePath, 'utf8');
    if (execContent.trim().length < 20) {
      errors.push('Contents/MacOS/ChromeReader: launcher script is unexpectedly empty/stub');
    }
    if (!execContent.startsWith('#!/bin/sh') && !execContent.startsWith('#!/bin/bash') && !execContent.startsWith('#!/usr/bin/env ')) {
      errors.push('Contents/MacOS/ChromeReader: missing POSIX shebang (#!)');
    }
    if (execContent.includes('\r\n')) {
      errors.push('Contents/MacOS/ChromeReader: contains CRLF line endings');
    }
    const strippedExec = stripShellComments(execContent);
    if (/\/usr\/bin\/python3\b|\bpython3\b/.test(strippedExec)) {
      errors.push('Contents/MacOS/ChromeReader: must not invoke /usr/bin/python3 or python3');
    }
    try {
      execFileSync('sh', ['-n', executablePath], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      const detail = err?.stderr ? String(err.stderr).trim() : String(err);
      errors.push(`Contents/MacOS/ChromeReader: failed "sh -n" syntax check (${detail})`);
    }
  }

  // 5. AppIcon.icns
  if (!fs.existsSync(icnsPath) || !fs.lstatSync(icnsPath).isFile()) {
    errors.push('Contents/Resources/AppIcon.icns: missing icon file');
  } else {
    validateIcnsFile(icnsPath, errors);
  }

  // 6. Contents/Resources/macos/app.jxa and sibling .js files
  if (!fs.existsSync(appJxaPath) || !fs.lstatSync(appJxaPath).isFile()) {
    errors.push('Contents/Resources/macos/app.jxa: missing JXA host script');
  } else {
    const jxaEntries = fs.readdirSync(macosResDir);
    for (const entry of jxaEntries) {
      if (entry !== 'app.jxa' && !entry.endsWith('.js')) continue;
      const filePath = path.join(macosResDir, entry);
      const st = fs.lstatSync(filePath);
      if (!st.isFile()) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      if (entry === 'app.jxa' && content.trim().length < 200) {
        errors.push(`Contents/Resources/macos/${entry}: unexpectedly small/stub`);
      } else if (content.trim().length < 20) {
        errors.push(`Contents/Resources/macos/${entry}: empty file`);
      }
      if (/\b(?:TODO|FIXME|STUB_ONLY|NOT_IMPLEMENTED)\b/.test(content)) {
        errors.push(`Contents/Resources/macos/${entry}: contains placeholder stub marker`);
      }
      if (entry.endsWith('.js')) {
        try {
          execFileSync(process.execPath, ['--check', filePath], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          const detail = err?.stderr ? String(err.stderr).trim() : String(err);
          errors.push(`Contents/Resources/macos/${entry}: failed node --check (${detail})`);
        }
      } else {
        try {
          execFileSync(process.execPath, ['--input-type=commonjs', '--check'], {
            input: content,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          // Validate classic top-level script syntax (no unbundled ESM import/export in JXA)
          new vm.Script(content, { filename: filePath });
        } catch (err) {
          const detail = err?.stderr
            ? String(err.stderr).trim()
            : err instanceof Error
              ? err.message
              : String(err);
          errors.push(`Contents/Resources/macos/${entry}: failed JS/JXA syntax check (${detail})`);
        }
      }
    }
  }

  // 7. Contents/Resources/app/{desktop.html, desktop.css, desktop.js}
  if (!fs.existsSync(desktopHtmlPath) || !fs.lstatSync(desktopHtmlPath).isFile()) {
    errors.push('Contents/Resources/app/desktop.html: missing file');
  } else if (expectedVersion) {
    checkDesktopHtmlSecurityAndAssets(desktopHtmlPath, appResDir, expectedVersion, errors);
  }

  if (!fs.existsSync(desktopCssPath) || !fs.lstatSync(desktopCssPath).isFile()) {
    errors.push('Contents/Resources/app/desktop.css: missing file');
  } else {
    const css = fs.readFileSync(desktopCssPath, 'utf8');
    if (css.trim().length < 500) {
      errors.push(`Contents/Resources/app/desktop.css: unexpectedly small (${css.length} bytes)`);
    }
    if (/@import\s+(?:url\s*\()?\s*['"]\.\.?\//i.test(css)) {
      errors.push('Contents/Resources/app/desktop.css: contains unbundled relative @import');
    }
  }

  if (!fs.existsSync(desktopJsPath) || !fs.lstatSync(desktopJsPath).isFile()) {
    errors.push('Contents/Resources/app/desktop.js: missing file');
  } else {
    const js = fs.readFileSync(desktopJsPath, 'utf8');
    if (js.trim().length < 5000) {
      errors.push(`Contents/Resources/app/desktop.js: unexpectedly small (${js.length} bytes)`);
    }
    try {
      execFileSync(process.execPath, ['--check', desktopJsPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const detail = err?.stderr ? String(err.stderr).trim() : String(err);
      errors.push(`Contents/Resources/app/desktop.js: failed node --check (${detail})`);
    }
    try {
      new vm.Script(js, { filename: desktopJsPath });
    } catch (err) {
      errors.push(
        `Contents/Resources/app/desktop.js: not a valid classic IIFE bundle (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    const strippedJs = stripJsComments(js, { stripStrings: true });
    if (/^\s*(?:import|export)\s+/m.test(strippedJs)) {
      errors.push(
        'Contents/Resources/app/desktop.js: contains unbundled top-level import/export module syntax',
      );
    }
  }

  // 8. Scan src/desktop/, src/language/offline-detector.ts, and appDir for chrome.tts & API keys
  if (!options.skipSourceScan) {
    scanDirectoryForChromeTtsAndSecrets(path.join(rootDir, 'src', 'desktop'), rootDir, errors);
    scanDirectoryForChromeTtsAndSecrets(
      path.join(rootDir, 'src', 'language', 'offline-detector.ts'),
      rootDir,
      errors,
    );
  }
  if (fs.existsSync(appDir)) {
    scanDirectoryForChromeTtsAndSecrets(appDir, rootDir, errors);
  }

  // 9. Optional or required ZIP archive verification
  const explicitArchive = options.archivePath ? path.resolve(options.archivePath) : null;
  const defaultArchive =
    expectedVersion !== null && expectedVersion !== undefined
      ? path.join(rootDir, 'release', `Chrome-Reader-${expectedVersion}-macos.zip`)
      : null;

  let archiveChecked = null;
  if (explicitArchive) {
    archiveChecked = explicitArchive;
    if (expectedVersion) {
      validateZipArchive(explicitArchive, expectedVersion, errors);
    }
  } else if (options.requireArchive) {
    archiveChecked = defaultArchive;
    if (!defaultArchive) {
      errors.push('Cannot resolve default macOS ZIP archive path without valid version');
    } else if (expectedVersion) {
      validateZipArchive(defaultArchive, expectedVersion, errors);
    }
  } else if (defaultArchive && fs.existsSync(defaultArchive) && expectedVersion) {
    archiveChecked = defaultArchive;
    validateZipArchive(defaultArchive, expectedVersion, errors);
  }

  const throwOnError = options.throwOnError ?? true;
  if (errors.length > 0 && throwOnError) {
    throw new Error(`verify-macos failed:\n- ${errors.join('\n- ')}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    version: expectedVersion ?? null,
    appDir,
    archiveChecked,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require-archive') {
      opts.requireArchive = true;
    } else if (arg === '--skip-source-scan') {
      opts.skipSourceScan = true;
    } else if (arg.startsWith('--archive=')) {
      opts.archivePath = arg.slice('--archive='.length);
    } else if (arg === '--archive' && argv[i + 1]) {
      opts.archivePath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--app-dir=')) {
      opts.appDir = arg.slice('--app-dir='.length);
    } else if (arg === '--app-dir' && argv[i + 1]) {
      opts.appDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--version=')) {
      opts.expectedVersion = arg.slice('--version='.length);
    } else if (arg === '--version' && argv[i + 1]) {
      opts.expectedVersion = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--root-dir=')) {
      opts.rootDir = arg.slice('--root-dir='.length);
    } else if (arg === '--root-dir' && argv[i + 1]) {
      opts.rootDir = argv[i + 1];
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
    const result = verifyMacosApp({ ...cliOpts, throwOnError: true });
    console.log(
      `verify-macos passed (v${result.version}: ${result.appDir}${result.archiveChecked ? ` + ${result.archiveChecked}` : ''}).`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
