#!/usr/bin/env node
// Stage the Linux gateway runtime into the fnOS app package without touching
// linux/: app/gateway/ is generated from ../linux and is gitignored.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(SCRIPTS_DIR, '..');
export const REPO_ROOT = resolve(APP_ROOT, '..');
export const LINUX_DIR = join(REPO_ROOT, 'linux');
export const GATEWAY_DIR = join(APP_ROOT, 'app', 'gateway');

/** Parse the simple key=value manifest used by fnpack. */
export function readManifest(path = join(APP_ROOT, 'manifest')) {
  const manifest = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
    if (match) manifest[match[1]] = match[2].trim();
  }
  return manifest;
}

function fail(message) {
  throw new Error(message);
}

/**
 * Copy the runtime gateway files from linux/ and vendor the single runtime
 * dependency (ws) into app/gateway. The gateway source itself is never edited.
 */
export function syncGateway({ quiet = false, log = console.log } = {}) {
  if (!existsSync(join(LINUX_DIR, 'src', 'server.js'))) {
    fail(`Linux gateway not found at ${LINUX_DIR}`);
  }
  if (!existsSync(join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh'))) {
    fail('Missing fnos/runtime/fnos-entrypoint.sh');
  }

  rmSync(GATEWAY_DIR, { recursive: true, force: true });
  mkdirSync(join(GATEWAY_DIR, 'defaults'), { recursive: true });

  for (const name of ['src', 'web']) {
    cpSync(join(LINUX_DIR, name), join(GATEWAY_DIR, name), { recursive: true });
  }
  for (const name of ['package.json', 'package-lock.json']) {
    cpSync(join(LINUX_DIR, name), join(GATEWAY_DIR, name));
  }
  // Only the public template is staged; linux/config/config.json (private) is
  // never copied into the app package or the image.
  cpSync(
    join(LINUX_DIR, 'config', 'config.example.json'),
    join(GATEWAY_DIR, 'defaults', 'config.example.json'),
  );
  cpSync(
    join(APP_ROOT, 'runtime', 'fnos-entrypoint.sh'),
    join(GATEWAY_DIR, 'fnos-entrypoint.sh'),
  );
  // Docker needs the /app/config mount point to already exist: /app itself is
  // a read-only bind mount and the container root filesystem is read_only, so
  // the runtime cannot create it. The directory stays empty; the real config
  // share is mounted over it at /app/config.
  mkdirSync(join(GATEWAY_DIR, 'config'), { recursive: true });

  const hasWs = () => existsSync(join(GATEWAY_DIR, 'node_modules', 'ws', 'package.json'));
  const result = runNpmCi();

  let dependencySource = 'npm ci';
  if (result.status !== 0 || !hasWs()) {
    // Offline fallback: reuse the already-installed linux/node_modules when it
    // contains the runtime dependency. This keeps local builds working without
    // registry access; ws is pure JavaScript, so copying it is portable.
    const linuxModules = join(LINUX_DIR, 'node_modules');
    if (existsSync(join(linuxModules, 'ws', 'package.json'))) {
      cpSync(linuxModules, join(GATEWAY_DIR, 'node_modules'), { recursive: true });
      dependencySource = 'linux/node_modules fallback';
    } else {
      const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-4).join('\n');
      fail(
        'Could not vendor the "ws" dependency into fnos/app/gateway.\n' +
          (detail ? `${detail}\n` : '') +
          'Ensure npm can reach the registry, or run "npm install" in linux/ once and retry.',
      );
    }
  }
  if (!hasWs()) fail('fnos/app/gateway/node_modules/ws is missing after staging.');

  if (!quiet) {
    log(`[sync-gateway] staged linux/ -> ${GATEWAY_DIR}`);
    log(`[sync-gateway] runtime dependency: ${dependencySource}`);
  }
  return { gatewayDir: GATEWAY_DIR, dependencySource };
}

/** Run `npm ci` without a shell when npm's JS entry point can be located. */
function runNpmCi() {
  const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  const nodeDir = dirname(process.execPath);
  const npmCli = [
    process.env.npm_execpath,
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((candidate) => candidate && existsSync(candidate));
  if (npmCli) {
    return spawnSync(process.execPath, [npmCli, ...args], {
      cwd: GATEWAY_DIR,
      encoding: 'utf8',
    });
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return spawnSync(npm, args, {
    cwd: GATEWAY_DIR,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    syncGateway();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
