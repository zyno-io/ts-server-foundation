import type { BatchObservableResult } from '@opentelemetry/api';
import type { Pool } from 'pg';

import { metrics } from '@opentelemetry/api';

import { createPoolDurationMetrics } from './pool-duration-metrics';

export function createPostgresPoolMetrics(pool: Pool, name: string) {
    const meter = metrics.getMeter('tsf.database.postgresql');
    const attributes = { 'db.client.connection.pool.name': name, 'db.system.name': 'postgresql' };
    const count = meter.createObservableUpDownCounter('db.client.connection.count', { unit: '{connection}' });
    const limit = meter.createObservableUpDownCounter('db.client.connection.limit', { unit: '{connection}' });
    const pending = meter.createObservableUpDownCounter('db.client.connection.pending_requests', { unit: '{request}' });
    const observe = (result: BatchObservableResult) => {
        const idle = pool.idleCount;
        result.observe(count, idle, { ...attributes, 'db.client.connection.state': 'idle' });
        result.observe(count, pool.totalCount - idle, { ...attributes, 'db.client.connection.state': 'used' });
        result.observe(limit, pool.options.max ?? 10, attributes);
        result.observe(pending, pool.waitingCount, attributes);
    };
    const observables = [count, limit, pending];
    meter.addBatchObservableCallback(observe, observables);
    return {
        ...createPoolDurationMetrics(meter, name, 'postgresql'),
        close() {
            meter.removeBatchObservableCallback(observe, observables);
        }
    };
}
