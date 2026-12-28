import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const GOOGLE_API_KEY_RE = /AIza[0-9A-Za-z\-_]{20,}/;
const CHROME_TTS_RE = /\bchrome\.tts\b/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const APP_VERSION_RE =
  /<([a-zA-Z0-9-]+)\b[^>]*\bid=["']app-version["'][^>]*>([\s\S]*?)<\/\1>/i;
const FORBIDDEN_PERMISSIONS = new Set(['tts', 'tabs']);
const FORBIDDEN_HOST_PATTERNS = new Set([
  '<all_urls>',
  '*://*/*',
  '*://*',
  'http://*/*',
  'https://*/*',
]);
const TEXT_FILE_EXTS = new Set([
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

function stripJsComments(code) {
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
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (
        (state === 'sq' && ch === "'") ||
        (state === 'dq' && ch === '"') ||
        (state === 'tpl' && ch === '`')
      ) {
        state = 'normal';
        prevNonWs = ch;
        prevWord = '';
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

    // state === 'normal'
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

function validateManifestObject(manifest, label, errors) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push(`${label}: must be a JSON object`);
    return;
  }
  if (manifest.manifest_version !== 3) {
    errors.push(
      `${label}: manifest_version must be 3 (got ${String(manifest.manifest_version)})`,
    );
  }
  if (typeof manifest.description !== 'string' || manifest.description.trim().length === 0) {
    errors.push(`${label}: description must be a non-empty string`);
  } else if (manifest.description.length > 132) {
    errors.push(
      `${label}: Chrome Web Store description must be <= 132 chars (got ${manifest.description.length})`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'key')) {
    errors.push(`${label}: forbidden "key" property must not be committed`);
  }

  for (const field of ['permissions', 'optional_permissions']) {
    const perms = manifest[field];
    if (Array.isArray(perms)) {
      for (const perm of perms) {
        if (FORBIDDEN_PERMISSIONS.has(perm)) {
          errors.push(`${label}: forbidden permission "${perm}" in ${field}`);
        }
      }
    }
  }

  for (const field of ['host_permissions', 'optional_host_permissions']) {
    const hosts = manifest[field];
    if (Array.isArray(hosts) && hosts.length > 0) {
      errors.push(`${label}: ${field} must be empty/omitted (no host permissions required)`);
      for (const host of hosts) {
        if (FORBIDDEN_HOST_PATTERNS.has(host)) {
          errors.push(`${label}: overly broad host pattern "${host}" in ${field}`);
        }
      }
    }
  }

  if (manifest.commands && typeof manifest.commands === 'object') {
    const suggestedCount = Object.values(manifest.commands).filter(
      (cmd) => cmd && typeof cmd === 'object' && 'suggested_key' in cmd && cmd.suggested_key,
    ).length;
    if (suggestedCount > 4) {
      errors.push(
        `${label}: MV3 allows max 4 suggested_key entries in commands (found ${suggestedCount})`,
      );
    }
  }

  const csp = manifest.content_security_policy?.extension_pages;
  if (typeof csp === 'string') {
    if (/\bunsafe-inline\b|\bunsafe-eval\b/i.test(csp)) {
      errors.push(`${label}: CSP extension_pages must not permit unsafe-inline or unsafe-eval`);
    }
  }
}

function resolveDistFile(distDir, relPath) {
  const cleanRel = relPath.replace(/^\/+/, '');
  const resolved = path.resolve(distDir, cleanRel);
  const relToDist = path.relative(distDir, resolved);
  if (relToDist.startsWith('..') || path.isAbsolute(relToDist)) {
    return null;
  }
  return resolved;
}

function collectManifestReferencedPaths(manifest) {
  const refs = [];
  if (manifest.icons && typeof manifest.icons === 'object') {
    for (const iconPath of Object.values(manifest.icons)) {
      if (typeof iconPath === 'string') refs.push(iconPath);
    }
  }
  const defaultIcon = manifest.action?.default_icon;
  if (typeof defaultIcon === 'string') {
    refs.push(defaultIcon);
  } else if (defaultIcon && typeof defaultIcon === 'object') {
    for (const iconPath of Object.values(defaultIcon)) {
      if (typeof iconPath === 'string') refs.push(iconPath);
    }
  }
  if (typeof manifest.background?.service_worker === 'string') {
    refs.push(manifest.background.service_worker);
  }
  if (typeof manifest.side_panel?.default_path === 'string') {
    refs.push(manifest.side_panel.default_path);
  }
  refs.push('offscreen/offscreen.html');
  return [...new Set(refs)];
}

function checkHtmlSecurity(htmlPath, displayPath, errors) {
  const raw = fs.readFileSync(htmlPath, 'utf8');
  const html = stripHtmlComments(raw);

  // Check <script ...>...</script> tags
  const scriptTagRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;
  while ((match = scriptTagRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    if (!/\bsrc\s*=\s*(?:"[^"]+"|'[^']+'|[^\s>]+)/i.test(attrs)) {
      errors.push(`${displayPath}: inline <script> without src attribute is forbidden`);
    }
    if (body.trim().length > 0) {
      errors.push(`${displayPath}: <script> element must not contain inline code`);
    }
  }

  // Scan opening tags carefully for inline on*= event handler attributes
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
      // Inspect attribute names outside quoted attribute values
      let k = 0;
      while (k < tagBody.length && !/\s/.test(tagBody[k])) {
        k += 1; // skip tag name
      }
      while (k < tagBody.length) {
        while (k < tagBody.length && /\s/.test(tagBody[k])) k += 1;
        if (k >= tagBody.length || tagBody[k] === '/') break;
        const nameStart = k;
        while (k < tagBody.length && !/[\s=/>]/.test(tagBody[k])) k += 1;
        const attrName = tagBody.slice(nameStart, k);
        if (/^on[a-z]+$/i.test(attrName)) {
          let lookahead = k;
          while (lookahead < tagBody.length && /\s/.test(tagBody[lookahead])) {
            lookahead += 1;
          }
          if (tagBody[lookahead] === '=') {
            errors.push(
              `${displayPath}: inline event handler "${attrName}=" is forbidden under strict MV3 CSP`,
            );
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
}

/**
 * Verifies dist/ and src/ security, manifest policy, and packaging invariants.
 * @param {{ allowMissingEntrypoints?: boolean; rootDir?: string; throwOnError?: boolean }} [options]
 * @returns {{ ok: boolean; errors: string[] }}
 */
export function verifyDist(options = {}) {
  const {
    allowMissingEntrypoints = false,
    rootDir = DEFAULT_ROOT,
    throwOnError = true,
  } = options;

  const errors = [];
  const srcDir = path.join(rootDir, 'src');
  const distDir = path.join(rootDir, 'dist');
  const docsDir = path.join(rootDir, 'docs');
  const readmePath = path.join(rootDir, 'README.md');

  // 1. Check dist/ existence, zero symlinks, and zero node_modules
  if (!fs.existsSync(distDir)) {
    errors.push('dist/ directory does not exist (run npm run build first)');
  } else {
    const distStat = fs.lstatSync(distDir);
    if (distStat.isSymbolicLink()) {
      errors.push('dist/ itself must not be a symlink');
    } else if (!distStat.isDirectory()) {
      errors.push('dist/ must be a directory');
    } else {
      walkFiles(distDir, (fullPath, entryName, stat) => {
        const rel = path.relative(rootDir, fullPath);
        if (stat.isSymbolicLink()) {
          errors.push(`Symlink forbidden in dist/: ${rel}`);
        }
        if (entryName === 'node_modules') {
          errors.push(`node_modules forbidden in dist/: ${rel}`);
        }
      });
    }
  }

  // 2. Validate src/manifest.json and dist/manifest.json
  const manifestLocations = [
    { path: path.join(srcDir, 'manifest.json'), label: 'src/manifest.json', isDist: false },
    { path: path.join(distDir, 'manifest.json'), label: 'dist/manifest.json', isDist: true },
  ];

  let srcManifest = null;
  let distManifest = null;
  for (const loc of manifestLocations) {
    if (!fs.existsSync(loc.path)) {
      errors.push(`${loc.label}: missing file`);
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(loc.path, 'utf8'));
      validateManifestObject(parsed, loc.label, errors);
      if (loc.isDist) {
        distManifest = parsed;
      } else {
        srcManifest = parsed;
      }
    } catch (err) {
      errors.push(
        `${loc.label}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
        errors.push(`package.json: invalid version "${String(pkg.version)}"`);
      } else {
        if (srcManifest && srcManifest.version !== pkg.version) {
          errors.push(
            `src/manifest.json: version "${String(srcManifest.version)}" does not match package.json "${pkg.version}"`,
          );
        }
        if (distManifest && distManifest.version !== pkg.version) {
          errors.push(
            `dist/manifest.json: version "${String(distManifest.version)}" does not match package.json "${pkg.version}"`,
          );
        }
        const expectedVersionText = `v${pkg.version}`;
        const distSidepanelHtml = path.join(distDir, 'sidepanel', 'sidepanel.html');
        if (!allowMissingEntrypoints && fs.existsSync(distSidepanelHtml)) {
          const checkAppVersion = (htmlPath, displayPath) => {
            const stripped = stripHtmlComments(fs.readFileSync(htmlPath, 'utf8'));
            const match = APP_VERSION_RE.exec(stripped);
            if (!match) {
              errors.push(`${displayPath}: missing #app-version element`);
              return;
            }
            const actual = match[2].trim();
            if (actual !== expectedVersionText) {
              errors.push(
                `${displayPath}: #app-version is "${actual}", expected "${expectedVersionText}"`,
              );
            }
          };
          checkAppVersion(distSidepanelHtml, 'dist/sidepanel/sidepanel.html');
          const srcSidepanelHtml = path.join(srcDir, 'sidepanel', 'sidepanel.html');
          if (fs.existsSync(srcSidepanelHtml)) {
            checkAppVersion(srcSidepanelHtml, 'src/sidepanel/sidepanel.html');
          }
        }
      }
    } catch (err) {
      errors.push(
        `package.json: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  if (distManifest && !allowMissingEntrypoints) {
    const refs = collectManifestReferencedPaths(distManifest);
    for (const ref of refs) {
      const resolved = resolveDistFile(distDir, ref);
      if (!resolved || !fs.existsSync(resolved)) {
        errors.push(`dist/manifest.json: referenced file missing in dist/: ${ref}`);
      }
    }
  }

  // 3. Scan .js/.mjs/.html in dist/ and .ts/.js/.mjs/.html in src/ for chrome.tts in code
  const scanChromeTts = (baseDir, allowedExts) => {
    walkFiles(baseDir, (fullPath, entryName, stat) => {
      if (stat.isSymbolicLink() || stat.isDirectory()) return;
      const ext = path.extname(entryName).toLowerCase();
      if (!allowedExts.has(ext)) return;
      const raw = fs.readFileSync(fullPath, 'utf8');
      const stripped = ext === '.html' ? stripHtmlComments(raw) : stripJsComments(raw);
      if (CHROME_TTS_RE.test(stripped)) {
        errors.push(
          `Forbidden chrome.tts reference in ${path.relative(rootDir, fullPath)}`,
        );
      }
    });
  };
  scanChromeTts(srcDir, new Set(['.ts', '.js', '.mjs', '.html']));
  scanChromeTts(distDir, new Set(['.js', '.mjs', '.html']));

  // 4. Scan src/, dist/, docs/, and README.md for Google API key patterns
  const scanSecrets = (targetPath) => {
    if (!fs.existsSync(targetPath)) return;
    const targetStat = fs.lstatSync(targetPath);
    if (targetStat.isFile()) {
      const content = fs.readFileSync(targetPath, 'utf8');
      if (GOOGLE_API_KEY_RE.test(content)) {
        errors.push(
          `Potential Google API key literal found in ${path.relative(rootDir, targetPath)}`,
        );
      }
      return;
    }
    walkFiles(targetPath, (fullPath, entryName, stat) => {
      if (stat.isSymbolicLink() || stat.isDirectory()) return;
      const rel = path.relative(rootDir, fullPath);
      if (rel.startsWith(`tests${path.sep}fixtures`) || rel.includes('node_modules')) {
        return;
      }
      const ext = path.extname(entryName).toLowerCase();
      if (!TEXT_FILE_EXTS.has(ext)) return;
      const content = fs.readFileSync(fullPath, 'utf8');
      if (GOOGLE_API_KEY_RE.test(content)) {
        errors.push(`Potential Google API key literal found in ${rel}`);
      }
    });
  };
  scanSecrets(srcDir);
  scanSecrets(distDir);
  scanSecrets(docsDir);
  scanSecrets(readmePath);

  // 5. Check sidepanel.html and offscreen.html (when present) for inline <script> / on*= handlers
  const htmlCandidates = [
    path.join(srcDir, 'sidepanel', 'sidepanel.html'),
    path.join(distDir, 'sidepanel', 'sidepanel.html'),
    path.join(srcDir, 'offscreen', 'offscreen.html'),
    path.join(distDir, 'offscreen', 'offscreen.html'),
  ];
  for (const candidate of htmlCandidates) {
    if (fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
      checkHtmlSecurity(candidate, path.relative(rootDir, candidate), errors);
    }
  }

  if (errors.length > 0 && throwOnError) {
    throw new Error(`verify-dist failed:\n- ${errors.join('\n- ')}`);
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  const allowMissingEntrypoints = process.argv.includes('--allow-missing-entrypoints');
  try {
    verifyDist({ allowMissingEntrypoints });
    console.log(
      `verify-dist passed${allowMissingEntrypoints ? ' (--allow-missing-entrypoints)' : ''}.`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
