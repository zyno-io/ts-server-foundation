import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

// Use the same early package entrypoint as the app template.
const load = createRequire(__filename);
const { startProcessManager } = load('@zyno-io/ts-server-foundation/process-manager') as typeof import('../../src/app/process-manager');

if (process.env.PROCESS_MANAGER_TEST_EARLY !== '1' || !startProcessManager()) {
    void runApp();
}

async function runApp(): Promise<void> {
    const { createApp, onServerShutdown } = await import('../../src');
    const app = createApp({});
    app.events.listen(onServerShutdown, async () => {
        await sleep(100);
        console.log(`Stopped ${process.pid}`);
    });
    process.on('SIGUSR2', () => process.exit(0));

    const version = process.argv[2] === 'server:start' ? load(process.argv[3]) : undefined;
    console.log(`Loaded app ${process.pid}`);
    await app.run(0, '127.0.0.1');
    if (version) {
        console.log(
            `Ready ${JSON.stringify({
                pid: process.pid,
                parentPid: process.ppid,
                manager: process.env.TSF_PROCESS_MANAGER,
                nodeOptions: process.env.NODE_OPTIONS,
                nodeArgs: process.execArgv,
                args: process.argv.slice(2),
                version
            })}`
        );
    }
}
