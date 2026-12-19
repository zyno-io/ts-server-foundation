import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it, type TestContext } from 'node:test';

interface ReadyChild {
    pid: number;
    parentPid: number;
    manager?: string;
    nodeOptions: string;
    nodeArgs: string[];
    args: string[];
    version: string;
}

const nodeOptions = [process.env.NODE_OPTIONS, '--no-warnings'].filter(Boolean).join(' ');
const nodeArgs = ['--enable-source-maps'];

function launch(
    test: TestContext,
    manager: string | undefined,
    options: { early?: boolean; args?: string[]; env?: NodeJS.ProcessEnv; appCode?: string } = {}
) {
    const dir = mkdtempSync(join(tmpdir(), 'tsf-process-manager-'));
    const versionFile = join(dir, 'version.cjs');
    writeFileSync(versionFile, options.appCode ?? "module.exports = 'original';");
    const args = options.args ?? ['server:start', versionFile];
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        APP_ENV: 'production',
        NODE_ENV: 'production',
        NODE_OPTIONS: nodeOptions,
        PROCESS_MANAGER_TEST_EARLY: options.early ? '1' : '0'
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.TSF_DEV_RUNNER_PID;
    if (manager === undefined) delete env.TSF_PROCESS_MANAGER;
    else env.TSF_PROCESS_MANAGER = manager;
    Object.assign(env, options.env);

    const proc = spawn(process.execPath, [...nodeArgs, join(__dirname, 'fixtures/process-manager.js'), ...args], {
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const output: string[] = [];
    proc.stderr.setEncoding('utf8').on('data', chunk => output.push(chunk));
    const stdout = createInterface({ input: proc.stdout });
    stdout.on('line', line => output.push(line));
    const lines = stdout[Symbol.asyncIterator]();
    const closed = once(proc, 'close');

    test.after(async () => {
        if (proc.pid !== undefined) {
            try {
                process.kill(-proc.pid, 'SIGKILL');
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
        }
        await closed;
        rmSync(dir, { force: true, recursive: true });
    });

    async function waitFor(prefix: string): Promise<string> {
        while (true) {
            const line = await lines.next();
            assert.ok(!line.done, `Process closed while waiting for ${prefix}\n${output.join('\n')}`);
            if (line.value.startsWith(prefix)) return line.value.slice(prefix.length);
        }
    }

    async function ready(): Promise<ReadyChild> {
        const line = await waitFor('Ready ');
        return JSON.parse(line) as ReadyChild;
    }

    return { proc, args, versionFile, output, closed, waitFor, ready };
}

describe('process manager', { skip: process.platform === 'win32', timeout: 60_000 }, () => {
    for (const value of [undefined, '0', 'false']) {
        it(`runs the server directly with TSF_PROCESS_MANAGER=${value}`, async test => {
            const app = launch(test, value, { early: true });
            const child = await app.ready();
            assert.equal(child.pid, app.proc.pid);
            assert.equal(child.manager, value);
        });
    }

    it('runs a one-shot command directly with the manager enabled', async test => {
        const app = launch(test, 'true', { early: true, args: ['repl', '--eval', 'console.log("One-shot complete")'] });
        await app.waitFor('One-shot complete');
        const status = await app.closed;
        assert.deepEqual(status, [0, null]);
        assert.ok(app.output.every(line => !line.startsWith('[tsf-process-manager]')));
    });

    it('leaves the development runner in charge of its child', async test => {
        const app = launch(test, '1', { early: true, env: { TSF_DEV_RUNNER_PID: String(process.pid) } });
        const child = await app.ready();
        assert.equal(child.pid, app.proc.pid);
    });

    it('starts from app.run() and retries unexpected exits every time after one second', async test => {
        const app = launch(test, '1');
        let child = await app.ready();
        assert.equal(child.parentPid, app.proc.pid);
        assert.equal(child.manager, '0');
        assert.equal(child.nodeOptions, nodeOptions);
        assert.deepEqual(child.nodeArgs, nodeArgs);
        assert.deepEqual(child.args, app.args);

        for (const signal of ['SIGKILL', 'SIGUSR2', 'SIGKILL'] as const) {
            const terminatedAt = performance.now();
            process.kill(child.pid, signal);
            const exit = await app.waitFor(`[tsf-process-manager] Child (pid ${child.pid}) exited `);
            assert.equal(exit, signal === 'SIGKILL' ? '(code null, signal SIGKILL)' : '(code 0, signal null)');
            await app.waitFor('[tsf-process-manager] Unexpected child exit. Restarting in 1000ms');
            await app.waitFor('[tsf-process-manager] Restarted child ');
            assert.ok(performance.now() - terminatedAt >= 990, 'the child restarted before the one-second delay');
            const next = await app.ready();
            assert.notEqual(next.pid, child.pid);
            child = next;
        }
    });

    it('recovers from an app import failure with the early entrypoint', async test => {
        const app = launch(test, 'true', { early: true, appCode: "throw new Error('failed app import');" });
        const started = await app.waitFor('[tsf-process-manager] Started child ');
        await app.waitFor(`[tsf-process-manager] Child ${started} exited (code 1, signal null)`);
        writeFileSync(app.versionFile, "module.exports = 'fixed';");
        const child = await app.ready();
        assert.equal(child.version, 'fixed');
        assert.equal(child.parentPid, app.proc.pid);
    });

    it('loads replacement code on SIGHUP and waits for the child on SIGTERM', async test => {
        const app = launch(test, 'true', { early: true });
        await app.waitFor('[tsf-process-manager] Manager started ');
        const first = await app.ready();
        assert.equal(first.parentPid, app.proc.pid);
        assert.equal(first.version, 'original');
        assert.deepEqual(
            app.output.filter(line => line.startsWith('Loaded app ')),
            [`Loaded app ${first.pid}`]
        );

        writeFileSync(app.versionFile, "module.exports = 'replacement';");
        assert.ok(app.proc.kill('SIGHUP'));
        await app.waitFor('[tsf-process-manager] SIGHUP received.');
        await app.waitFor(`Stopped ${first.pid}`);
        const next = await app.ready();
        assert.notEqual(next.pid, first.pid);
        assert.equal(next.version, 'replacement');
        assert.ok(app.output.every(line => !line.includes('Restarting in 1000ms')));

        assert.ok(app.proc.kill('SIGTERM'));
        await app.waitFor('[tsf-process-manager] SIGTERM received.');
        await app.waitFor(`Stopped ${next.pid}`);
        const status = await app.closed;
        assert.deepEqual(status, [0, null]);
        assert.equal(app.output.filter(line => line.startsWith('Ready ')).length, 2);
    });

    it('cancels a pending crash retry on SIGINT', async test => {
        const app = launch(test, '1', { early: true });
        const child = await app.ready();
        process.kill(child.pid, 'SIGKILL');
        await app.waitFor('[tsf-process-manager] Unexpected child exit. Restarting in 1000ms');
        assert.ok(app.proc.kill('SIGINT'));
        await app.waitFor('[tsf-process-manager] SIGINT received.');
        const status = await app.closed;
        assert.deepEqual(status, [0, null]);
        assert.equal(app.output.filter(line => line.startsWith('Ready ')).length, 1);
    });
});
