import type { Dialect, RenderedSql } from './sql';

export interface ExecuteResult {
    affectedRows: number;
    insertId?: number | string;
    warningStatus?: number;
    rowCount?: number;
}

export interface QueryResult<T = Record<string, unknown>> {
    rows: T[];
    executeResult?: ExecuteResult;
}

export interface DatabaseExecuteOptions {
    /** Retry MySQL deadlocks and lock wait timeouts up to twice. Enable only for an idempotent autocommit statement. */
    retryLockErrors?: boolean;
}

export interface DriverConnection {
    query<T = Record<string, unknown>>(query: RenderedSql): Promise<QueryResult<T>>;
    execute(query: RenderedSql, options?: DatabaseExecuteOptions): Promise<ExecuteResult>;
    begin(): Promise<void>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
    /** Returns the driver error that aborted the current transaction due to a deadlock, if any. */
    getTransactionDeadlockError?(): unknown;
    savepoint(name: string): Promise<void>;
    rollbackToSavepoint(name: string): Promise<void>;
    release(): Promise<void>;
}

export interface DatabaseDriver {
    readonly dialect: Dialect;
    connect(): Promise<void>;
    close(): Promise<void>;
    acquire(): Promise<DriverConnection>;
}
