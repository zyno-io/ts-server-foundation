import type { EventEmitter } from 'node:events';

import type { BatchObservableResult } from '@opentelemetry/api';
import type { PoolConnection } from 'mysql2';
import type { Pool } from 'mysql2/promise';

import { metrics } from '@opentelemetry/api';

export class MySQLPoolMetrics {
    private readonly idle = new Set<PoolConnection>();
    private readonly used = new WeakMap<object, number>();
    private usedCount = 0;
    private pendingCount = 0;
    private readonly attributes: { 'db.client.connection.pool.name': string };
    private readonly waitTime;
    private readonly useTime;
    private readonly unregister: () => void;

    constructor(pool: Pool, name: string, limit: number) {
        this.attributes = { 'db.client.connection.pool.name': name };
        const meter = metrics.getMeter('tsf.database.mysql');
        const count = meter.createObservableUpDownCounter('db.client.connection.count', { unit: '{connection}' });
        const capacity = meter.createObservableUpDownCounter('db.client.connection.limit', { unit: '{connection}' });
        const pending = meter.createObservableUpDownCounter('db.client.connection.pending_requests', { unit: '{request}' });
        this.waitTime = meter.createHistogram('db.client.connection.wait_time', {
            unit: 's',
            advice: { explicitBucketBoundaries: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10] }
        });
        this.useTime = meter.createHistogram('db.client.connection.use_time', {
            unit: 's',
            advice: { explicitBucketBoundaries: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10] }
        });

        const removeIdle = (connection: PoolConnection) => {
            this.idle.delete(connection);
        };
        const connected = (connection: PoolConnection) => {
            const remove = () => removeIdle(connection);
            connection.once('end', remove);
            connection.once('error', remove);
        };
        const released = (connection: PoolConnection) => {
            this.idle.add(connection);
        };
        // mysql2 forwards the core pool's callback-client connections on these events.
        const events: EventEmitter = pool;
        events.on('connection', connected);
        events.on('acquire', removeIdle);
        events.on('release', released);

        const observe = (result: BatchObservableResult) => {
            result.observe(count, this.usedCount, { ...this.attributes, 'db.client.connection.state': 'used' });
            result.observe(count, this.idle.size, { ...this.attributes, 'db.client.connection.state': 'idle' });
            // mysql2 uses zero for an unlimited pool.
            if (limit > 0) result.observe(capacity, limit, this.attributes);
            result.observe(pending, this.pendingCount, this.attributes);
        };
        const observables = [count, capacity, pending];
        meter.addBatchObservableCallback(observe, observables);
        this.unregister = () => {
            meter.removeBatchObservableCallback(observe, observables);
            events.off('connection', connected);
            events.off('acquire', removeIdle);
            events.off('release', released);
            this.idle.clear();
        };
    }

    async checkout<T extends object>(acquire: () => Promise<T>): Promise<T> {
        const started = performance.now();
        this.pendingCount++;
        try {
            const connection = await acquire();
            this.used.set(connection, performance.now());
            this.usedCount++;
            return connection;
        } finally {
            this.pendingCount--;
            this.waitTime.record((performance.now() - started) / 1000, this.attributes);
        }
    }

    returned(connection: object): void {
        const started = this.used.get(connection);
        if (started === undefined) return;
        this.used.delete(connection);
        this.usedCount--;
        this.useTime.record((performance.now() - started) / 1000, this.attributes);
    }

    close(): void {
        this.unregister();
    }
}
