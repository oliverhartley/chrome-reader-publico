import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDist } from './verify-dist.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KiB`;
  return `${(kb / 1024).toFixed(2)} MiB`;
}

function main() {
  verifyDist({ allowMissingEntrypoints: false, rootDir: ROOT_DIR, throwOnError: true });

  const manifestPath = path.join(DIST_DIR, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'dist/manifest.json does not exist');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
  assert.equal(typeof manifest.version, 'string', 'manifest.version must be a string');
  assert.ok(manifest.version.length > 0, 'manifest.version must be non-empty');
  assert.equal(typeof manifest.name, 'string', 'manifest.name must be a string');
  assert.equal(typeof manifest.description, 'string', 'manifest.description must be a string');
  assert.ok(
    manifest.description.length <= 132,
    `manifest.description must be <= 132 chars (got ${manifest.description.length})`,
  );
  assert.equal('key' in manifest, false, 'dist/manifest.json must not contain "key"');
  assert.ok(
    !manifest.host_permissions || manifest.host_permissions.length === 0,
    'dist/manifest.json must not contain host_permissions',
  );
  assert.ok(
    !manifest.optional_host_permissions || manifest.optional_host_permissions.length === 0,
    'dist/manifest.json must not contain optional_host_permissions',
  );

  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  const zipName = `chrome-reader-v${manifest.version}.zip`;
  const zipPath = path.join(RELEASE_DIR, zipName);
  if (fs.existsSync(zipPath)) {
    fs.rmSync(zipPath, { force: true });
  }

  // Package the contents of dist/ so manifest.json sits cleanly at the archive root.
  execFileSync('zip', ['-rq', zipPath, '.', '-x', '*.DS_Store', 'Thumbs.db', '*.map'], {
    cwd: DIST_DIR,
    stdio: 'inherit',
  });

  // Programmatically inspect and verify ZIP archive invariants with Python zipfile.
  const verifyScript = `
import json, stat, sys, zipfile

zip_path = sys.argv[1]
with zipfile.ZipFile(zip_path, 'r') as zf:
    infos = zf.infolist()
    names = [info.filename for info in infos]
    assert 'manifest.json' in names, 'manifest.json missing at ZIP root'
    for info in infos:
        name = info.filename
        assert not name.startswith('dist/'), f'Unexpected dist/ prefix: {name}'
        assert 'node_modules/' not in name, f'Forbidden node_modules/ entry: {name}'
        assert '.git/' not in name, f'Forbidden .git/ entry: {name}'
        assert name not in ('CHROMEWEBSTORE.md', 'README.md', '.DS_Store', 'Thumbs.db'), f'Forbidden file: {name}'
        assert not name.endswith('/.DS_Store') and not name.endswith('/Thumbs.db'), f'Forbidden OS file: {name}'
        assert not name.endswith('.map'), f'Forbidden sourcemap file: {name}'
        mode = (info.external_attr >> 16) & 0o170000
        assert mode != stat.S_IFLNK, f'Symlink entry forbidden in CWS ZIP: {name}'
    root_manifest = json.loads(zf.read('manifest.json').decode('utf-8'))
    assert 'key' not in root_manifest, 'ZIP root manifest.json must not contain "key"'
    assert not root_manifest.get('host_permissions'), 'ZIP root manifest.json must not contain host_permissions'
    assert not root_manifest.get('optional_host_permissions'), 'ZIP root manifest.json must not contain optional_host_permissions'
    print(len([i for i in infos if not i.is_dir()]))
`;

  const countOut = execFileSync('python3', ['-c', verifyScript, zipPath], {
    encoding: 'utf8',
  }).trim();

  const srcIcon128 = path.join(DIST_DIR, 'icons', 'icon-128.png');
  const outIcon128 = path.join(RELEASE_DIR, 'icon-128.png');
  assert.ok(fs.existsSync(srcIcon128), 'dist/icons/icon-128.png missing');
  fs.copyFileSync(srcIcon128, outIcon128);

  const stat = fs.statSync(zipPath);
  console.log(
    `CWS package ready: ${zipPath} (${countOut} files, ${formatBytes(stat.size)})`,
  );
  console.log(`Store icon copied: ${outIcon128}`);
}

main();
