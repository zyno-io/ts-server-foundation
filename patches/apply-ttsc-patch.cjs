'use strict';
/* oxlint-disable typescript/no-require-imports -- this installer runs before the TypeScript build. */

const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

function applyTtscPatch(projectRequire) {
    let manifest;
    try {
        manifest = projectRequire.resolve('ttsc/package.json');
    } catch (error) {
        if (error.code === 'MODULE_NOT_FOUND') return;
        throw error;
    }

    const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
    const needsPnpPatch =
        version === '0.40.3' && process.platform !== 'win32' && Module.findPnpApi?.(manifest)?.findPackageLocator(manifest)?.name === 'ttsc';
    if (version !== '0.34.2' && !needsPnpPatch) return;

    const patchFile = `ttsc+${version}.patch`;
    const patchPackage = require.resolve('patch-package');
    const directory = mkdtempSync(join(tmpdir(), 'tsf-patch-package-'));
    try {
        const modules = join(directory, 'node_modules');
        const patches = join(directory, 'patches');
        mkdirSync(modules);
        mkdirSync(patches);
        writeFileSync(join(directory, 'package.json'), '{"private":true}\n');
        copyFileSync(join(__dirname, patchFile), join(patches, patchFile));
        symlinkSync(dirname(manifest), join(modules, 'ttsc'), process.platform === 'win32' ? 'junction' : 'dir');

        const result = spawnSync(process.execPath, [patchPackage, '--patch-dir', 'patches', '--error-on-fail'], { cwd: directory, stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`patch-package exited with status ${result.status ?? 'unknown'}`);
    } finally {
        rmSync(directory, { force: true, recursive: true });
    }
}

if (require.main === module && process.versions.pnp !== undefined) applyTtscPatch(require);

module.exports = { applyTtscPatch };
