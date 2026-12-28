import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

export const DEFAULT_EXTENSION_ID = 'your-extension-id-here';
export const CWS_DEV_CONSOLE_URL = 'https://chrome.google.com/webstore/devconsole';
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const CWS_API_BASE_URL = 'https://www.googleapis.com/chromewebstore/v1.1';
export const CWS_UPLOAD_BASE_URL = 'https://www.googleapis.com/upload/chromewebstore/v1.1';

export const EXPECTED_CWS_ASSETS = [
  'release/icon-128.png',
  'release/screenshot-1-light-1280x800.png',
  'release/screenshot-2-dark-1280x800.png',
  'release/promo-small-440x280.png',
];

const SECRET_ENV_KEYS = new Set([
  'CWS_CLIENT_ID',
  'CWS_CLIENT_SECRET',
  'CWS_REFRESH_TOKEN',
]);

/**
 * Parses CLI arguments for publish-cws.
 * @param {string[]} argv
 */
export function parseArgs(argv = []) {
  const opts = {
    help: false,
    setupGuide: false,
    dryRun: false,
    status: false,
    upload: false,
    publish: false,
    target: 'default',
    deployPercentage: undefined,
    zip: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--setup-guide') {
      opts.setupGuide = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--status') {
      opts.status = true;
    } else if (arg === '--upload') {
      opts.upload = true;
    } else if (arg === '--publish') {
      opts.publish = true;
    } else if (arg === '--target' || arg.startsWith('--target=')) {
      const value = arg.startsWith('--target=') ? arg.slice('--target='.length) : argv[++i];
      if (value !== 'default' && value !== 'trustedTesters') {
        throw new Error(
          `Invalid --target value "${value ?? ''}". Expected "default" or "trustedTesters".`,
        );
      }
      opts.target = value;
    } else if (arg === '--deploy-percentage' || arg.startsWith('--deploy-percentage=')) {
      const raw = arg.startsWith('--deploy-percentage=')
        ? arg.slice('--deploy-percentage='.length)
        : argv[++i];
      if (!raw || !/^\d+$/.test(raw)) {
        throw new Error(
          `Invalid --deploy-percentage value "${raw ?? ''}". Expected an integer between 1 and 100.`,
        );
      }
      const parsed = Number.parseInt(raw, 10);
      if (parsed < 1 || parsed > 100) {
        throw new Error(
          `Invalid --deploy-percentage value "${raw}". Expected an integer between 1 and 100.`,
        );
      }
      opts.deployPercentage = parsed;
    } else if (arg === '--zip' || arg.startsWith('--zip=')) {
      const value = arg.startsWith('--zip=') ? arg.slice('--zip='.length) : argv[++i];
      if (!value) {
        throw new Error('Missing path for --zip.');
      }
      opts.zip = value;
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }

  if (!opts.help && !opts.setupGuide && !opts.dryRun && !opts.status && !opts.upload && !opts.publish) {
    opts.dryRun = true;
  }

  return opts;
}

/**
 * Parses a dotenv-style file (`.env.cws`) into a key/value map without mutating process.env.
 * @param {string} envPath
 * @returns {Record<string, string>}
 */
export function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) {
    return {};
  }
  const content = fs.readFileSync(envPath, 'utf8');
  const parsed = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.indexOf(' #');
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    parsed[key] = value;
  }

  return parsed;
}

/**
 * Resolves CWS configuration from process.env (priority) and `.env.cws` in rootDir.
 */
export function resolveCwsConfig({ rootDir = DEFAULT_ROOT_DIR, env = process.env } = {}) {
  const envFilePath = path.join(rootDir, '.env.cws');
  const fileExists = fs.existsSync(envFilePath);
  const fileVars = loadEnvFile(envFilePath);

  const pick = (key, fallback = '') => {
    const fromEnv = env?.[key];
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      return fromEnv.trim();
    }
    const fromFile = fileVars[key];
    if (typeof fromFile === 'string' && fromFile.trim() !== '') {
      return fromFile.trim();
    }
    return fallback;
  };

  const extensionId = pick('CWS_EXTENSION_ID', DEFAULT_EXTENSION_ID);
  const clientId = pick('CWS_CLIENT_ID', '');
  const clientSecret = pick('CWS_CLIENT_SECRET', '');
  const refreshToken = pick('CWS_REFRESH_TOKEN', '');

  const envStatus = {
    CWS_EXTENSION_ID: Boolean(extensionId),
    CWS_CLIENT_ID: Boolean(clientId),
    CWS_CLIENT_SECRET: Boolean(clientSecret),
    CWS_REFRESH_TOKEN: Boolean(refreshToken),
  };

  const missingAuthVars = ['CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN'].filter(
    (key) => !envStatus[key],
  );

  return {
    envFilePath,
    envFileExists: fileExists,
    extensionId,
    clientId,
    clientSecret,
    refreshToken,
    envStatus,
    missingAuthVars,
  };
}

/**
 * Reads package.json version from rootDir.
 */
export function readPackageVersion(rootDir = DEFAULT_ROOT_DIR) {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg.version || typeof pkg.version !== 'string') {
    throw new Error(`Missing "version" in ${pkgPath}`);
  }
  return pkg.version;
}

/**
 * Resolves default or user-supplied ZIP path and validates release ZIP + PNG assets.
 */
export function validateReleaseArtifacts({ rootDir = DEFAULT_ROOT_DIR, zip } = {}) {
  const version = readPackageVersion(rootDir);
  const defaultZipRel = path.join('release', `chrome-reader-v${version}.zip`);
  const zipPath = zip ? path.resolve(rootDir, zip) : path.join(rootDir, defaultZipRel);

  const errors = [];
  let zipSizeBytes = 0;

  if (!fs.existsSync(zipPath)) {
    errors.push(`Release ZIP missing: ${zipPath} (run "npm run package:cws")`);
  } else {
    const stat = fs.statSync(zipPath);
    if (!stat.isFile() || stat.size === 0) {
      errors.push(`Release ZIP is empty or not a regular file: ${zipPath}`);
    } else {
      zipSizeBytes = stat.size;
    }
  }

  const assets = EXPECTED_CWS_ASSETS.map((relPath) => {
    const absPath = path.join(rootDir, relPath);
    const exists = fs.existsSync(absPath) && fs.statSync(absPath).size > 0;
    if (!exists) {
      errors.push(`CWS asset missing or empty: ${absPath} (run "npm run assets:cws")`);
    }
    return {
      relPath,
      absPath,
      exists,
      sizeBytes: exists ? fs.statSync(absPath).size : 0,
    };
  });

  return {
    ok: errors.length === 0,
    version,
    zipPath,
    zipSizeBytes,
    assets,
    errors,
  };
}

export function getCwsEndpoints(
  extensionId,
  { target = 'default', deployPercentage } = {},
) {
  const encodedId = encodeURIComponent(extensionId);
  const publishParams = new URLSearchParams();
  if (target) {
    publishParams.set('publishTarget', target);
  }
  if (deployPercentage !== undefined) {
    publishParams.set('deployPercentage', String(deployPercentage));
  }
  const publishQuery = publishParams.toString();

  return {
    tokenUrl: OAUTH_TOKEN_URL,
    statusUrl: `${CWS_API_BASE_URL}/items/${encodedId}?projection=DRAFT`,
    uploadUrl: `${CWS_UPLOAD_BASE_URL}/items/${encodedId}`,
    publishUrl: `${CWS_API_BASE_URL}/items/${encodedId}/publish${publishQuery ? `?${publishQuery}` : ''}`,
  };
}

async function readJsonSafe(response) {
  const text = await response.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    return { rawText: text };
  }
}

function sanitizeErrorDetails(payload) {
  if (!payload || typeof payload !== 'object') {
    return String(payload ?? '');
  }
  const copy = { ...payload };
  for (const key of ['access_token', 'refresh_token', 'client_secret', 'client_id']) {
    if (key in copy) {
      copy[key] = '[REDACTED]';
    }
  }
  return JSON.stringify(copy);
}

/**
 * Refreshes an OAuth2 access token using a CWS refresh token.
 */
export async function refreshAccessToken(config, fetchImpl = fetch) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
    grant_type: 'refresh_token',
  });

  const response = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.access_token) {
    const reason =
      payload.error_description || payload.error || `HTTP ${response.status}`;
    throw new Error(`OAuth2 token refresh failed: ${reason}`);
  }

  return payload.access_token;
}

/**
 * Fetches current DRAFT status for the CWS item.
 */
export async function getItemStatus(extensionId, accessToken, fetchImpl = fetch) {
  const { statusUrl } = getCwsEndpoints(extensionId);
  const response = await fetchImpl(statusUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-api-version': '2',
    },
  });

  const payload = await readJsonSafe(response);
  if (!response.ok) {
    throw new Error(
      `CWS status check failed (HTTP ${response.status}): ${sanitizeErrorDetails(payload)}`,
    );
  }
  return payload;
}

/**
 * Uploads a ZIP package to the Chrome Web Store draft item.
 */
export async function uploadExtensionZip(
  extensionId,
  zipPath,
  accessToken,
  fetchImpl = fetch,
) {
  const { uploadUrl } = getCwsEndpoints(extensionId);
  const zipBytes = fs.readFileSync(zipPath);

  const response = await fetchImpl(uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-api-version': '2',
      'Content-Type': 'application/zip',
    },
    body: zipBytes,
  });

  const payload = await readJsonSafe(response);
  if (!response.ok) {
    throw new Error(
      `CWS upload failed (HTTP ${response.status}): ${sanitizeErrorDetails(payload)}`,
    );
  }
  if (payload.uploadState === 'FAILURE') {
    throw new Error(
      `CWS upload rejected (uploadState=FAILURE): ${sanitizeErrorDetails(payload.itemError || payload)}`,
    );
  }
  return payload;
}

/**
 * Publishes the uploaded draft item in the Chrome Web Store.
 */
export async function publishExtension(
  extensionId,
  accessToken,
  { target = 'default', deployPercentage } = {},
  fetchImpl = fetch,
) {
  const { publishUrl } = getCwsEndpoints(extensionId, { target, deployPercentage });
  const requestBody = {};
  if (target) {
    requestBody.target = target;
  }
  if (deployPercentage !== undefined) {
    requestBody.deployPercentage = deployPercentage;
  }

  const response = await fetchImpl(publishUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'x-goog-api-version': '2',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(requestBody),
  });

  const payload = await readJsonSafe(response);
  if (!response.ok) {
    throw new Error(
      `CWS publish failed (HTTP ${response.status}): ${sanitizeErrorDetails(payload)}`,
    );
  }
  const statuses = Array.isArray(payload.status) ? payload.status : [];
  const hasFailure =
    statuses.length > 0 &&
    !statuses.includes('OK') &&
    !statuses.includes('ITEM_PENDING_REVIEW');
  if (hasFailure) {
    throw new Error(
      `CWS publish returned error status (${statuses.join(', ')}): ${sanitizeErrorDetails(payload)}`,
    );
  }
  return payload;
}

export function formatHelp() {
  return [
    'Chrome Web Store Publish CLI (scripts/publish-cws.mjs)',
    '',
    'Usage:',
    '  node scripts/publish-cws.mjs [options]',
    '',
    'Options:',
    '  --help, -h                 Show this help text',
    '  --setup-guide              Show one-time OAuth2 & .env.cws setup steps',
    '  --dry-run                  Validate ZIP, PNG assets, and env vars without network calls (default)',
    '  --status                   Fetch current CWS item draft status',
    '  --upload                   Upload the packaged ZIP to CWS draft',
    '  --publish                  Publish the uploaded CWS draft',
    '  --target=<mode>            Publish target: default | trustedTesters (default: default)',
    '  --deploy-percentage=<1-100> Staged rollout percentage (1-100)',
    '  --zip=<path>               Custom path to extension ZIP (defaults to release/chrome-reader-v<version>.zip)',
    '',
    'Environment (.env.cws or process.env):',
    `  CWS_EXTENSION_ID           Extension ID (default: ${DEFAULT_EXTENSION_ID})`,
    '  CWS_CLIENT_ID              Google Cloud OAuth2 Desktop Client ID',
    '  CWS_CLIENT_SECRET          Google Cloud OAuth2 Desktop Client Secret',
    '  CWS_REFRESH_TOKEN          OAuth2 Refresh Token with chromewebstore scope',
  ].join('\n');
}

export function formatSetupGuide() {
  return [
    'Chrome Web Store API Setup Guide (.env.cws)',
    '========================================',
    '1. Open Google Cloud Console -> APIs & Services -> Library and enable "Chrome Web Store API".',
    '2. Configure OAuth consent screen (External with your test user) and add scope:',
    '   https://www.googleapis.com/auth/chromewebstore',
    '3. Create an OAuth 2.0 Client ID (Application type: Desktop app) to obtain Client ID and Client Secret.',
    '4. Generate a refresh token via OAuth Playground or local auth flow using scope:',
    '   https://www.googleapis.com/auth/chromewebstore',
    '5. Copy .env.cws.example to .env.cws (already gitignored via .env*) and fill in:',
    `   CWS_EXTENSION_ID=${DEFAULT_EXTENSION_ID}`,
    '   CWS_CLIENT_ID=...',
    '   CWS_CLIENT_SECRET=...',
    '   CWS_REFRESH_TOKEN=...',
    '6. Verify locally without making network calls:',
    '   npm run publish:cws -- --dry-run',
    '',
    `Note: Store Listing descriptions, screenshots, and promo tiles are still edited in ${CWS_DEV_CONSOLE_URL}.`,
  ].join('\n');
}

function formatEnvSummary(config) {
  const lines = [
    `  .env.cws file: ${config.envFileExists ? 'found' : 'not found'} (${config.envFilePath})`,
  ];
  for (const [key, isSet] of Object.entries(config.envStatus)) {
    if (SECRET_ENV_KEYS.has(key)) {
      lines.push(`  ${key}: ${isSet ? 'set (redacted)' : 'missing'}`);
    } else {
      lines.push(
        `  ${key}: ${isSet ? `set (${config.extensionId})` : 'missing'}`,
      );
    }
  }
  return lines;
}

/**
 * Executes the CWS publish workflow cleanly with injectable fetch & logger.
 */
export async function publishWorkflow(
  argvOrOpts,
  {
    rootDir = DEFAULT_ROOT_DIR,
    env = process.env,
    fetchImpl = fetch,
    log = (line) => console.log(line),
  } = {},
) {
  const opts = Array.isArray(argvOrOpts) ? parseArgs(argvOrOpts) : argvOrOpts;

  if (opts.help) {
    const text = formatHelp();
    log(text);
    return { mode: 'help', ok: true };
  }

  if (opts.setupGuide) {
    const text = formatSetupGuide();
    log(text);
    return { mode: 'setup-guide', ok: true };
  }

  const config = resolveCwsConfig({ rootDir, env });
  const endpoints = getCwsEndpoints(config.extensionId, {
    target: opts.target,
    deployPercentage: opts.deployPercentage,
  });

  if (opts.dryRun) {
    const validation = validateReleaseArtifacts({ rootDir, zip: opts.zip });
    log('CWS Publish Dry Run');
    log('-------------------');
    log(`Extension ID: ${config.extensionId}`);
    log(`Version: ${validation.version}`);
    log(
      `ZIP package: ${validation.zipPath} (${validation.zipSizeBytes > 0 ? `${validation.zipSizeBytes} bytes` : 'missing'})`,
    );
    log('CWS PNG assets:');
    for (const asset of validation.assets) {
      log(
        `  - ${asset.relPath}: ${asset.exists ? `ok (${asset.sizeBytes} bytes)` : 'MISSING'}`,
      );
    }
    log('Environment variables:');
    for (const line of formatEnvSummary(config)) {
      log(line);
    }

    log('Planned API endpoints:');
    log(`  - OAuth2 token refresh: POST ${endpoints.tokenUrl}`);
    if (opts.status || (!opts.upload && !opts.publish)) {
      log(`  - Check draft status:   GET  ${endpoints.statusUrl}`);
    }
    if (opts.upload || (!opts.status && !opts.publish)) {
      log(`  - Upload package ZIP:   PUT  ${endpoints.uploadUrl}`);
    }
    if (opts.publish || (!opts.status && !opts.upload)) {
      log(`  - Publish draft item:   POST ${endpoints.publishUrl}`);
    }
    log(
      `Note: Store Listing text, screenshots, and promo tiles are updated in CWS Developer Console (${CWS_DEV_CONSOLE_URL}).`,
    );

    if (!validation.ok) {
      throw new Error(`Dry-run validation failed:\n- ${validation.errors.join('\n- ')}`);
    }

    return {
      mode: 'dry-run',
      ok: true,
      config: {
        extensionId: config.extensionId,
        envFileExists: config.envFileExists,
        envStatus: config.envStatus,
        missingAuthVars: config.missingAuthVars,
      },
      validation,
      endpoints,
    };
  }

  if (config.missingAuthVars.length > 0) {
    throw new Error(
      `Missing required OAuth credentials: ${config.missingAuthVars.join(', ')}. ` +
        `Copy .env.cws.example to .env.cws or run "node scripts/publish-cws.mjs --setup-guide".`,
    );
  }

  let zipPath;
  if (opts.upload) {
    const version = readPackageVersion(rootDir);
    zipPath = opts.zip
      ? path.resolve(rootDir, opts.zip)
      : path.join(rootDir, 'release', `chrome-reader-v${version}.zip`);
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
      throw new Error(`Release ZIP not found or empty: ${zipPath} (run "npm run package:cws")`);
    }
  }

  log(`Refreshing OAuth2 access token for CWS item ${config.extensionId}...`);
  const accessToken = await refreshAccessToken(config, fetchImpl);

  const results = {
    mode: 'live',
    ok: true,
    extensionId: config.extensionId,
  };

  if (opts.status) {
    log(`Fetching draft status: GET ${endpoints.statusUrl}`);
    results.status = await getItemStatus(config.extensionId, accessToken, fetchImpl);
    log(`Draft status: ${JSON.stringify(results.status)}`);
  }

  if (opts.upload) {
    log(`Uploading ZIP (${zipPath}): PUT ${endpoints.uploadUrl}`);
    results.upload = await uploadExtensionZip(
      config.extensionId,
      zipPath,
      accessToken,
      fetchImpl,
    );
    log(`Upload result: ${JSON.stringify(results.upload)}`);
  }

  if (opts.publish) {
    log(`Publishing draft: POST ${endpoints.publishUrl}`);
    results.publish = await publishExtension(
      config.extensionId,
      accessToken,
      {
        target: opts.target,
        deployPercentage: opts.deployPercentage,
      },
      fetchImpl,
    );
    log(`Publish result: ${JSON.stringify(results.publish)}`);
  }

  log(
    `Reminder: Store Listing text, screenshots, and promo tiles are managed in ${CWS_DEV_CONSOLE_URL}.`,
  );
  return results;
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  publishWorkflow(process.argv.slice(2)).catch((error) => {
    console.error(`publish-cws error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
