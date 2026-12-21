import { AutoIncrement, entity, PrimaryKey } from '../src';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { rootCertificates } from 'node:tls';

import mysql from 'mysql2/promise';
import pg from 'pg';

import {
    BaseDatabase,
    BaseEntity,
    createDatabase,
    createMySQLDatabase,
    createPostgresDatabase,
    MySQLConnectionLike,
    MySQLPoolLike,
    PgClientLike,
    PgPoolLike
} from '../src';
import { restoreProcessEnv } from './environment';

@entity.name('factory_users')
class FactoryUser extends BaseEntity {
    id!: number & PrimaryKey & AutoIncrement;
    name!: string;
}

class FakePgClient implements PgClientLike {
    async query<T = Record<string, unknown>>(): Promise<{ rows: T[]; rowCount: number | null }> {
        return { rows: [], rowCount: 0 };
    }

    release(): void {}
}

class FakePgPool implements PgPoolLike {
    async connect(): Promise<PgClientLike> {
        return new FakePgClient();
    }

    async end(): Promise<void> {}
}

class FakeMySQLConnection implements MySQLConnectionLike {
    async query<T = unknown>(): Promise<[T, unknown]> {
        return [[] as T, undefined];
    }

    async execute<T = unknown>(): Promise<[T, unknown]> {
        return [{ affectedRows: 0 } as T, undefined];
    }

    release(): void {}
}

class FakeMySQLPool implements MySQLPoolLike {
    async getConnection(): Promise<MySQLConnectionLike> {
        return new FakeMySQLConnection();
    }

    async end(): Promise<void> {}
}

const originalEnv = { ...process.env };

describe('database factories', () => {
    afterEach(() => {
        restoreProcessEnv(originalEnv);
    });

    it('creates MySQL and PostgreSQL database classes with supplied pools', () => {
        const MySQLDB = createMySQLDatabase(new FakeMySQLPool(), [FactoryUser]);
        const PostgresDB = createPostgresDatabase(new FakePgPool(), [FactoryUser]);

        const mysql = new MySQLDB();
        const postgres = new PostgresDB();

        assert.ok(mysql instanceof BaseDatabase);
        assert.equal(mysql.driver.dialect, 'mysql');
        assert.deepStrictEqual(mysql.entityRegistry, [FactoryUser]);
        assert.equal(postgres.driver.dialect, 'postgres');
        assert.deepStrictEqual(postgres.entityRegistry, [FactoryUser]);
    });

    it('selects an explicit dialect through createDatabase', () => {
        const MySQLDB = createDatabase('mysql', new FakeMySQLPool(), [FactoryUser]);
        const PostgresDB = createDatabase('postgres', new FakePgPool(), [FactoryUser]);

        assert.equal(new MySQLDB().driver.dialect, 'mysql');
        assert.equal(new PostgresDB().driver.dialect, 'postgres');
    });

    it('selects shared dialect from DB_ADAPTER and preserves database options', () => {
        process.env.APP_ENV = 'test';
        process.env.DB_ADAPTER = 'mysql';

        const DB = createDatabase({ enableLocksTable: true, lockTableName: '_custom_locks', retryDeadlocks: true }, [FactoryUser]);
        const db = new DB();

        assert.equal(db.driver.dialect, 'mysql');
        assert.equal(db.options.enableLocksTable, true);
        assert.equal(db.options.lockTableName, '_custom_locks');
        assert.equal(db.options.retryDeadlocks, true);
    });

    it('uses verified TLS with the default trust store when enabled', async t => {
        process.env.MYSQL_SSL = 'true';
        process.env.MYSQL_HOST = 'mysql.example.com';
        process.env.PG_SSL = 'true';
        const mysqlPool = t.mock.method(mysql, 'createPool');
        const pgPool = t.mock.method(pg, 'Pool');

        const MySQLDB = createMySQLDatabase();
        const PostgresDB = createPostgresDatabase();
        const mysqlDb = new MySQLDB();
        const pgDb = new PostgresDB();
        try {
            assert.deepStrictEqual(mysqlPool.mock.calls[0].arguments[0].ssl, { rejectUnauthorized: true, verifyIdentity: true });
            assert.deepStrictEqual(pgPool.mock.calls[0].arguments[0]?.ssl, { rejectUnauthorized: true });
        } finally {
            await mysqlDb.driver.close();
            await pgDb.driver.close();
        }
    });

    it('enables verified TLS with a configured CA file for both drivers', async t => {
        const directory = mkdtempSync(join(tmpdir(), 'tsf-database-tls-'));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const caFile = join(directory, 'ca.pem');
        const ca = Buffer.from(rootCertificates[0]);
        writeFileSync(caFile, ca);
        delete process.env.MYSQL_SSL;
        delete process.env.PG_SSL;
        process.env.MYSQL_HOST = 'mysql.example.com';
        process.env.MYSQL_SSL_CA_FILE = caFile;
        process.env.PG_SSL_CA_FILE = caFile;

        const mysqlPool = t.mock.method(mysql, 'createPool');
        const pgPool = t.mock.method(pg, 'Pool');
        const MySQLDB = createDatabase('mysql');
        const PostgresDB = createDatabase('postgres');
        const mysqlDb = new MySQLDB();
        const pgDb = new PostgresDB();
        try {
            assert.deepStrictEqual(mysqlPool.mock.calls[0].arguments[0].ssl, { rejectUnauthorized: true, verifyIdentity: true, ca });
            assert.deepStrictEqual(pgPool.mock.calls[0].arguments[0]?.ssl, { rejectUnauthorized: true, ca });
        } finally {
            await mysqlDb.driver.close();
            await pgDb.driver.close();
        }
    });

    it('fails when a configured CA file cannot be read and preserves explicit TLS options', async t => {
        const directory = mkdtempSync(join(tmpdir(), 'tsf-database-tls-'));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const missing = join(directory, 'missing.pem');
        process.env.MYSQL_HOST = 'mysql.example.com';
        process.env.MYSQL_SSL_CA_FILE = missing;
        process.env.PG_SSL_CA_FILE = missing;

        const MySQLDB = createMySQLDatabase();
        const PostgresDB = createPostgresDatabase();
        assert.throws(() => new MySQLDB(), { code: 'ENOENT' });
        assert.throws(() => new PostgresDB(), { code: 'ENOENT' });

        const MySQLWithOptions = createMySQLDatabase({ ssl: { rejectUnauthorized: true, verifyIdentity: true } });
        const PostgresWithOptions = createPostgresDatabase({ ssl: { rejectUnauthorized: true } });
        await new MySQLWithOptions().driver.close();
        await new PostgresWithOptions().driver.close();
    });

    it('requires a DNS hostname for environment-configured MySQL TLS', () => {
        process.env.MYSQL_SSL = 'true';
        process.env.MYSQL_HOST = '127.0.0.1';
        const DB = createMySQLDatabase();
        assert.throws(() => new DB(), /DNS hostname/);
    });

    it('reports conflicting TLS settings instead of ignoring a configured CA file', () => {
        process.env.MYSQL_SSL = 'false';
        process.env.MYSQL_HOST = 'mysql.example.com';
        process.env.MYSQL_SSL_CA_FILE = '/unused-ca.pem';
        const MySQLDB = createMySQLDatabase();
        assert.throws(() => new MySQLDB(), /MYSQL_SSL_CA_FILE requires MYSQL_SSL/);

        process.env.PG_SSL_CA_FILE = '/unused-ca.pem';
        const PostgresDB = createPostgresDatabase({ connectionString: 'postgres://postgres.example.com/db?sslmode=verify-full' });
        assert.throws(() => new PostgresDB(), /cannot be combined with SSL options/);
    });

    it('rejects shared factory calls without DB_ADAPTER', () => {
        delete process.env.DB_ADAPTER;

        assert.throws(() => createDatabase({}, [FactoryUser]), /DB_ADAPTER/);
    });
});
