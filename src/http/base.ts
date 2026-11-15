import { unwatchFile, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createSecureServer, type Server as SecureServer, type ServerOptions as SecureServerOptions } from 'node:https';
import { createSecureContext } from 'node:tls';

import type { BaseAppConfig } from '../app/config';
import { getContext, getPackageName, withContextData } from '../helpers';
import type { ScopedLogger } from '../services';
import {
    applyCorsResponseHeaders,
    handleCorsPreflight,
    prepareCorsResponseHeaders,
    resolveCorsOptions,
    type HttpCorsConfig,
    type HttpCorsOptions
} from './cors';
import { applyHttpContext } from './context';
import { HttpRequest, type HttpMethod } from './request';
import { writeToNodeResponse } from './node-response-write';
import { getHttpRequestErrorState } from './request-error-state';
import { MemoryHttpResponse, NodeHttpResponse, type HttpResponse } from './response';
import { HttpRouter } from './router';
import { HttpRequestLogger, type HttpRequestLoggingOptions } from './request-logging';
import { logDevConsoleAvailable, logServerListening, logStartupDetails } from './startup-logging';
import { resolveStaticFilesOptions, serveStaticFile, type ResolvedStaticFilesOptions, type StaticFilesOptions } from './static-files';
import { findAmbiguousRequestPath } from './request-path';
import { installUpgradeClaimHandling, type HttpUpgradeHandler } from './upgrade';

export interface HttpServerRuntimeOptions<C extends BaseAppConfig = BaseAppConfig> {
    config: C;
    router: HttpRouter;
    logger: ScopedLogger;
    frameworkConfig?: Record<string, unknown>;
    serverConfig?: Record<string, unknown>;
    cors?: HttpCorsConfig<C>;
    staticFiles?: boolean | StaticFilesOptions;
    requestLogging?: HttpRequestLoggingOptions;
    packageName?: string;
    devConsoleEnabled?: boolean;
    listenHooks?: HttpServerListenHooks | (() => HttpServerListenHooks);
}

export interface HttpServerListenHooks {
    start?: () => Promise<void>;
    afterListen?: (server: Server) => Promise<void>;
    onListenError?: (error: unknown) => Promise<void>;
}

export interface HttpRequestObservation {
    request: HttpRequest;
    response: HttpResponse;
    startedAt: number;
    durationMs: number;
    error?: unknown;
}

export type HttpRequestObserver = (entry: HttpRequestObservation) => void;

export interface HttpRequestObserverOptions {
    captureRequestBodyBytes?: number;
}

export class HttpServerRuntime<C extends BaseAppConfig = BaseAppConfig> {
    private readonly corsOptions: HttpCorsOptions[];
    private readonly staticFiles?: ResolvedStaticFilesOptions;
    private readonly appLogger: ScopedLogger;
    private readonly requestLogger: HttpRequestLogger;
    private readonly upgradeHandlers = new Set<HttpUpgradeHandler>();
    private readonly observers = new Map<HttpRequestObserver, HttpRequestObserverOptions>();
    private server?: Server;
    private tlsContextWatcher?: HttpTlsContextWatcher;

    constructor(private readonly options: HttpServerRuntimeOptions<C>) {
        this.corsOptions = resolveCorsOptions(options.config, options.cors);
        this.staticFiles = resolveStaticFilesOptions(options.staticFiles, options.router.hasFallbackController());
        this.appLogger = options.logger.scoped('app');
        this.requestLogger = new HttpRequestLogger(options.config, options.logger.scoped('http'), options.requestLogging);
    }

    async request(request: HttpRequest, response: HttpResponse = new MemoryHttpResponse()): Promise<HttpResponse> {
        request.trustProxyHeaders = this.options.config.USE_REAL_IP_HEADER === true;
        request.setBodyLimits({
            maxBodyBytes: this.options.config.HTTP_MAX_REQUEST_BODY_BYTES,
            maxCompressedBodyBytes: this.options.config.HTTP_MAX_REQUEST_COMPRESSED_BODY_BYTES,
            maxFormFields: this.options.config.HTTP_MAX_FORM_FIELDS,
            maxFormFieldNameLength: this.options.config.HTTP_MAX_FORM_FIELD_NAME_LENGTH,
            maxFormDepth: this.options.config.HTTP_MAX_FORM_DEPTH,
            maxFormArrayIndex: this.options.config.HTTP_MAX_FORM_ARRAY_INDEX
        });
        const captureRequestBodyBytes = Math.max(0, ...[...this.observers.values()].map(options => options.captureRequestBodyBytes ?? 0));
        if (captureRequestBodyBytes > 0) request.enableBodyCapture(captureRequestBodyBytes);
        const activeHttpContext = getActiveHttpContext();
        const hasActiveRequestContext = activeHttpContext === request.context;
        const context = hasActiveRequestContext ? (activeHttpContext as Record<string, string>) : applyHttpContext(request);
        const startedAt = Date.now();
        let observedResponse = response;
        let observedError: unknown;
        const runRequest = async () => {
            if (this.options.config.HTTP_STRICT_REQUEST_PATH !== false) {
                const ambiguity = findAmbiguousRequestPath(request.url, request.path);
                if (ambiguity) {
                    response.writeHead(400, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: ambiguity }));
                    return response;
                }
            }
            if (handleCorsPreflight(request, response, this.corsOptions)) return response;
            prepareCorsResponseHeaders(request, response, this.corsOptions);
            applyCorsResponseHeaders(request, response, this.corsOptions);
            if (this.staticFiles && request.method === 'GET' && !this.options.router.hasRoute(request)) {
                const staticResponse = await serveStaticFile(request, response, this.staticFiles);
                if (staticResponse) {
                    applyCorsResponseHeaders(request, staticResponse, this.corsOptions);
                    return staticResponse;
                }
            }
            const routed = await this.options.router.handle(request, response);
            applyCorsResponseHeaders(request, routed, this.corsOptions);
            return routed;
        };

        try {
            observedResponse = hasActiveRequestContext ? await runRequest() : await withContextData({ http: context }, runRequest);
            if (request.method === 'HEAD') observedResponse.discardBody();
            return observedResponse;
        } catch (error) {
            observedError = error;
            throw error;
        } finally {
            const error = observedError ?? getHttpRequestErrorState(request)?.error;
            if (error && !(observedResponse instanceof NodeHttpResponse))
                this.requestLogger.errorForRequest(request, observedResponse, startedAt, error);
            this.notifyObservers({
                request,
                response: observedResponse,
                startedAt,
                durationMs: Date.now() - startedAt,
                error
            });
        }
    }

    async listen(port?: number, host?: string, hooks: HttpServerListenHooks = {}): Promise<Server> {
        if (this.server) return this.server;

        const tlsConfig = resolveTlsConfig(this.options.config);
        const tlsOptions = tlsConfig ? await readTlsOptions(tlsConfig) : undefined;
        const listenHooks = composeListenHooks(resolveListenHooks(this.options.listenHooks), hooks);
        await listenHooks.start?.();
        if (this.server) return this.server;

        const requestListener = (request: IncomingMessage, response: ServerResponse) => {
            this.handleNodeRequest(request, response).catch(error => {
                writeUnhandledNodeError(response, error);
            });
        };
        const server = tlsOptions ? (createSecureServer(tlsOptions, requestListener) as unknown as Server) : createServer(requestListener);
        server.keepAliveTimeout = this.options.config.HTTP_KEEP_ALIVE_TIMEOUT_MS;
        this.server = server;
        installUpgradeClaimHandling(server);
        for (const handler of this.upgradeHandlers) server.prependListener('upgrade', handler);

        const shouldLogStartup = this.shouldLogStartupDetails();
        if (shouldLogStartup) {
            logStartupDetails(this.appLogger, this.options.packageName ?? getPackageName() ?? 'app', this.options.router.listRoutes());
        }

        try {
            const listenPort = this.getPort(port);
            await listenServer(server, listenPort, host);
            if (tlsConfig) this.tlsContextWatcher = new HttpTlsContextWatcher(tlsConfig, server as unknown as SecureServer, this.appLogger);
            await listenHooks.afterListen?.(server);
            if (shouldLogStartup) {
                logServerListening(this.appLogger, server, listenPort, host, !!tlsConfig);
                this.appLogger.info('Server started');
                if (this.options.devConsoleEnabled) logDevConsoleAvailable(this.appLogger, server, listenPort, !!tlsConfig);
            }
            return server;
        } catch (error) {
            const cleanupErrors: unknown[] = [];
            this.tlsContextWatcher?.close();
            this.tlsContextWatcher = undefined;
            try {
                // Keep the server reachable while app-level rollback runs so
                // app.stop() can close a socket that already bound successfully.
                await listenHooks.onListenError?.(error);
            } catch (cleanupError) {
                cleanupErrors.push(cleanupError);
            }
            if (this.server === server) this.server = undefined;
            try {
                await closeServer(server);
            } catch (cleanupError) {
                cleanupErrors.push(cleanupError);
            }
            if (cleanupErrors.length) {
                const rollbackError =
                    cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'HTTP listen rollback failed');
                if (error instanceof Error && error.cause === undefined) error.cause = rollbackError;
                else throw new AggregateError([error, rollbackError], 'HTTP listen and rollback failed');
            }
            throw error;
        }
    }

    registerUpgradeHandler(handler: HttpUpgradeHandler): () => void {
        this.upgradeHandlers.add(handler);
        if (this.server) {
            installUpgradeClaimHandling(this.server);
            this.server.prependListener('upgrade', handler);
        }
        return () => {
            this.upgradeHandlers.delete(handler);
            this.server?.off('upgrade', handler);
        };
    }

    registerObserver(observer: HttpRequestObserver, options: HttpRequestObserverOptions = {}): () => void {
        this.observers.set(observer, options);
        return () => this.observers.delete(observer);
    }

    async close(): Promise<void> {
        this.tlsContextWatcher?.close();
        this.tlsContextWatcher = undefined;
        if (!this.server) return;
        const server = this.server;
        this.server = undefined;
        await closeServer(server);
    }

    private notifyObservers(entry: HttpRequestObservation): void {
        for (const observer of this.observers.keys()) {
            try {
                observer(entry);
            } catch {
                // Observers must never affect request handling.
            }
        }
    }

    getPort(explicitPort?: number): number {
        if (explicitPort !== undefined) return explicitPort;
        if (this.options.config.APP_ENV === 'test') {
            const configured = this.options.frameworkConfig?.port ?? this.options.serverConfig?.port;
            return configured === undefined ? 3000 : typeof configured === 'number' ? configured : Number(configured);
        }
        const configured = this.options.frameworkConfig?.port ?? this.options.serverConfig?.port ?? this.options.config.PORT ?? 3000;
        return typeof configured === 'number' ? configured : Number(configured);
    }

    getAddress(): ReturnType<Server['address']> {
        return this.server?.address() ?? null;
    }

    private shouldLogStartupDetails(): boolean {
        return this.options.config.APP_ENV !== 'test';
    }

    private async handleNodeRequest(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
        const headers = normalizeIncomingHeaders(incoming.headers);
        const method = normalizeMethod(incoming.method);
        const request = new HttpRequest(method, incoming.url ?? '/', headers, undefined, incoming);
        request.remoteAddress = incoming.socket.remoteAddress ?? '127.0.0.1';
        request.socket = incoming.socket;
        request.trustProxyHeaders = this.options.config.USE_REAL_IP_HEADER === true;
        const context = applyHttpContext(request);
        const logging = this.requestLogger.createState(request, outgoing);

        await withContextData({ http: context }, async () => {
            this.requestLogger.start(logging);
            const response = new NodeHttpResponse(outgoing);
            try {
                await this.request(request, response);
                const controllerClaimedResponse = response.headersSent && !response.writableEnded && !outgoing.writableEnded;
                response.flush();
                this.requestLogger.error(logging, getHttpRequestErrorState(request)?.error, response);
                if (controllerClaimedResponse) this.requestLogger.hook(logging, response);
            } catch (error) {
                writeUnhandledNodeError(outgoing, error);
                this.requestLogger.error(logging, error, outgoing);
            }
        });
    }
}

function resolveListenHooks(hooks: HttpServerRuntimeOptions['listenHooks']): HttpServerListenHooks {
    return typeof hooks === 'function' ? hooks() : (hooks ?? {});
}

function composeListenHooks(first: HttpServerListenHooks, second: HttpServerListenHooks): HttpServerListenHooks {
    return {
        start:
            first.start || second.start
                ? async () => {
                      await first.start?.();
                      await second.start?.();
                  }
                : undefined,
        afterListen:
            first.afterListen || second.afterListen
                ? async server => {
                      await first.afterListen?.(server);
                      await second.afterListen?.(server);
                  }
                : undefined,
        onListenError:
            first.onListenError || second.onListenError
                ? async error => {
                      const failures: unknown[] = [];
                      for (const hook of [first.onListenError, second.onListenError]) {
                          try {
                              await hook?.(error);
                          } catch (hookError) {
                              failures.push(hookError);
                          }
                      }
                      if (failures.length === 1) throw failures[0];
                      if (failures.length > 1) throw new AggregateError(failures, 'HTTP listen rollback hooks failed');
                  }
                : undefined
    };
}

function getActiveHttpContext(): unknown {
    const context = getContext();
    return isRecord(context?.http) ? context.http : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object';
}

export function writeNodeResponse(outgoing: ServerResponse, response: MemoryHttpResponse): void {
    writeToNodeResponse(outgoing, () => {
        outgoing.statusCode = response.statusCode;
        for (const [name, value] of Object.entries(response.headers)) outgoing.setHeader(name, value);
        outgoing.end(response.body);
    });
}

export function writeUnhandledNodeError(outgoing: ServerResponse, error: unknown): void {
    void error;
    writeToNodeResponse(outgoing, () => {
        if (!outgoing.headersSent) {
            outgoing.writeHead(500, { 'content-type': 'application/json' });
            outgoing.end(JSON.stringify({ error: 'Internal Server Error' }));
            return;
        }
        outgoing.end();
    });
}

function normalizeMethod(method: string | undefined): HttpMethod {
    return (method ?? 'GET').toUpperCase() as HttpMethod;
}

function normalizeIncomingHeaders(headers: IncomingMessage['headers']): Record<string, string | string[]> {
    const result: Record<string, string | string[]> = Object.create(null);
    for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) Object.defineProperty(result, name, { value, writable: true, enumerable: true, configurable: true });
    }
    return result;
}

function listenServer(server: Server, port: number, host?: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const onError = (error: Error) => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.off('error', onError);
            resolve();
        };

        server.once('error', onError);
        try {
            server.listen(port, host, onListening);
        } catch (error) {
            server.off('error', onError);
            reject(error);
        }
    });
}

function closeServer(server: Server): Promise<void> {
    if (!server.listening) return Promise.resolve();
    return new Promise((resolve, reject) => {
        server.close(error => {
            if (error) reject(error);
            else resolve();
        });
    });
}

interface HttpTlsConfig {
    certPath: string;
    keyPath: string;
}

const TlsReloadDebounceMs = 100;
const TlsFileWatchIntervalMs = 1_000;

function resolveTlsConfig(config: BaseAppConfig): HttpTlsConfig | undefined {
    const certPath = config.HTTP_TLS_CERT_PATH;
    const keyPath = config.HTTP_TLS_KEY_PATH;
    if (!certPath && !keyPath) return undefined;
    if (!certPath || !keyPath) throw new Error('HTTP_TLS_CERT_PATH and HTTP_TLS_KEY_PATH must be configured together');
    return { certPath, keyPath };
}

async function readTlsOptions(config: HttpTlsConfig): Promise<Pick<SecureServerOptions, 'cert' | 'key'>> {
    const files = await Promise.all([readFile(config.certPath), readFile(config.keyPath)]);
    const [cert, key] = files;
    const options = { cert, key };
    createSecureContext(options);
    return options;
}

class HttpTlsContextWatcher {
    private closed = false;
    private reloadInProgress = false;
    private reloadRequested = false;
    private reloadTimer?: NodeJS.Timeout;
    private readonly paths: readonly string[];
    private readonly onFileChange = (
        current: { ctimeMs: number; ino: number; mtimeMs: number; size: number },
        previous: {
            ctimeMs: number;
            ino: number;
            mtimeMs: number;
            size: number;
        }
    ) => {
        if (!didTlsFileChange(current, previous)) return;
        this.scheduleReload();
    };

    constructor(
        private readonly config: HttpTlsConfig,
        private readonly server: SecureServer,
        private readonly logger: ScopedLogger
    ) {
        this.paths = [...new Set([config.certPath, config.keyPath])];
        for (const path of this.paths) {
            watchFile(path, { interval: TlsFileWatchIntervalMs, persistent: false }, this.onFileChange);
        }
    }

    close(): void {
        this.closed = true;
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        for (const path of this.paths) unwatchFile(path, this.onFileChange);
    }

    private scheduleReload(): void {
        this.reloadRequested = true;
        if (this.closed || this.reloadInProgress || this.reloadTimer) return;
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = undefined;
            void this.reload();
        }, TlsReloadDebounceMs);
        this.reloadTimer.unref();
    }

    private async reload(): Promise<void> {
        if (this.closed || !this.reloadRequested) return;
        this.reloadRequested = false;
        this.reloadInProgress = true;
        try {
            const tlsOptions = await readTlsOptions(this.config);
            if (this.closed) return;
            this.server.setSecureContext(tlsOptions);
            this.logger.info('HTTP TLS secure context reloaded', { certPath: this.config.certPath, keyPath: this.config.keyPath });
        } catch (error) {
            this.logger.error('Failed to reload HTTP TLS secure context', error, {
                certPath: this.config.certPath,
                keyPath: this.config.keyPath
            });
        } finally {
            this.reloadInProgress = false;
            if (this.reloadRequested) this.scheduleReload();
        }
    }
}

function didTlsFileChange(
    current: { ctimeMs: number; ino: number; mtimeMs: number; size: number },
    previous: { ctimeMs: number; ino: number; mtimeMs: number; size: number }
): boolean {
    return (
        current.ctimeMs !== previous.ctimeMs || current.ino !== previous.ino || current.mtimeMs !== previous.mtimeMs || current.size !== previous.size
    );
}
