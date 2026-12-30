import type { Pool } from 'mysql2/promise';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { metrics } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';

import { MySQLPoolMetrics } from '../src/database/drivers/mysql-pool-metrics';

test('MySQL pool metrics measure checkout, lease hold, failures and cleanup', async context => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 });
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
    const meter = provider.getMeter('tsf.database.mysql');
    const addObserver = context.mock.method(meter, 'addBatchObservableCallback');
    const removeObserver = context.mock.method(meter, 'removeBatchObservableCallback');
    const pool = new EventEmitter();
    const reporter = new MySQLPoolMetrics(pool as unknown as Pool, 'test-db', 2);
    const observed = async (name: string, state?: string) => {
        exporter.reset();
        await provider.forceFlush();
        const all = exporter.getMetrics().flatMap(point => point.scopeMetrics.flatMap(scope => scope.metrics));
        return all
            .find(metric => metric.descriptor.name === `db.client.connection.${name}`)
            ?.dataPoints.find(point => state === undefined || point.attributes['db.client.connection.state'] === state)?.value;
    };
    try {
        const physical = new EventEmitter();
        pool.emit('connection', physical);
        pool.emit('release', physical);
        assert.equal(await observed('count', 'idle'), 1);
        assert.equal(await observed('limit'), 2);
        pool.emit('acquire', physical);

        let resolveCheckout!: (connection: object) => void;
        const queued = new Promise<object>(resolve => {
            resolveCheckout = resolve;
        });
        const checkout = reporter.checkout(() => queued);
        assert.equal(await observed('pending_requests'), 1);
        resolveCheckout({});
        const lease = await checkout;
        assert.equal(await observed('pending_requests'), 0);
        assert.equal(await observed('count', 'used'), 1);
        assert.equal(await observed('count', 'idle'), 0);

        reporter.returned(lease);
        reporter.returned(lease);
        pool.emit('release', physical);
        assert.equal(await observed('count', 'used'), 0);
        physical.emit('end');
        assert.equal(await observed('count', 'idle'), 0);

        await assert.rejects(
            reporter.checkout(async () => {
                throw new Error('checkout failed');
            }),
            /checkout failed/
        );
        assert.equal(await observed('pending_requests'), 0);
        const waits = await observed('wait_time');
        const holds = await observed('use_time');
        assert.equal(typeof waits === 'object' && 'count' in waits && waits.count, 2);
        assert.equal(typeof holds === 'object' && 'count' in holds && holds.count, 1);

        reporter.close();
        assert.equal(removeObserver.mock.callCount(), 1);
        assert.equal(removeObserver.mock.calls[0].arguments[0], addObserver.mock.calls[0].arguments[0]);
        for (const event of ['connection', 'acquire', 'release']) assert.equal(pool.listenerCount(event), 0);
    } finally {
        reporter.close();
        await provider.shutdown();
        metrics.disable();
    }
});
