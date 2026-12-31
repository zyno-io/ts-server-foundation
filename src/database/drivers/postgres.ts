import { Pool, PoolConfig } from 'pg';

import { createLogger } from '../../services/logger';

import type { DatabaseDriver, DriverConnection, ExecuteResult, QueryResult } from '../driver';
import type { RenderedSql } from '../sql';

import { createPostgresPoolMetrics } from './postgres-pool-metrics';

export interface PgPoolLike {
    connect(): Promise<PgClientLike>;
    end(): Promise<void>;
    on?(event: 'error', listener: (error: Error) => void): unknown;
    on?(event: 'connect', listener: (client: PgClientLike) => void): unknown;
}

export interface PgClientLike {
    query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
    release(error?: Error | boolean): void;
    on?(event: 'error', listener: (error: Error) => void): unknown;
}

export class PostgresDriver implements DatabaseDriver {
    readonly dialect = 'postgres' as const;
    private pool: PgPoolLike;
    private readonly poolMetrics?: ReturnType<typeof createPostgresPoolMetrics>;
    private logger = createLogger('PostgresDriver');
    private clientErrors = new WeakMap<PgClientLike, { error?: Error }>();

    constructor(configOrPool: PoolConfig | PgPoolLike) {
        if (isPgPoolLike(configOrPool)) {
            this.pool = configOrPool;
        } else {
            const pool = new Pool({ ...configOrPool, connectionTimeoutMillis: configOrPool.connectionTimeoutMillis ?? 5000 });
            this.pool = pool;
            // Match PgInstrumentation's pool name so its count and limit can be correlated with durations.
            const { host, port, database } = configOrPool;
            const name = `${host || 'unknown_host'}:${port || 'unknown_port'}/${database || 'unknown_database'}`;
            this.poolMetrics = createPostgresPoolMetrics(pool, name);
        }
        // pg-pool removes failed idle clients before forwarding their errors.
        this.pool.on?.('error', error => this.logConnectionError('pool', error));
        this.pool.on?.('connect', client => this.watchClient(client));
    }

    async connect(): Promise<void> {
        const connection = await this.acquire();
        await connection.release();
    }

    async close(): Promise<void> {
        try {
            await this.pool.end();
        } finally {
            this.poolMetrics?.close();
        }
    }

    async acquire(): Promise<DriverConnection> {
        const started = this.poolMetrics && performance.now();
        try {
            const client = await this.pool.connect();
            return new PostgresConnection(client, this.watchClient(client), this.poolMetrics);
        } finally {
            if (started !== undefined) this.poolMetrics?.recordWait(started);
        }
    }

    private watchClient(client: PgClientLike): { error?: Error } {
        let state = this.clientErrors.get(client);
        if (!state) {
            state = {};
            this.clientErrors.set(client, state);
            const clientState = state;
            // Keep this listener while idle and between transaction queries.
            client.on?.('error', error => {
                clientState.error = error;
                this.logConnectionError('client', error);
            });
        }
        return state;
    }

    private logConnectionError(source: 'pool' | 'client', error: Error): void {
        // Pool errors can contain a client with credentials and query bindings.
        this.logger.error('PostgreSQL connection error', { source, message: error.message });
    }
}

class PostgresConnection implements DriverConnection {
    private leaseStarted?: number;

    constructor(
        private client: PgClientLike,
        private state: { error?: Error },
        private readonly durations?: Pick<ReturnType<typeof createPostgresPoolMetrics>, 'recordUse'>
    ) {
        if (durations) this.leaseStarted = performance.now();
    }

    async query<T = Record<string, unknown>>(query: RenderedSql): Promise<QueryResult<T>> {
        const result = await this.client.query<T>(query.sql, query.bindings);
        return { rows: result.rows };
    }

    async execute(query: RenderedSql): Promise<ExecuteResult> {
        const result = await this.client.query(query.sql, query.bindings);
        return {
            affectedRows: result.rowCount ?? 0,
            rowCount: result.rowCount ?? 0
        };
    }

    async begin(): Promise<void> {
        await this.client.query('BEGIN');
    }

    async commit(): Promise<void> {
        await this.client.query('COMMIT');
    }

    async rollback(): Promise<void> {
        await this.client.query('ROLLBACK');
    }

    async savepoint(name: string): Promise<void> {
        await this.client.query(`SAVEPOINT ${quoteSavepoint(name)}`);
    }

    async rollbackToSavepoint(name: string): Promise<void> {
        await this.client.query(`ROLLBACK TO SAVEPOINT ${quoteSavepoint(name)}`);
    }

    async release(): Promise<void> {
        try {
            this.client.release(this.state.error);
        } finally {
            if (this.leaseStarted !== undefined) {
                this.durations?.recordUse(this.leaseStarted);
                this.leaseStarted = undefined;
            }
        }
    }
}

function isPgPoolLike(value: PoolConfig | PgPoolLike): value is PgPoolLike {
    return typeof (value as PgPoolLike).connect === 'function' && typeof (value as PgPoolLike).end === 'function';
}

function quoteSavepoint(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}
