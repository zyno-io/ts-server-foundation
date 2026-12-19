import { spawn, type ChildProcess } from 'node:child_process';

import { Env } from '../env';

const RESTART_DELAY_MS = 1000;
const LOG_PREFIX = '[tsf-process-manager]';
let manager: Promise<never> | undefined;

/** Call before loading the app to supervise the built-in server:start entrypoint from bootstrap. */
export function startProcessManager(): Promise<never> | undefined {
    if (process.argv[2] !== 'server:start' || Env.NODE_TEST_CONTEXT || Env.TSF_DEV_RUNNER_PID) return;
    if (Env.TSF_PROCESS_MANAGER !== '1' && Env.TSF_PROCESS_MANAGER !== 'true') return;
    return (manager ??= supervise());
}

function supervise(): Promise<never> {
    const args = [...process.execArgv, ...process.argv.slice(1)];
    const cwd = process.cwd();
    // An explicit off value takes precedence over Node's --env-file and app dotenv loading.
    const env = { ...process.env, TSF_PROCESS_MANAGER: '0' };
    let child: ChildProcess | undefined;
    let retryTimer: NodeJS.Timeout | undefined;
    let requested: 'restart' | 'shutdown' | undefined;

    function startChild(restarting: boolean): void {
        requested = undefined;
        retryTimer = undefined;
        const proc = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' });
        child = proc;
        proc.once('spawn', () => console.log(`${LOG_PREFIX} ${restarting ? 'Restarted' : 'Started'} child (pid ${proc.pid})`));
        proc.on('error', error => console.error(`${LOG_PREFIX} Child process error:`, error));
        proc.once('close', (code, signal) => {
            child = undefined;
            console.log(`${LOG_PREFIX} Child (pid ${proc.pid ?? 'unavailable'}) exited (code ${code}, signal ${signal})`);
            if (requested === 'shutdown') process.exit(code ?? 0);
            if (requested === 'restart') {
                startChild(true);
            } else {
                console.log(`${LOG_PREFIX} Unexpected child exit. Restarting in ${RESTART_DELAY_MS}ms`);
                retryTimer = setTimeout(startChild, RESTART_DELAY_MS, true);
            }
        });
    }

    function restart(): void {
        if (requested) return;
        requested = 'restart';
        console.log(`${LOG_PREFIX} SIGHUP received. Restarting child`);
        if (child) {
            child.kill('SIGTERM');
        } else {
            clearTimeout(retryTimer);
            startChild(true);
        }
    }

    function shutdown(signal: NodeJS.Signals): void {
        if (requested === 'shutdown') return;
        const alreadyStoppingChild = requested === 'restart';
        requested = 'shutdown';
        console.log(`${LOG_PREFIX} ${signal} received. Shutting down`);
        clearTimeout(retryTimer);
        if (!child) process.exit(0);
        if (!alreadyStoppingChild) child.kill(signal);
    }

    return new Promise<never>(() => {
        process.on('SIGHUP', restart);
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);
        console.log(`${LOG_PREFIX} Manager started (pid ${process.pid}). Send SIGHUP to restart the child`);
        startChild(false);
    });
}
