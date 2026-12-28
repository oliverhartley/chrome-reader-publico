import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SETTINGS,
  DEFAULT_SPEED,
  MAX_PDF_BYTES,
  MAX_SPEED,
  MIN_SPEED,
  SETTINGS_STORAGE_KEY,
  SPEED_PRESETS,
  SPEED_STEP,
  clampSpeed,
} from '../../src/shared/constants.js';
import {
  createSettingsStore,
  normalizeSettings,
  type StorageArea,
} from '../../src/shared/storage.js';
import { verifyDist } from '../../scripts/verify-dist.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function createMockStorageArea(
  initial: Record<string, unknown> = {},
): StorageArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = structuredClone(initial);
  return {
    data,
    async get(keys) {
      if (typeof keys === 'string') {
        return { [keys]: structuredClone(data[keys]) };
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          out[k] = structuredClone(data[k]);
        }
        return out;
      }
      return structuredClone(data);
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
  };
}

function createTempVerifyFixture(opts: { includeEntrypoints?: boolean } = {}): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-verify-'));
  const srcDir = path.join(tmpRoot, 'src');
  const distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(path.join(srcDir, 'icons'), { recursive: true });
  fs.mkdirSync(path.join(distDir, 'icons'), { recursive: true });

  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'src', 'manifest.json'), 'utf8'),
  );
  fs.writeFileSync(
    path.join(srcDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
  );
  fs.writeFileSync(
    path.join(distDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
  );

  for (const size of [16, 32, 48, 128]) {
    const iconBytes = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'icons', `icon-${size}.png`),
    );
    fs.writeFileSync(path.join(srcDir, 'icons', `icon-${size}.png`), iconBytes);
    fs.writeFileSync(path.join(distDir, 'icons', `icon-${size}.png`), iconBytes);
  }

  if (opts.includeEntrypoints) {
    fs.mkdirSync(path.join(distDir, 'background'), { recursive: true });
    fs.mkdirSync(path.join(distDir, 'sidepanel'), { recursive: true });
    fs.mkdirSync(path.join(distDir, 'offscreen'), { recursive: true });
    fs.writeFileSync(
      path.join(distDir, 'background', 'service-worker.js'),
      'console.log("worker");\n',
    );
    fs.writeFileSync(
      path.join(distDir, 'sidepanel', 'sidepanel.html'),
      '<!doctype html><html><body><script type="module" src="sidepanel.js"></script></body></html>\n',
    );
    fs.writeFileSync(
      path.join(distDir, 'offscreen', 'offscreen.html'),
      '<!doctype html><html><body><script type="module" src="offscreen.js"></script></body></html>\n',
    );
  }

  return tmpRoot;
}

describe('Manifest & Build Policy Compliance', () => {
  it('src/manifest.json adheres strictly to MV3 minimal-permission policies', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
    ) as { version: string };
    const manifestPath = path.join(ROOT_DIR, 'src', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.version, pkg.version);
    assert.notEqual(manifest.version, '1.1.1');
    assert.equal(Object.hasOwn(manifest, 'key'), false);
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.length <= 132);

    assert.deepEqual(manifest.permissions, [
      'activeTab',
      'scripting',
      'storage',
      'sidePanel',
      'offscreen',
      'contextMenus',
    ]);
    assert.equal(manifest.permissions.includes('tts'), false);
    assert.equal(manifest.permissions.includes('tabs'), false);

    assert.equal(manifest.host_permissions, undefined);
    assert.equal(Object.hasOwn(manifest, 'host_permissions'), false);

    const suggestedKeys = Object.values(
      manifest.commands as Record<string, { suggested_key?: unknown }>,
    ).filter((cmd) => Boolean(cmd.suggested_key));
    assert.equal(suggestedKeys.length, 4);

    assert.equal(
      manifest.content_security_policy?.extension_pages,
      "script-src 'self'; object-src 'self';",
    );
  });

  it('PNG icons exist in src/icons and dist/icons as valid non-symlink PNGs', () => {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const dir of [
      path.join(ROOT_DIR, 'src', 'icons'),
      path.join(ROOT_DIR, 'dist', 'icons'),
    ]) {
      for (const size of [16, 32, 48, 128]) {
        const iconPath = path.join(dir, `icon-${size}.png`);
        const stat = fs.lstatSync(iconPath);
        assert.equal(stat.isSymbolicLink(), false, `${iconPath} must not be a symlink`);
        assert.equal(stat.isFile(), true);
        assert.ok(stat.size > 64, `${iconPath} should be non-empty PNG`);
        const buf = fs.readFileSync(iconPath);
        assert.equal(buf.subarray(0, 8).equals(pngMagic), true);
      }
    }
  });

  it('synchronizes package.json version across src/dist manifest.json and sidepanel.html #app-version', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
    ) as { version: string };
    assert.match(pkg.version, /^\d+\.\d+\.\d+(?:\.\d+)?$/);
    assert.notEqual(pkg.version, '1.1.1');

    const distManifest = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'dist', 'manifest.json'), 'utf8'),
    ) as { version: string };
    assert.equal(distManifest.version, pkg.version);

    const escaped = pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const versionBadgeRe = new RegExp(`id=["']app-version["'][^>]*>\\s*v${escaped}\\s*<`);

    for (const relPath of [
      ['src', 'sidepanel', 'sidepanel.html'],
      ['dist', 'sidepanel', 'sidepanel.html'],
    ]) {
      const htmlPath = path.join(ROOT_DIR, ...relPath);
      const html = fs.readFileSync(htmlPath, 'utf8');
      assert.match(
        html,
        versionBadgeRe,
        `${htmlPath} must display #app-version as v${pkg.version}`,
      );
    }
  });
});

describe('Constants & Speed Clamping', () => {
  it('exposes exact contract bounds and endpoints', () => {
    assert.equal(MIN_SPEED, 0.75);
    assert.equal(MAX_SPEED, 2.5);
    assert.equal(DEFAULT_SPEED, 1.0);
    assert.equal(SPEED_STEP, 0.1);
    assert.equal(SPEED_PRESETS.includes(1.1), true);
    assert.equal(MAX_PDF_BYTES, 25 * 1024 * 1024);
    assert.equal(SETTINGS_STORAGE_KEY, 'chrome_reader_settings_v1');
  });

  it('clampSpeed bounds to [0.75, 2.5] and rounds to nearest 0.05', () => {
    assert.equal(clampSpeed(0.1), 0.75);
    assert.equal(clampSpeed(-2), 0.75);
    assert.equal(clampSpeed(0.75), 0.75);
    assert.equal(clampSpeed(2.5), 2.5);
    assert.equal(clampSpeed(4.2), 2.5);
    assert.equal(clampSpeed(1.23), 1.25);
    assert.equal(clampSpeed(1.22), 1.2);
    assert.equal(clampSpeed(1.07), 1.05);
    assert.equal(clampSpeed(1.1), 1.1);
    assert.equal(clampSpeed(1.0 + SPEED_STEP), 1.1);
    assert.equal(clampSpeed(1.15), 1.15);
    assert.equal(clampSpeed(Number.NaN), DEFAULT_SPEED);
    assert.equal(clampSpeed(Number.POSITIVE_INFINITY), DEFAULT_SPEED);
    assert.equal(clampSpeed(Number.NEGATIVE_INFINITY), DEFAULT_SPEED);
  });
});

describe('Settings Storage Wrapper (createSettingsStore)', () => {
  it('returns DEFAULT_SETTINGS when storage is empty without sharing references', async () => {
    const area = createMockStorageArea();
    const store = createSettingsStore(area);

    const first = await store.get();
    assert.deepEqual(first, DEFAULT_SETTINGS);

    first.voicePreferences['en-US'] = 'custom-voice';
    const second = await store.get();
    assert.deepEqual(second.voicePreferences, {});
    assert.deepEqual(DEFAULT_SETTINGS.voicePreferences, {});
  });

  it('persists settings, clamps speed, strips legacy API fields, and supports partial update', async () => {
    const area = createMockStorageArea();
    const store = createSettingsStore(area);

    const saved = await store.set({
      ...DEFAULT_SETTINGS,
      voicePreferences: {
        ' fr-FR ': ' fr-FR-Local-A ',
        '': 'ignored',
        'de-DE': '   ',
      },
      playbackSpeed: 3.4,
      theme: 'dark',
      autoScroll: false,
      pageHighlight: false,
      perParagraphLanguageDetection: false,
    });

    assert.deepEqual(saved.voicePreferences, { 'fr-FR': 'fr-FR-Local-A' });
    assert.equal(saved.playbackSpeed, 2.5);
    assert.equal(saved.theme, 'dark');
    assert.equal(saved.autoScroll, false);
    assert.equal(saved.pageHighlight, false);
    assert.equal(saved.perParagraphLanguageDetection, false);

    const updated = await store.update({
      playbackSpeed: 1.37,
      theme: 'light',
    });

    assert.equal(updated.playbackSpeed, 1.35);
    assert.equal(updated.theme, 'light');
    assert.deepEqual(updated.voicePreferences, { 'fr-FR': 'fr-FR-Local-A' });

    const reset = await store.reset();
    assert.deepEqual(reset, DEFAULT_SETTINGS);
  });

  it('recovers cleanly from corrupt or legacy storage payloads', async () => {
    const area = createMockStorageArea({
      [SETTINGS_STORAGE_KEY]: {
        engineMode: 'cloud-tts',
        cloudTtsApiKey: 'legacy-key',
        geminiApiKey: 'legacy-gemini-key',
        geminiModel: 'unknown-model',
        geminiVoiceName: 'Aoede',
        voicePreferences: ['not-an-object'],
        playbackSpeed: 'fast',
        theme: 'sepia',
        autoScroll: 'yes',
        pageHighlight: 'nope',
        perParagraphLanguageDetection: 0,
        lookaheadCount: 99,
      },
    });
    const store = createSettingsStore(area);
    const recovered = await store.get();

    assert.deepEqual(recovered, DEFAULT_SETTINGS);
    assert.equal('cloudTtsApiKey' in recovered, false);
    assert.equal('geminiApiKey' in recovered, false);
    assert.equal('engineMode' in recovered, false);

    // Completely non-object value in storage
    area.data[SETTINGS_STORAGE_KEY] = 'corrupt-string';
    assert.deepEqual(await store.get(), DEFAULT_SETTINGS);

    // Clamping out-of-range numeric fields in storage
    area.data[SETTINGS_STORAGE_KEY] = {
      playbackSpeed: 0.2,
    };
    const clamped = await store.get();
    assert.equal(clamped.playbackSpeed, 0.75);

    // Storage getter failure recovers to defaults
    const throwingArea: StorageArea = {
      async get() {
        throw new Error('storage read failed');
      },
      async set() {},
    };
    assert.deepEqual(await createSettingsStore(throwingArea).get(), DEFAULT_SETTINGS);

    // Direct normalizeSettings sanity check
    assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  });
});

describe('verifyDist Security & Packaging Verification', () => {
  it('passes on the real workspace dist/ with allowMissingEntrypoints=true', () => {
    const res = verifyDist({ allowMissingEntrypoints: true, rootDir: ROOT_DIR });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
  });

  it('rejects symlinks and node_modules inside dist/', () => {
    const tmpRoot = createTempVerifyFixture();
    try {
      fs.symlinkSync(
        path.join(tmpRoot, 'src', 'manifest.json'),
        path.join(tmpRoot, 'dist', 'bad-link.json'),
      );
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /Symlink forbidden/,
      );

      fs.unlinkSync(path.join(tmpRoot, 'dist', 'bad-link.json'));
      fs.mkdirSync(path.join(tmpRoot, 'dist', 'node_modules', 'pkg'), {
        recursive: true,
      });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /node_modules forbidden/,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects forbidden manifest permissions, host_permissions, key, and >4 commands', () => {
    const tmpRoot = createTempVerifyFixture();
    try {
      const baseManifest = JSON.parse(
        fs.readFileSync(path.join(tmpRoot, 'dist', 'manifest.json'), 'utf8'),
      );

      const writeBoth = (mutated: Record<string, unknown>) => {
        fs.writeFileSync(
          path.join(tmpRoot, 'dist', 'manifest.json'),
          JSON.stringify(mutated, null, 2),
        );
      };

      writeBoth({ ...baseManifest, permissions: [...baseManifest.permissions, 'tts'] });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /forbidden permission "tts"/,
      );

      writeBoth({ ...baseManifest, permissions: [...baseManifest.permissions, 'tabs'] });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /forbidden permission "tabs"/,
      );

      writeBoth({ ...baseManifest, host_permissions: ['<all_urls>'] });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /host_permissions must be empty\/omitted/,
      );

      writeBoth({ ...baseManifest, description: 'x'.repeat(133) });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /<= 132 chars/,
      );

      writeBoth({ ...baseManifest, key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A' });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /forbidden "key" property/,
      );

      writeBoth({
        ...baseManifest,
        commands: {
          ...baseManifest.commands,
          extra: { suggested_key: { default: 'Alt+Shift+E' }, description: 'Extra' },
        },
      });
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: true }),
        /max 4 suggested_key/,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects chrome.tts in code, Google API key literals, and inline HTML scripts/handlers', () => {
    const tmpRoot = createTempVerifyFixture({ includeEntrypoints: true });
    try {
      // Valid baseline passes strictly with allowMissingEntrypoints=false
      assert.equal(
        verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: false }).ok,
        true,
      );

      // Comments mentioning chrome.tts are ignored, real code triggers failure
      const srcFile = path.join(tmpRoot, 'src', 'example.ts');
      fs.writeFileSync(srcFile, '// Do not call chrome.tts here\nexport const ok = 1;\n');
      assert.equal(
        verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: false }).ok,
        true,
      );

      fs.writeFileSync(srcFile, 'chrome.tts.speak("hello");\n');
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: false }),
        /Forbidden chrome\.tts reference/,
      );
      fs.rmSync(srcFile);

      // Google API key literal check
      const docsDir = path.join(tmpRoot, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      const fakeKey = 'AIza' + 'SyDummyTestKey1234567890abcdef';
      const docPath = path.join(docsDir, 'leak.md');
      fs.writeFileSync(docPath, `Never leak ${fakeKey}\n`);
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: false }),
        /Potential Google API key literal/,
      );
      fs.rmSync(docPath);

      // Inline <script> check
      const panelHtml = path.join(tmpRoot, 'dist', 'sidepanel', 'sidepanel.html');
      fs.writeFileSync(
        panelHtml,
        '<!doctype html><html><body><script>alert(1)</script></body></html>',
      );
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: false }),
        /inline <script>/,
      );

      // Inline event handler check
      fs.writeFileSync(
        panelHtml,
        '<!doctype html><html><body><button onclick="play()">Play</button></body></html>',
      );
      assert.throws(
        () => verifyDist({ rootDir: tmpRoot, allowMissingEntrypoints: false }),
        /inline event handler "onclick="/,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
