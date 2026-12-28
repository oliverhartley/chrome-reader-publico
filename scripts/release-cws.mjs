import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CWS_DEV_CONSOLE_URL,
  DEFAULT_EXTENSION_ID,
  readPackageVersion,
} from './publish-cws.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function formatReleaseHelp() {
  return [
    'Chrome Web Store Release Orchestrator (scripts/release-cws.mjs)',
    '',
    'Usage:',
    '  node scripts/release-cws.mjs [options]',
    '',
    'Options:',
    '  --help, -h                  Show this help text',
    '  --skip-assets               Skip running scripts/capture-cws-assets.mjs',
    '  --dry-run                   Run publish-cws in dry-run mode (default)',
    '  --upload                    Upload packaged ZIP via publish-cws.mjs',
    '  --publish                   Publish draft via publish-cws.mjs',
    '  --status                    Fetch CWS draft status via publish-cws.mjs',
    '  --target=<mode>             Publish target: default | trustedTesters',
    '  --deploy-percentage=<1-100> Staged rollout percentage (1-100)',
    '  --zip=<path>                Custom ZIP path forwarded to publish-cws.mjs',
  ].join('\n');
}

function parseReleaseArgs(argv = []) {
  let help = false;
  let skipAssets = false;
  let hasUploadOrPublish = false;
  let hasDryRun = false;
  const publishArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--skip-assets') {
      skipAssets = true;
    } else if (arg === '--dry-run') {
      hasDryRun = true;
      publishArgs.push(arg);
    } else if (arg === '--upload' || arg === '--publish') {
      hasUploadOrPublish = true;
      publishArgs.push(arg);
    } else if (arg === '--status') {
      publishArgs.push(arg);
    } else if (
      arg.startsWith('--target=') ||
      arg.startsWith('--deploy-percentage=') ||
      arg.startsWith('--zip=')
    ) {
      publishArgs.push(arg);
    } else if (arg === '--target' || arg === '--deploy-percentage' || arg === '--zip') {
      const next = argv[++i];
      if (!next) {
        throw new Error(`Missing value for ${arg}`);
      }
      publishArgs.push(arg, next);
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }

  if (!hasUploadOrPublish && !hasDryRun) {
    publishArgs.unshift('--dry-run');
  }

  return {
    help,
    skipAssets,
    hasUploadOrPublish,
    publishArgs,
  };
}

function runStep(label, command, args) {
  console.log(`\n==> ${label}`);
  execFileSync(command, args, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
}

function main() {
  const { help, skipAssets, hasUploadOrPublish, publishArgs } = parseReleaseArgs(
    process.argv.slice(2),
  );

  if (help) {
    console.log(formatReleaseHelp());
    return;
  }

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const nodeCmd = process.execPath;

  runStep('1/6 Typecheck (npm run typecheck)', npmCmd, ['run', 'typecheck']);
  runStep('2/6 Build extension (npm run build)', npmCmd, ['run', 'build']);
  runStep('3/6 Verify dist manifest & bundles (npm run verify:dist)', npmCmd, [
    'run',
    'verify:dist',
  ]);
  runStep('4/6 Package CWS ZIP (npm run package:cws)', npmCmd, ['run', 'package:cws']);

  if (skipAssets) {
    console.log('\n==> 5/6 Capture CWS PNG assets (skipped via --skip-assets)');
  } else {
    runStep('5/6 Capture CWS PNG assets (node scripts/capture-cws-assets.mjs)', nodeCmd, [
      'scripts/capture-cws-assets.mjs',
    ]);
  }

  runStep(
    `6/6 CWS publish step (node scripts/publish-cws.mjs ${publishArgs.join(' ')})`,
    nodeCmd,
    ['scripts/publish-cws.mjs', ...publishArgs],
  );

  const version = readPackageVersion(ROOT_DIR);
  const extensionId = process.env.CWS_EXTENSION_ID || DEFAULT_EXTENSION_ID;

  console.log('\nRelease Checklist');
  console.log('-----------------');
  console.log(`[x] Typecheck, build, dist verification, and ZIP packaged: release/chrome-reader-v${version}.zip`);
  console.log(
    `[${skipAssets ? ' ' : 'x'}] Store screenshots & promo tile in release/ (1280x800 & 440x280 RGB PNG)`,
  );
  console.log(
    `[${hasUploadOrPublish ? 'x' : ' '}] CWS API ${hasUploadOrPublish ? 'upload/publish executed' : 'dry-run passed (run with --upload / --publish when ready)'}`,
  );
  console.log(
    `[ ] Review Store Listing text & screenshots in CWS Developer Console (${CWS_DEV_CONSOLE_URL}) for item ${extensionId}`,
  );
  console.log('[ ] Follow CHROMEWEBSTORE.md for final Save draft -> Submit for review steps');
}

main();
