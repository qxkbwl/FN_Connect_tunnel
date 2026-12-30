#!/usr/bin/env node
// Build the fnOS app package (.fpk):
//   1. stage the Linux gateway runtime from ../linux into app/gateway/
//   2. run the official fnpack CLI to validate and pack the project
//   3. move the resulting .fpk into fnos/dist/
//
// Usage:
//   node scripts/build-fpk.mjs            # unsigned local test package (--nosign)
//   node scripts/build-fpk.mjs --sign     # signed package with imported fnpack cert
//
// fnpack is located from $FNPACK_BIN, then PATH. Download it from
// https://developer.fnnas.com/docs/cli/fnpack/
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { APP_ROOT, readManifest, syncGateway } from './sync-gateway.mjs';

const FNPACK_DOWNLOAD = 'https://developer.fnnas.com/docs/cli/fnpack/';

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function findOnPath() {
  const names = process.platform === 'win32' ? ['fnpack.exe', 'fnpack.cmd', 'fnpack'] : ['fnpack'];
  const dirs = (process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function locateFnpack() {
  if (process.env.FNPACK_BIN) {
    const explicit = resolve(process.env.FNPACK_BIN);
    if (!existsSync(explicit)) fail(`FNPACK_BIN points to a missing file: ${explicit}`);
    return explicit;
  }
  const candidates = [
    join(APP_ROOT, 'tools', process.platform === 'win32' ? 'fnpack.exe' : 'fnpack'),
    findOnPath(),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return fail(
    'fnpack was not found.\n' +
      `Download the official fnpack (1.3.4+) from ${FNPACK_DOWNLOAD}, then either add it to PATH\n` +
      'or run:  $env:FNPACK_BIN = "C:\\path\\to\\fnpack.exe"   (PowerShell)\n' +
      '         FNPACK_BIN=/path/to/fnpack node scripts/build-fpk.mjs',
  );
}

function main() {
  const args = process.argv.slice(2);
  const allowed = new Set(['--sign', '--help', '-h']);
  for (const arg of args) {
    if (!allowed.has(arg)) fail(`Unknown argument: ${arg}`);
  }
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      'Usage: node scripts/build-fpk.mjs [--sign]\n' +
        '  --sign   Build with the imported fnpack developer certificate instead of --nosign.\n' +
        '  --help   Show this help.\n',
    );
    return;
  }
  const signed = args.includes('--sign');

  const manifest = readManifest();
  for (const field of ['appname', 'version', 'display_name', 'platform']) {
    if (!manifest[field]) fail(`fnos/manifest is missing a value for "${field}".`);
  }

  const fnpack = locateFnpack();
  syncGateway();

  const fnpackArgs = ['build', ...(signed ? [] : ['--nosign'])];
  process.stdout.write(`[build-fpk] ${fnpack} ${fnpackArgs.join(' ')} (cwd: ${APP_ROOT})\n`);
  const result = spawnSync(fnpack, fnpackArgs, { cwd: APP_ROOT, stdio: 'inherit' });
  if (result.error) fail(`Failed to run fnpack: ${result.error.message}`);
  if (result.status !== 0) fail(`fnpack build failed with exit code ${result.status}.`);

  const rawOutput = join(APP_ROOT, `${manifest.appname}.fpk`);
  if (!existsSync(rawOutput)) fail(`fnpack finished but ${rawOutput} was not created.`);

  const distDir = join(APP_ROOT, 'dist');
  mkdirSync(distDir, { recursive: true });
  const artifact = join(distDir, `${manifest.appname}-${manifest.version}.fpk`);
  rmSync(artifact, { force: true });
  renameSync(rawOutput, artifact);

  process.stdout.write(
    `\n[build-fpk] ${signed ? 'signed' : 'UNSIGNED local test'} package: ${artifact}\n` +
      `[build-fpk] Install it from fnOS 应用中心 → 手动安装, or over SSH:\n` +
      `             appcenter-cli install-fpk "${manifest.appname}-${manifest.version}.fpk"\n` +
      'See docs/FNOS_APP_INSTALL.md for the full tutorial.\n',
  );
}

main();
