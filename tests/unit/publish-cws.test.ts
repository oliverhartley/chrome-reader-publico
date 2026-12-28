import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CWS_DEV_CONSOLE_URL,
  DEFAULT_EXTENSION_ID,
  EXPECTED_CWS_ASSETS,
  OAUTH_TOKEN_URL,
  loadEnvFile,
  parseArgs,
  publishWorkflow,
  resolveCwsConfig,
  validateReleaseArtifacts,
} from '../../scripts/publish-cws.mjs';

function createTempWorkspace({
  version = '1.1.1',
  withZip = true,
  withAssets = true,
  envContent,
}: {
  version?: string;
  withZip?: boolean;
  withAssets?: boolean;
  envContent?: string;
} = {}): string {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-publish-cws-'));
  fs.writeFileSync(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'chrome-reader', version }, null, 2),
  );

  if (withZip) {
    const releaseDir = path.join(rootDir, 'release');
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(releaseDir, `chrome-reader-v${version}.zip`),
      Buffer.from('PK\x03\x04mock-zip-content'),
    );
  }

  if (withAssets) {
    for (const relPath of EXPECTED_CWS_ASSETS) {
      const absPath = path.join(rootDir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    }
  }

  if (envContent !== undefined) {
    fs.writeFileSync(path.join(rootDir, '.env.cws'), envContent);
  }

  return rootDir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('publish-cws CLI parsing', () => {
  it('defaults to dry-run when no action flag is specified', () => {
    const opts = parseArgs([]);
    assert.equal(opts.dryRun, true);
    assert.equal(opts.target, 'default');
    assert.equal(opts.deployPercentage, undefined);
  });

  it('parses flags for upload, publish, target, deploy-percentage, and zip', () => {
    const opts = parseArgs([
      '--upload',
      '--publish',
      '--target=trustedTesters',
      '--deploy-percentage=25',
      '--zip=release/custom.zip',
    ]);
    assert.equal(opts.dryRun, false);
    assert.equal(opts.upload, true);
    assert.equal(opts.publish, true);
    assert.equal(opts.target, 'trustedTesters');
    assert.equal(opts.deployPercentage, 25);
    assert.equal(opts.zip, 'release/custom.zip');
  });

  it('supports space-separated flag values', () => {
    const opts = parseArgs([
      '--status',
      '--target',
      'default',
      '--deploy-percentage',
      '100',
    ]);
    assert.equal(opts.status, true);
    assert.equal(opts.target, 'default');
    assert.equal(opts.deployPercentage, 100);
  });

  it('rejects invalid target, deploy-percentage, and unknown arguments', () => {
    assert.throws(() => parseArgs(['--target=invalid']), /Invalid --target/);
    assert.throws(
      () => parseArgs(['--deploy-percentage=0']),
      /Invalid --deploy-percentage/,
    );
    assert.throws(
      () => parseArgs(['--deploy-percentage=101']),
      /Invalid --deploy-percentage/,
    );
    assert.throws(
      () => parseArgs(['--deploy-percentage=abc']),
      /Invalid --deploy-percentage/,
    );
    assert.throws(() => parseArgs(['--bogus-flag']), /Unknown argument/);
  });
});

describe('publish-cws .env.cws parsing & config resolution', () => {
  it('parses comments, quotes, export prefixes, and inline comments', () => {
    const rootDir = createTempWorkspace({
      withZip: false,
      withAssets: false,
      envContent: [
        '# Comment line',
        '',
        'CWS_EXTENSION_ID=customextid123',
        'export CWS_CLIENT_ID="client-id-quoted"',
        "CWS_CLIENT_SECRET='client-secret-single'",
        'CWS_REFRESH_TOKEN=refresh-tok # trailing comment',
      ].join('\n'),
    });

    try {
      const parsed = loadEnvFile(path.join(rootDir, '.env.cws'));
      assert.deepEqual(parsed, {
        CWS_EXTENSION_ID: 'customextid123',
        CWS_CLIENT_ID: 'client-id-quoted',
        CWS_CLIENT_SECRET: 'client-secret-single',
        CWS_REFRESH_TOKEN: 'refresh-tok',
      });

      const resolved = resolveCwsConfig({
        rootDir,
        env: { CWS_CLIENT_ID: 'override-from-process-env' },
      });
      assert.equal(resolved.extensionId, 'customextid123');
      assert.equal(resolved.clientId, 'override-from-process-env');
      assert.equal(resolved.clientSecret, 'client-secret-single');
      assert.equal(resolved.refreshToken, 'refresh-tok');
      assert.deepEqual(resolved.missingAuthVars, []);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('falls back to DEFAULT_EXTENSION_ID when .env.cws is absent', () => {
    const rootDir = createTempWorkspace({ withZip: false, withAssets: false });
    try {
      assert.deepEqual(loadEnvFile(path.join(rootDir, '.env.cws')), {});
      const resolved = resolveCwsConfig({ rootDir, env: {} });
      assert.equal(resolved.extensionId, DEFAULT_EXTENSION_ID);
      assert.equal(resolved.envFileExists, false);
      assert.deepEqual(resolved.missingAuthVars, [
        'CWS_CLIENT_ID',
        'CWS_CLIENT_SECRET',
        'CWS_REFRESH_TOKEN',
      ]);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('publish-cws dry-run & artifact validation', () => {
  it('validates ZIP and PNGs, redacts secrets, and makes no network calls', async () => {
    const secretClientId = 'super-secret-client-id-value';
    const secretClientSecret = 'super-secret-client-secret-value';
    const secretRefreshToken = 'super-secret-refresh-token-value';
    const rootDir = createTempWorkspace({
      envContent: [
        `CWS_EXTENSION_ID=${DEFAULT_EXTENSION_ID}`,
        `CWS_CLIENT_ID=${secretClientId}`,
        `CWS_CLIENT_SECRET=${secretClientSecret}`,
        `CWS_REFRESH_TOKEN=${secretRefreshToken}`,
      ].join('\n'),
    });

    const logs: string[] = [];
    let fetchCalls = 0;

    try {
      const result = await publishWorkflow(['--dry-run'], {
        rootDir,
        env: {},
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('fetch must not be called during --dry-run');
        },
        log: (line: string) => logs.push(line),
      });

      assert.equal(result.mode, 'dry-run');
      assert.equal(result.ok, true);
      assert.equal(fetchCalls, 0);

      const output = logs.join('\n');
      assert.ok(!output.includes(secretClientId), 'Must not log CWS_CLIENT_ID');
      assert.ok(!output.includes(secretClientSecret), 'Must not log CWS_CLIENT_SECRET');
      assert.ok(!output.includes(secretRefreshToken), 'Must not log CWS_REFRESH_TOKEN');
      assert.ok(output.includes('set (redacted)'));
      assert.ok(output.includes(OAUTH_TOKEN_URL));
      assert.ok(output.includes(`items/${DEFAULT_EXTENSION_ID}?projection=DRAFT`));
      assert.ok(output.includes(CWS_DEV_CONSOLE_URL));
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('fails dry-run validation when ZIP or PNG assets are missing', async () => {
    const rootDir = createTempWorkspace({ withZip: false, withAssets: false });
    try {
      const validation = validateReleaseArtifacts({ rootDir });
      assert.equal(validation.ok, false);
      assert.equal(validation.errors.length, 5);

      await assert.rejects(
        () =>
          publishWorkflow(['--dry-run'], {
            rootDir,
            env: {},
            log: () => {},
          }),
        /Dry-run validation failed/,
      );
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('publish-cws API calls & error handling', () => {
  it('executes token refresh, status, upload, and publish with mocked fetch', async () => {
    const rootDir = createTempWorkspace({
      envContent: [
        `CWS_EXTENSION_ID=${DEFAULT_EXTENSION_ID}`,
        'CWS_CLIENT_ID=test-client-id',
        'CWS_CLIENT_SECRET=test-client-secret',
        'CWS_REFRESH_TOKEN=test-refresh-token',
      ].join('\n'),
    });

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init = {}) => {
      const url = String(input);
      const method = init.method || 'GET';
      const headers = (init.headers || {}) as Record<string, string>;
      calls.push({ url, method, headers, body: init.body });

      if (url === OAUTH_TOKEN_URL) {
        return jsonResponse({ access_token: 'mock-access-token', expires_in: 3600 });
      }
      if (url.endsWith('?projection=DRAFT')) {
        return jsonResponse({
          id: DEFAULT_EXTENSION_ID,
          uploadState: 'SUCCESS',
          crxVersion: '1.1.0',
        });
      }
      if (url.includes('/upload/chromewebstore/v1.1/items/')) {
        return jsonResponse({
          kind: 'chromewebstore#item',
          id: DEFAULT_EXTENSION_ID,
          uploadState: 'SUCCESS',
        });
      }
      if (url.includes('/publish')) {
        return jsonResponse({
          kind: 'chromewebstore#item',
          item_id: DEFAULT_EXTENSION_ID,
          status: ['OK'],
        });
      }
      return jsonResponse({ error: 'unexpected url' }, 500);
    };

    try {
      const result = await publishWorkflow(
        ['--status', '--upload', '--publish', '--target=trustedTesters', '--deploy-percentage=20'],
        {
          rootDir,
          env: {},
          fetchImpl: mockFetch,
          log: () => {},
        },
      );

      assert.equal(result.mode, 'live');
      assert.equal(result.ok, true);
      assert.equal(calls.length, 4);

      assert.equal(calls[0].url, OAUTH_TOKEN_URL);
      assert.equal(calls[0].method, 'POST');
      assert.ok(String(calls[0].body).includes('grant_type=refresh_token'));

      assert.equal(
        calls[1].url,
        `https://www.googleapis.com/chromewebstore/v1.1/items/${DEFAULT_EXTENSION_ID}?projection=DRAFT`,
      );
      assert.equal(calls[1].headers.Authorization, 'Bearer mock-access-token');

      assert.equal(
        calls[2].url,
        `https://www.googleapis.com/upload/chromewebstore/v1.1/items/${DEFAULT_EXTENSION_ID}`,
      );
      assert.equal(calls[2].method, 'PUT');
      assert.ok(Buffer.isBuffer(calls[2].body));

      assert.equal(
        calls[3].url,
        `https://www.googleapis.com/chromewebstore/v1.1/items/${DEFAULT_EXTENSION_ID}/publish?publishTarget=trustedTesters&deployPercentage=20`,
      );
      assert.equal(calls[3].method, 'POST');
      assert.deepEqual(JSON.parse(String(calls[3].body)), {
        target: 'trustedTesters',
        deployPercentage: 20,
      });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rejects live calls when OAuth env vars are missing', async () => {
    const rootDir = createTempWorkspace();
    let fetchCalled = false;
    try {
      await assert.rejects(
        () =>
          publishWorkflow(['--status'], {
            rootDir,
            env: {},
            fetchImpl: async () => {
              fetchCalled = true;
              return jsonResponse({});
            },
            log: () => {},
          }),
        /Missing required OAuth credentials/,
      );
      assert.equal(fetchCalled, false);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('surfaces token refresh, upload FAILURE, and publish error statuses cleanly', async () => {
    const rootDir = createTempWorkspace({
      envContent: [
        'CWS_CLIENT_ID=id',
        'CWS_CLIENT_SECRET=very-secret-value',
        'CWS_REFRESH_TOKEN=very-secret-refresh',
      ].join('\n'),
    });

    try {
      // Token error
      await assert.rejects(
        () =>
          publishWorkflow(['--status'], {
            rootDir,
            env: {},
            fetchImpl: async () =>
              jsonResponse({ error: 'invalid_grant', error_description: 'Token revoked' }, 400),
            log: () => {},
          }),
        (err: Error) => {
          assert.match(err.message, /OAuth2 token refresh failed: Token revoked/);
          assert.ok(!err.message.includes('very-secret-value'));
          assert.ok(!err.message.includes('very-secret-refresh'));
          return true;
        },
      );

      // Upload FAILURE state
      await assert.rejects(
        () =>
          publishWorkflow(['--upload'], {
            rootDir,
            env: {},
            fetchImpl: async (input) => {
              if (String(input) === OAUTH_TOKEN_URL) {
                return jsonResponse({ access_token: 'tok' });
              }
              return jsonResponse({
                uploadState: 'FAILURE',
                itemError: [{ error_code: 'PKG_INVALID', error_detail: 'Bad manifest' }],
              });
            },
            log: () => {},
          }),
        /uploadState=FAILURE/,
      );

      // Publish error status
      await assert.rejects(
        () =>
          publishWorkflow(['--publish'], {
            rootDir,
            env: {},
            fetchImpl: async (input) => {
              if (String(input) === OAUTH_TOKEN_URL) {
                return jsonResponse({ access_token: 'tok' });
              }
              return jsonResponse({ status: ['ITEM_NOT_FOUND'] });
            },
            log: () => {},
          }),
        /ITEM_NOT_FOUND/,
      );
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
