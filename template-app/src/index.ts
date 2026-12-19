#!/usr/bin/env node

const { startProcessManager } = require('@zyno-io/ts-server-foundation/process-manager');

if (!startProcessManager()) {
    require('@zyno-io/ts-server-foundation/otel').init();

    const { app } = require('./app');

    app.run();
}
