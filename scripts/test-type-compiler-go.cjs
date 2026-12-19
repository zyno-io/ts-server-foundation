#!/usr/bin/env node
/* oxlint-disable typescript/no-require-imports -- the Go test runner uses the installed CommonJS ttsc helpers. */
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const root = resolve(__dirname, '..');
const pluginDir = join(root, 'packages/reflection/src/type-compiler/go');
const projectRequire = createRequire(join(root, 'package.json'));
const ttscDir = dirname(projectRequire.resolve('ttsc/package.json'));

if (!existsSync(join(ttscDir, 'go.mod'))) {
    console.error('Missing ttsc. Run yarn install before Go plugin tests.');
    process.exit(1);
}

const sourceInternals = join(ttscDir, 'lib', 'plugin', 'internal', 'source');
const { CompilerTarget } = require(join(sourceInternals, 'CompilerTarget.js'));
const { resolveGoCompiler } = require(join(sourceInternals, 'resolveGoCompiler.js'));
const { SourcePluginWorkspace } = require(join(sourceInternals, 'SourcePluginWorkspace.js'));
const line = CompilerTarget.resolve(root, process.env);
const env = CompilerTarget.buildEnv(process.env, line, root);
const { binary: go } = resolveGoCompiler(env);
const shimModules = SourcePluginWorkspace.findTtscOverlayDirs(line).filter(directory => directory !== ttscDir);

const workDir = mkdtempSync(join(tmpdir(), 'tsf-type-compiler-go-'));
const workFile = join(workDir, 'go.work');

try {
    const init = spawnSync(go, ['work', 'init', pluginDir, ...shimModules], {
        cwd: workDir,
        env,
        stdio: 'inherit'
    });
    if (init.status !== 0) process.exit(init.status ?? 1);

    writeFileSync(workFile, `\nreplace github.com/samchon/ttsc/packages/ttsc v0.0.0 => ${ttscDir}\n`, { flag: 'a' });

    const result = spawnSync(go, ['test', '.'], {
        cwd: pluginDir,
        env: { ...env, GOWORK: workFile },
        stdio: 'inherit'
    });
    process.exitCode = result.status ?? 1;
} finally {
    rmSync(workDir, { recursive: true, force: true });
}
