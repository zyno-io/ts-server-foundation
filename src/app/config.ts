import { DEFAULT_AVAILABILITY_ALERT_AFTER_MS } from '../helpers/availability';
import { isDevelopmentEnvironment, isTestEnvironment } from './const';

export class BaseAppConfig {
    APP_ENV!: string;
    DEVCONSOLE_ENABLED?: boolean;
    PORT?: number;
    DB_ADAPTER?: 'mysql' | 'postgres';

    MYSQL_HOST?: string;
    MYSQL_PORT?: number;
    MYSQL_USER?: string;
    MYSQL_PASSWORD_SECRET?: string;
    MYSQL_DATABASE?: string;
    MYSQL_SSL?: boolean;
    MYSQL_SSL_CA_FILE?: string;
    MYSQL_CONNECTION_LIMIT?: number;
    MYSQL_MIN_IDLE_CONNECTIONS?: number;
    MYSQL_IDLE_TIMEOUT_SECONDS?: number;
    MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL?: boolean;

    PG_HOST?: string;
    PG_PORT?: number;
    PG_USER?: string;
    PG_PASSWORD_SECRET?: string;
    PG_DATABASE?: string;
    PG_SCHEMA?: string;
    PG_SSL?: boolean;
    PG_SSL_CA_FILE?: string;
    PG_SSL_REJECT_UNAUTHORIZED?: boolean;
    PG_CONNECTION_LIMIT?: number;
    PG_IDLE_TIMEOUT_SECONDS?: number;

    AUTH_JWT_ISSUER?: string;
    AUTH_JWT_EXPIRATION_MINS?: number;
    AUTH_JWT_COOKIE_NAME?: string;
    AUTH_JWT_SECRET?: string;
    AUTH_JWT_SECRET_B64?: string;
    AUTH_JWT_ED_SECRET?: string;
    AUTH_JWT_ENABLE_VERIFY: boolean = true;

    AUTH_BASIC_SECRET?: string;

    CRYPTO_SECRET?: string;
    CRYPTO_IV_LENGTH: number = 12;

    USE_REAL_IP_HEADER?: boolean;
    HTTP_TLS_CERT_PATH?: string;
    HTTP_TLS_KEY_PATH?: string;

    REDIS_SENTINEL_HOST?: string;
    REDIS_SENTINEL_PORT?: number;
    REDIS_SENTINEL_NAME?: string;
    REDIS_SENTINEL_USERNAME?: string;
    REDIS_SENTINEL_PASSWORD_SECRET?: string;
    REDIS_SENTINEL_CONNECT_TIMEOUT_MS: number = 1_000;
    REDIS_SENTINEL_COMMAND_TIMEOUT_MS: number = 1_000;
    REDIS_SENTINEL_DISCOVER_PEERS: boolean = false;
    REDIS_HOST?: string;
    REDIS_PORT?: number;
    REDIS_USERNAME?: string;
    REDIS_PASSWORD_SECRET?: string;
    REDIS_PREFIX?: string;
    REDIS_UNAVAILABLE_ALERT_AFTER_MS: number = DEFAULT_AVAILABILITY_ALERT_AFTER_MS;

    CACHE_REDIS_SENTINEL_HOST?: string;
    CACHE_REDIS_SENTINEL_PORT?: number;
    CACHE_REDIS_SENTINEL_NAME?: string;
    CACHE_REDIS_SENTINEL_USERNAME?: string;
    CACHE_REDIS_SENTINEL_PASSWORD_SECRET?: string;
    CACHE_REDIS_SENTINEL_CONNECT_TIMEOUT_MS?: number;
    CACHE_REDIS_SENTINEL_COMMAND_TIMEOUT_MS?: number;
    CACHE_REDIS_SENTINEL_DISCOVER_PEERS?: boolean;
    CACHE_REDIS_HOST?: string;
    CACHE_REDIS_PORT?: number;
    CACHE_REDIS_USERNAME?: string;
    CACHE_REDIS_PASSWORD_SECRET?: string;
    CACHE_REDIS_PREFIX?: string;

    MUTEX_REDIS_SENTINEL_HOST?: string;
    MUTEX_REDIS_SENTINEL_PORT?: number;
    MUTEX_REDIS_SENTINEL_NAME?: string;
    MUTEX_REDIS_SENTINEL_USERNAME?: string;
    MUTEX_REDIS_SENTINEL_PASSWORD_SECRET?: string;
    MUTEX_REDIS_SENTINEL_CONNECT_TIMEOUT_MS?: number;
    MUTEX_REDIS_SENTINEL_COMMAND_TIMEOUT_MS?: number;
    MUTEX_REDIS_SENTINEL_DISCOVER_PEERS?: boolean;
    MUTEX_REDIS_HOST?: string;
    MUTEX_REDIS_PORT?: number;
    MUTEX_REDIS_USERNAME?: string;
    MUTEX_REDIS_PASSWORD_SECRET?: string;
    MUTEX_REDIS_PREFIX?: string;

    BROADCAST_REDIS_SENTINEL_HOST?: string;
    BROADCAST_REDIS_SENTINEL_PORT?: number;
    BROADCAST_REDIS_SENTINEL_NAME?: string;
    BROADCAST_REDIS_SENTINEL_USERNAME?: string;
    BROADCAST_REDIS_SENTINEL_PASSWORD_SECRET?: string;
    BROADCAST_REDIS_SENTINEL_CONNECT_TIMEOUT_MS?: number;
    BROADCAST_REDIS_SENTINEL_COMMAND_TIMEOUT_MS?: number;
    BROADCAST_REDIS_SENTINEL_DISCOVER_PEERS?: boolean;
    BROADCAST_REDIS_HOST?: string;
    BROADCAST_REDIS_PORT?: number;
    BROADCAST_REDIS_USERNAME?: string;
    BROADCAST_REDIS_PASSWORD_SECRET?: string;
    BROADCAST_REDIS_PREFIX?: string;

    MESH_REDIS_SENTINEL_HOST?: string;
    MESH_REDIS_SENTINEL_PORT?: number;
    MESH_REDIS_SENTINEL_NAME?: string;
    MESH_REDIS_SENTINEL_USERNAME?: string;
    MESH_REDIS_SENTINEL_PASSWORD_SECRET?: string;
    MESH_REDIS_SENTINEL_CONNECT_TIMEOUT_MS?: number;
    MESH_REDIS_SENTINEL_COMMAND_TIMEOUT_MS?: number;
    MESH_REDIS_SENTINEL_DISCOVER_PEERS?: boolean;
    MESH_REDIS_HOST?: string;
    MESH_REDIS_PORT?: number;
    MESH_REDIS_USERNAME?: string;
    MESH_REDIS_PASSWORD_SECRET?: string;
    MESH_REDIS_PREFIX?: string;
    /** Namespace shared by replicas that belong to one sRPC mesh deployment. */
    MESH_LINK_NAMESPACE?: string;
    MESH_LINK_ADVERTISE_URL?: string;
    MESH_LINK_PATH: string = '/_tsf/mesh';
    MESH_LINK_SECRET?: string;
    MESH_LINK_CONNECT_TIMEOUT_MS: number = 5_000;
    MESH_LINK_REQUEST_TIMEOUT_MS: number = 30_000;
    MESH_LINK_IDLE_TIMEOUT_MS: number = 60_000;
    MESH_LINK_MAX_FRAME_BYTES: number = 8 * 1024 * 1024;
    MESH_LINK_MAX_BUFFERED_BYTES: number = 16 * 1024 * 1024;

    BULL_REDIS_SENTINEL_HOST?: string;
    BULL_REDIS_SENTINEL_PORT?: number;
    BULL_REDIS_SENTINEL_NAME?: string;
    BULL_REDIS_SENTINEL_USERNAME?: string;
    BULL_REDIS_SENTINEL_PASSWORD_SECRET?: string;
    BULL_REDIS_SENTINEL_CONNECT_TIMEOUT_MS?: number;
    BULL_REDIS_SENTINEL_COMMAND_TIMEOUT_MS?: number;
    BULL_REDIS_SENTINEL_DISCOVER_PEERS?: boolean;
    BULL_REDIS_HOST?: string;
    BULL_REDIS_PORT?: number;
    BULL_REDIS_USERNAME?: string;
    BULL_REDIS_PASSWORD_SECRET?: string;
    BULL_REDIS_PREFIX?: string;

    BULL_QUEUE: string = 'default';
    /** Completed/failed database job history lifetime; 0 disables automatic purging. */
    WORKER_RECORD_RETENTION_MS: number = 48 * 60 * 60_000;
    WORKER_RECORD_PURGE_BATCH_SIZE: number = 1_000;
    WORKER_RECORD_PURGE_INTERVAL_MS: number = 60_000;
    /** Redis safety net for unreaped terminal BullMQ jobs (recorder still removes promptly after _jobs write). age/count 0 disables that dimension. */
    BULL_TERMINAL_KEEP_AGE_SEC: number = 24 * 60 * 60;
    BULL_TERMINAL_KEEP_COUNT: number = 10_000;
    MUTEX_MODE: 'local' | 'redis' = 'local';

    ENABLE_OPENAPI_SCHEMA?: boolean;
    ENABLE_OPENAPI_ROUTE?: boolean;
    ENABLE_JOB_RUNNER?: boolean;

    SENTRY_DSN?: string;
    OTEL_EXPORTER_OTLP_ENDPOINT?: string;
    ALERTS_SLACK_WEBHOOK_URL?: string;

    SRPC_AUTH_SECRET?: string;
    SRPC_AUTH_CLOCK_DRIFT_MS = 30_000;

    HTTP_REQUEST_LOGGING_MODE: 'none' | 'e2e' | 'finish' | 'errors' = isTestEnvironment() ? 'errors' : 'e2e';
    HEALTHZ_ENABLE_REQUEST_LOGGING: boolean = false;
    HTTP_KEEP_ALIVE_TIMEOUT_MS: number = 65_000;
    HTTP_STRICT_REQUEST_PATH: boolean = true;
    HTTP_MAX_REQUEST_BODY_BYTES: number = 100 * 1024 * 1024;
    HTTP_MAX_REQUEST_COMPRESSED_BODY_BYTES: number = 25 * 1024 * 1024;
    HTTP_MAX_FORM_FIELDS: number = 10_000;
    HTTP_MAX_FORM_FIELD_NAME_LENGTH: number = 2_048;
    HTTP_MAX_FORM_DEPTH: number = 16;
    HTTP_MAX_FORM_ARRAY_INDEX: number = 10_000;

    MAIL_FROM?: string;
    MAIL_FROM_NAME?: string;
    MAIL_PROVIDER: 'smtp' | 'postmark' = 'smtp';
    SMTP_HOST: string = '127.0.0.1';
    SMTP_PORT: number = 1025;
    SMTP_USER?: string;
    SMTP_PASSWORD_SECRET?: string;
    SMTP_TLS: boolean = false;
    POSTMARK_REQUEST_HOST?: string;
    POSTMARK_SECRET?: string;
}

export function isDevFeatureEnabled(envVar: boolean | string | undefined, defaultInDev: boolean = true): boolean {
    if (typeof envVar === 'boolean') return envVar;
    if (envVar === '0' || envVar === 'false') return false;
    if (envVar === '1' || envVar === 'true') return true;
    return isDevelopmentEnvironment() || isTestEnvironment() ? defaultInDev : false;
}
