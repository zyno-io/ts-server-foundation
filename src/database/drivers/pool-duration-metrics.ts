import type { Meter } from '@opentelemetry/api';

const advice = { explicitBucketBoundaries: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10] };

export function createPoolDurationMetrics(meter: Meter, poolName: string, system: 'mysql' | 'postgresql') {
    const attributes = { 'db.client.connection.pool.name': poolName, 'db.system.name': system };
    const waitTime = meter.createHistogram('db.client.connection.wait_time', { unit: 's', advice });
    const useTime = meter.createHistogram('db.client.connection.use_time', { unit: 's', advice });
    return {
        recordWait(started: number) {
            waitTime.record((performance.now() - started) / 1000, attributes);
        },
        recordUse(started: number) {
            useTime.record((performance.now() - started) / 1000, attributes);
        }
    };
}
