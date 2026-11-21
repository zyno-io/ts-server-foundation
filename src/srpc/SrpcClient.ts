import { createHmac } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import WebSocket from 'ws';

import { getCurrentApp } from '../app';
import { assertSafeTimerMs, MAX_SAFE_TIMER_MS, uuid7 } from '../helpers';
import { withLoggerContext } from '../services';
import { getTraceContext, withRemoteSpan, withSpan } from '../telemetry';
import {
    byteStreamDestroyReason,
    ByteStreamFlowControlCapability,
    ByteStreamFlowControlConfirmation,
    decodeByteStreamCredit,
    encodeByteStreamCredit,
    IByteStream,
    SrpcByteStream,
    SrpcCapabilitiesHeader
} from './SrpcByteStream';
import { canonicalSrpcAuth, normalizeSrpcCapabilities, srpcQueryMetadata } from './handshake';
import {
    BaseMessage,
    HandlerRequestData,
    InvokePrefixes,
    IQueuedRequest,
    ISrpcLogger,
    NotificationData,
    NotificationKeys,
    NotificationPrefixes,
    RequestData,
    RequestKeys,
    ResponseData,
    SrpcDisconnectCause,
    SrpcBackpressureError,
    SrpcError,
    SrpcStreamDisconnectedError,
    deserializeSrpcError,
    SrpcIndeterminateDeliveryError,
    SrpcMessageFns,
    SrpcMeta,
    SrpcPingPongType,
    SrpcTrafficLogging,
    SrpcClientRequestAckDelayMs,
    encodeSrpcMessage,
    isSrpcNotification,
    isSrpcRequestAcknowledgment,
    supportsSrpcRequestAcknowledgments,
    isSrpcPingPongOnly,
    isValidSrpcTrace,
    serializeSrpcError,
    srpcMessageTypes
} from './types';

export class SrpcConflictError extends Error {
    constructor() {
        super('Client ID is already connected');
        this.name = 'SrpcConflictError';
    }
}

export interface SrpcClientOptions {
    /** Application ID sent as part of the handshake. */
    appId?: string;
    enableReconnect?: boolean;
    logTraffic?: SrpcTrafficLogging;
    /** Audience signed into canonical credentials. Defaults to the WebSocket path. */
    authAudience?: string;
    /** TLS server identity used for SNI and certificate verification when the URI host is only a transport address. */
    tlsServerName?: string;
    /** Authenticate with the client certificate over wss, with normal server certificate verification. */
    tls?: Required<Pick<import('node:tls').ConnectionOptions, 'ca' | 'cert' | 'key'>>;
    /** Advertise support for associating byte-stream senders with a handler request. */
    senderAnnouncements?: boolean;
    /**
     * Advertise credit-based byte-stream flow control. It is used only when the server confirms it during the
     * WebSocket upgrade; otherwise the connection keeps the legacy behavior. Defaults to true.
     */
    byteStreamFlowControl?: boolean;
    maxPendingRequests?: number;
    maxPendingRequestBytes?: number;
    maxInFlightServerRequests?: number;
    maxInFlightServerRequestBytes?: number;
    maxBufferedBytes?: number;
    maxMessageBytes?: number;
    /** Full WebSocket handshake + activation timeout. Defaults to 60 seconds. */
    connectTimeoutMs?: number;
    /** How long replies for locally abandoned requests are ignored. Defaults to 60 seconds. */
    lateReplyTombstoneTtlMs?: number;
}

export interface ISrpcClientOptions<
    TClientInput extends BaseMessage = BaseMessage,
    TServerOutput extends BaseMessage = BaseMessage
> extends SrpcClientOptions {
    logger: ISrpcLogger;
    uri: string;
    clientMessage: SrpcMessageFns<TClientInput>;
    serverMessage: SrpcMessageFns<TServerOutput>;
    /** HMAC client identity or a local label for certificate-authenticated connections. */
    clientId: string;
    clientMeta?: SrpcMeta;
    /** Defaults to the application's SRPC_AUTH_SECRET for HMAC authentication. */
    clientSecret?: string;
}

const DefaultMaxRequests = 128;
const DefaultMaxBytes = 8 * 1024 * 1024;
const DefaultMaxMessageBytes = 8 * 1024 * 1024;
const DefaultConnectTimeoutMs = 60_000;
const DefaultLateReplyTombstoneTtlMs = 60_000;
const MaxLateReplyTombstones = 256;
const MaxByteStreamId = 0x7fffffff;
const MaxBackpressuredByteStreams = 1_024;

interface HandlerPressureState {
    requests: number;
    bytes: number;
}

interface ByteStreamPressureState {
    backpressured: Set<number>;
    bufferedBytes: Map<number, number>;
}

export class SrpcClient<TClientInput extends BaseMessage = BaseMessage, TServerOutput extends BaseMessage = BaseMessage> {
    private readonly handlerRequestId = new AsyncLocalStorage<{ requestId?: string; generation: number }>();
    private ws?: WebSocket;
    private readonly streamConnectionHandlers = new Set<() => void>();
    private readonly streamDisconnectionHandlers = new Set<(cause: SrpcDisconnectCause) => void>();
    private readonly streamMessageHandlers = new Map<
        RequestKeys<TServerOutput>,
        { resultType: string; handler: (data: unknown) => Promise<unknown> | unknown }
    >();
    private readonly streamNotificationHandlers = new Map<NotificationKeys<TServerOutput>, (data: unknown) => void | Promise<void>>();
    private readonly requestQueue = new Map<string, IQueuedRequest>();
    private readonly requestBytes = new Map<string, number>();
    private readonly lateReplyTombstones = new Map<string, number>();
    private connectResolve?: () => void;
    private connectReject?: (err: Error) => void;
    private reconnectionTimeout?: ReturnType<typeof setTimeout>;
    private pingInterval?: ReturnType<typeof setInterval>;
    private lastPongMs = 0;
    private intentionalDisconnect = false;
    private supersede = false;
    private hasEstablishedGeneration = false;
    private streamId = '';
    private enableReconnect: boolean;
    private senderAnnouncements: boolean;
    private byteStreamFlowControl: boolean;
    private readonly flowControlOffered = new Set<number>();
    private generation = 0;
    private readonly handlerPressureByGeneration = new Map<number, HandlerPressureState>();
    private readonly requestAcknowledgmentsByGeneration = new Map<number, Set<ReturnType<typeof setTimeout>>>();
    private readonly byteStreamsByGeneration = new Map<number, IByteStream>();
    private readonly byteStreamPressureByGeneration = new Map<number, ByteStreamPressureState>();
    private readonly byteStreamDisconnectHandlersByGeneration = new Map<number, Set<() => void>>();
    private awaitingActivation?: { ws: WebSocket; generation: number; clearConnectTimeout: () => void; helloReceived: boolean };
    private clearConnectTimeout?: () => void;
    private readonly logger: ISrpcLogger;
    private readonly uri: string;
    private readonly clientMessage: SrpcMessageFns<TClientInput>;
    private readonly serverMessage: SrpcMessageFns<TServerOutput>;
    private readonly clientId: string;
    private readonly clientMeta?: SrpcMeta;
    private readonly clientSecret?: string;
    private readonly clientOptions?: SrpcClientOptions;

    isConnected = false;

    constructor(options: ISrpcClientOptions<TClientInput, TServerOutput>);
    /** @deprecated Pass a single options object instead. */
    constructor(
        logger: ISrpcLogger,
        uri: string,
        clientMessage: SrpcMessageFns<TClientInput>,
        serverMessage: SrpcMessageFns<TServerOutput>,
        clientId: string,
        clientMeta?: SrpcMeta,
        clientSecret?: string,
        clientOptions?: SrpcClientOptions
    );
    constructor(
        optionsOrLogger: ISrpcClientOptions<TClientInput, TServerOutput> | ISrpcLogger,
        uri?: string,
        clientMessage?: SrpcMessageFns<TClientInput>,
        serverMessage?: SrpcMessageFns<TServerOutput>,
        clientId?: string,
        clientMeta?: SrpcMeta,
        clientSecret?: string,
        legacyOptions?: SrpcClientOptions
    ) {
        if (uri === undefined) {
            const options = optionsOrLogger as ISrpcClientOptions<TClientInput, TServerOutput>;
            this.clientOptions = options;
            ({
                logger: this.logger,
                uri: this.uri,
                clientMessage: this.clientMessage,
                serverMessage: this.serverMessage,
                clientId: this.clientId,
                clientMeta: this.clientMeta,
                clientSecret: this.clientSecret
            } = options);
        } else {
            this.logger = optionsOrLogger as ISrpcLogger;
            this.uri = uri;
            this.clientMessage = clientMessage!;
            this.serverMessage = serverMessage!;
            this.clientId = clientId!;
            this.clientMeta = clientMeta;
            this.clientSecret = clientSecret;
            this.clientOptions = legacyOptions;
        }
        const { clientOptions } = this;
        validateClientResourceOptions(clientOptions);
        if (!supportsSrpcRequestAcknowledgments(this.clientMessage) || !supportsSrpcRequestAcknowledgments(this.serverMessage)) {
            throw new Error('SrpcClient requires v5 request acknowledgment codecs');
        }
        this.enableReconnect = clientOptions?.enableReconnect !== false;
        this.senderAnnouncements = clientOptions?.senderAnnouncements !== false;
        this.byteStreamFlowControl = clientOptions?.byteStreamFlowControl !== false;
    }

    connect(options?: { supersede?: boolean }): Promise<void> {
        if (this.reconnectionTimeout) {
            clearTimeout(this.reconnectionTimeout);
            this.reconnectionTimeout = undefined;
        }

        const wasConnected = this.isConnected;
        this.clearConnectTimeout?.();
        this.connectReject?.(new Error('Connection superseded by new connect() call'));
        this.rejectAllRequests(new SrpcStreamDisconnectedError(this.clientId, 'supersede', new Error('Connection superseded by new connect() call')));
        this.connectResolve = undefined;
        this.connectReject = undefined;
        this.isConnected = false;
        this.awaitingActivation = undefined;
        if (this.pingInterval) clearInterval(this.pingInterval);
        this.pingInterval = undefined;
        if (wasConnected) {
            for (const handler of this.streamDisconnectionHandlers) {
                try {
                    handler('supersede');
                } catch (error) {
                    this.logger.error('SRPC disconnect handler failed', error, { srpc: { ...this.logData(), cause: 'supersede' } });
                }
            }
        }

        const previousGeneration = this.generation;
        const generation = ++this.generation;
        this.handlerPressureByGeneration.delete(previousGeneration);
        this.revokeByteStreamGeneration(previousGeneration);
        if (this.ws) {
            this.intentionalDisconnect = true;
            this.ws.close(closeCodeForCause('supersede'), 'Connection superseded by new connect() call');
            this.ws = undefined;
        }

        this.intentionalDisconnect = false;
        this.supersede = options?.supersede ?? false;
        this.streamId = uuid7();
        this.currentByteStream = this.createByteStream(generation);
        this.byteStreamsByGeneration.set(generation, this.currentByteStream);
        this.currentByteStream.parentStreamId = this.streamId;
        SrpcByteStream.init({ byteStream: this.currentByteStream }, { startId: 1, step: 2 });

        this.logger.info('Connecting SRPC client', { srpc: { ...this.logData(), supersede: this.supersede } });
        const ws = new WebSocket(this.generateWsUrl(), this.webSocketOptions);
        ws.binaryType = 'nodebuffer';
        this.ws = ws;

        let connectTimeout: ReturnType<typeof setTimeout>;
        const clearConnectTimeout = () => {
            clearTimeout(connectTimeout);
            if (this.clearConnectTimeout === clearConnectTimeout) this.clearConnectTimeout = undefined;
        };
        this.clearConnectTimeout = clearConnectTimeout;
        connectTimeout = setTimeout(() => {
            if (!this.isCurrent(ws, generation)) return;
            this.logger.warn('SRPC client connection timed out', { srpc: this.logData() });
            this.revokeGeneration(ws, generation, 'timeout', false, new Error('Connection failed: timeout'));
            ws.close();
        }, this.connectTimeoutMs);

        ws.once('upgrade', response => {
            if (!this.byteStreamFlowControl || !this.isCurrent(ws, generation)) return;
            const confirmed = String(response.headers[SrpcCapabilitiesHeader] ?? '')
                .split(',')
                .map(capability => capability.trim());
            const transport = this.byteStreamsByGeneration.get(generation);
            if (transport && confirmed.includes(ByteStreamFlowControlCapability)) this.flowControlOffered.add(generation);
        });
        ws.once('open', () => this.logger.debug('SRPC WebSocket connection opened; waiting for handshake', { srpc: this.logData() }));
        ws.once('message', data => this.handleInitialHandshake(ws, generation, data, clearConnectTimeout));
        ws.on('close', (code, reason) => this.handleClose(ws, generation, code, reason, clearConnectTimeout));
        ws.on('error', error => this.handleError(ws, generation, error, clearConnectTimeout));

        const promise = new Promise<void>((resolve, reject) => {
            this.connectResolve = resolve;
            this.connectReject = reject;
        });
        promise.catch(() => {});
        return promise;
    }

    disconnect(): void {
        const ws = this.ws;
        const generation = this.generation;
        this.enableReconnect = false;
        this.intentionalDisconnect = true;
        this.clearConnectTimeout?.();
        if (this.reconnectionTimeout) clearTimeout(this.reconnectionTimeout);
        this.reconnectionTimeout = undefined;
        if (this.pingInterval) clearInterval(this.pingInterval);
        this.pingInterval = undefined;
        if (ws && this.isCurrent(ws, generation)) {
            this.logger.debug('Disconnecting SRPC client', { srpc: this.logData() });
            this.revokeGeneration(ws, generation, 'disconnect', true, new Error('Connection closed by client'));
        }
        ws?.close(1000, 'Client disconnect');
    }

    triggerConnectionCheck(): void {
        if (!this.isConnected) return;
        this.logger.debug('Triggering SRPC connection health check', { srpc: this.logData() });
        this.lastPongMs = Date.now() - 20_000;
        this.writeMessage({ pingPong: { type: SrpcPingPongType.PING } } as TClientInput);
    }

    private handleInitialHandshake(ws: WebSocket, generation: number, data: WebSocket.RawData, clearConnectTimeout: () => void): void {
        if (!this.isCurrent(ws, generation)) return;
        const message = this.decodeMessage(data);
        if (!message?.pingPong) {
            this.logger.warn('SRPC client received an invalid initial handshake frame', { srpc: this.logData() });
            this.closeGenerationWithError(ws, generation, 'badArg', 'Expected handshake ping');
            return;
        }

        this.lastPongMs = Date.now();
        this.logger.debug('SRPC client received initial handshake ping', { srpc: this.logData() });
        const type = message.pingPong.type ?? SrpcPingPongType.UNSPECIFIED;
        const helloReceived = type === SrpcPingPongType.HELLO || type === SrpcPingPongType.UNSPECIFIED;
        if (helloReceived) {
            const pingPong = type === SrpcPingPongType.HELLO ? { type: SrpcPingPongType.HELLO_ACK } : {};
            if (!this.writeMessage({ pingPong } as TClientInput, generation) || !this.isCurrent(ws, generation)) return;
        }
        this.awaitingActivation = { ws, generation, clearConnectTimeout, helloReceived };
        ws.on('message', msgData => {
            void this.handleMessage(ws, generation, msgData).catch(error => {
                this.logger.warn('Failed to dispatch SRPC message', error, { srpc: this.logData() });
                this.closeGenerationWithError(ws, generation, 'badArg', 'Invalid message format');
            });
        });
        // An explicit activation ack is sufficient even if HELLO was omitted.
        if (type === SrpcPingPongType.ACTIVATED) this.completeConnection(ws, generation);
    }

    private completeConnection(ws: WebSocket, generation: number): void {
        if (!this.isCurrent(ws, generation) || this.isConnected) return;
        this.awaitingActivation?.clearConnectTimeout();
        this.awaitingActivation = undefined;
        this.isConnected = true;
        this.hasEstablishedGeneration = true;
        this.pingInterval = setInterval(() => this.doPingPong(), 55_000);
        this.pingInterval.unref?.();
        this.connectResolve?.();
        this.connectResolve = undefined;
        this.connectReject = undefined;
        this.logger.info('SRPC client stream established', { srpc: this.logData() });
        for (const handler of this.streamConnectionHandlers) {
            try {
                handler();
            } catch (error) {
                this.logger.error('SRPC connection handler failed', error, { srpc: this.logData() });
            }
        }
    }

    private handleClose(ws: WebSocket, generation: number, code: number, reason: Buffer, clearConnectTimeout: () => void): void {
        if (!this.isCurrent(ws, generation)) return;
        clearConnectTimeout();
        const cause = parseDisconnectCause(code);
        if (cause === 'conflict') {
            this.logger.warn('SRPC client connection rejected because its client ID is already active', {
                srpc: { ...this.logData(), code, reason: logSafeText(reason.toString('utf8'), 123) }
            });
            this.revokeGeneration(ws, generation, cause, true, new SrpcConflictError());
            return;
        }
        if (!this.intentionalDisconnect) {
            this.logger.info('SRPC client stream ended', {
                srpc: { ...this.logData(), cause, code, reason: logSafeText(reason.toString('utf8'), 123) }
            });
        }
        this.revokeGeneration(ws, generation, cause);
    }

    private handleError(ws: WebSocket, generation: number, error: Error, clearConnectTimeout: () => void): void {
        if (!this.isCurrent(ws, generation)) return;
        clearConnectTimeout();
        if (!this.intentionalDisconnect) this.logger.warn('SRPC WebSocket error', error, { srpc: this.logData() });
        this.revokeGeneration(ws, generation, 'disconnect');
        ws.terminate();
    }

    private revokeGeneration(
        ws: WebSocket,
        generation: number,
        cause: SrpcDisconnectCause,
        suppressReconnect = false,
        connectError: Error = new Error(`Connection failed: ${cause}`)
    ): boolean {
        if (!this.isCurrent(ws, generation)) return false;
        this.clearConnectTimeout?.();
        if (this.pingInterval) clearInterval(this.pingInterval);
        this.pingInterval = undefined;

        this.connectReject?.(connectError);
        this.connectResolve = undefined;
        this.connectReject = undefined;

        const wasConnected = this.isConnected;
        this.isConnected = false;
        this.awaitingActivation = undefined;
        this.ws = undefined;
        this.handlerPressureByGeneration?.delete(generation);
        for (const timer of this.requestAcknowledgmentsByGeneration?.get(generation) ?? []) clearTimeout(timer);
        this.requestAcknowledgmentsByGeneration?.delete(generation);
        this.revokeByteStreamGeneration(generation);
        this.rejectAllRequests(new SrpcStreamDisconnectedError(this.clientId ?? '', cause, new Error('Disconnected')));
        if (wasConnected) {
            for (const handler of this.streamDisconnectionHandlers ?? []) {
                try {
                    handler(cause);
                } catch (error) {
                    this.logger.error('SRPC disconnect handler failed', error, { srpc: { ...this.logData(), cause } });
                }
            }
        }

        if (this.enableReconnect && !suppressReconnect && !this.intentionalDisconnect && !this.reconnectionTimeout) this.queueReconnect();
        return true;
    }

    private closeGenerationWithError(ws: WebSocket, generation: number, cause: SrpcDisconnectCause, message: string): void {
        if (!this.revokeGeneration(ws, generation, cause)) return;
        ws.close(closeCodeForCause(cause), message.slice(0, 123));
    }

    private queueReconnect(): void {
        if (!this.enableReconnect) return;
        this.logger.debug('Scheduling SRPC client reconnect', { srpc: this.logData() });
        this.reconnectionTimeout = setTimeout(() => {
            this.reconnectionTimeout = undefined;
            this.connect({ supersede: this.hasEstablishedGeneration }).catch(() => {});
        }, 1000);
        this.reconnectionTimeout.unref?.();
    }

    private doPingPong(): void {
        if (this.lastPongMs < Date.now() - 75_000) {
            const ws = this.ws;
            if (ws) {
                this.logger.warn('SRPC client pong timed out', { srpc: this.logData() });
                this.closeGenerationWithError(ws, this.generation, 'timeout', 'Pong timeout');
            }
            return;
        }
        this.writeMessage({ pingPong: { type: SrpcPingPongType.PING } } as TClientInput);
    }

    private async handleMessage(ws: WebSocket, generation: number, data: WebSocket.RawData): Promise<void> {
        if (!this.isCurrent(ws, generation)) return;
        const frameBytes = toBuffer(data).byteLength;
        if (frameBytes > this.maxMessageBytes) {
            this.logger.warn('SRPC client received a message exceeding its configured limit', { srpc: { ...this.logData(), frameBytes } });
            this.closeGenerationWithError(ws, generation, 'badArg', 'SRPC message too large');
            return;
        }
        const message = this.decodeMessage(data);
        if (!message) {
            this.logger.warn('SRPC client failed to decode a message', { srpc: this.logData() });
            this.closeGenerationWithError(ws, generation, 'badArg', 'Invalid message format');
            return;
        }
        this.logTraffic('inbound', message);
        if (message.requestAck) {
            if (!isSrpcRequestAcknowledgment(message)) {
                this.closeGenerationWithError(ws, generation, 'badArg', 'Invalid request acknowledgment');
                return;
            }
            if (!this.requestQueue.has(message.requestId!) && !this.isLateReply(message.requestId!)) {
                this.closeGenerationWithError(ws, generation, 'badArg', 'Unknown request ID');
            }
            return;
        }

        if (message.pingPong) {
            this.lastPongMs = Date.now();
            const type = message.pingPong.type ?? SrpcPingPongType.UNSPECIFIED;
            const activation = this.awaitingActivation;
            const isActivating = activation?.ws === ws && activation.generation === generation;
            if (type === SrpcPingPongType.HELLO || (type === SrpcPingPongType.UNSPECIFIED && isActivating && !activation.helloReceived)) {
                // Duplicate HELLOs are answered without completing activation.
                const pingPong = type === SrpcPingPongType.HELLO ? { type: SrpcPingPongType.HELLO_ACK } : {};
                if (this.writeMessage({ pingPong } as TClientInput, generation) && this.isCurrent(ws, generation) && isActivating) {
                    activation.helloReceived = true;
                }
            } else if (type === SrpcPingPongType.ACTIVATED || (type === SrpcPingPongType.UNSPECIFIED && isActivating)) {
                this.completeConnection(ws, generation);
            }
            // PING, PONG, and unknown future types only refresh liveness.
            return;
        }

        const activation = this.awaitingActivation;
        const isActivating = activation?.ws === ws && activation.generation === generation;
        if (!this.isConnected && !isActivating) return;

        if (message.byteStreamOperation) {
            if (this.byteStreamsByGeneration?.get(generation)?.flowControl && this.applyByteStreamCredit(generation, message.byteStreamOperation))
                return;
            if (!this.validRemoteByteStreamOperation(message.byteStreamOperation)) {
                this.logger.warn('SRPC client received an invalid byte-stream operation', { srpc: this.logData() });
                this.closeGenerationWithError(ws, generation, 'badArg', 'Invalid byte stream ID');
                return;
            }
            this.handleByteStreamOperation(generation, message.byteStreamOperation);
            return;
        }

        const notification = isSrpcNotification(message);
        if (!message.requestId && !notification) {
            this.logger.warn('SRPC client received a message without a request ID', { srpc: this.logData() });
            this.closeGenerationWithError(ws, generation, 'badArg', 'Invalid request ID');
            return;
        }

        if (message.reply && message.requestId) {
            this.handleReply(ws, generation, message.requestId, message);
            return;
        }

        const bytes = frameBytes;
        const pressure = this.handlerPressureByGeneration.get(generation) ?? { requests: 0, bytes: 0 };
        if (pressure.requests >= this.maxInFlightServerRequests || pressure.bytes + bytes > this.maxInFlightServerRequestBytes) {
            this.logger.warn('SRPC client exceeded its in-flight server request limit', {
                srpc: {
                    ...this.logData(),
                    requestId: logSafeText(message.requestId),
                    inFlightRequests: pressure.requests,
                    inFlightBytes: pressure.bytes
                }
            });
            this.closeGenerationWithError(ws, generation, 'badArg', 'Too many in-flight server requests');
            return;
        }
        const cancelAcknowledgment = notification ? undefined : this.scheduleRequestAcknowledgment(generation, message.requestId!);
        pressure.requests++;
        pressure.bytes += bytes;
        this.handlerPressureByGeneration.set(generation, pressure);
        try {
            if (notification) await this.handleServerNotification(generation, message);
            else await this.handleServerRequest(generation, message.requestId!, message);
        } finally {
            cancelAcknowledgment?.();
            if (this.handlerPressureByGeneration.get(generation) === pressure) {
                pressure.requests = Math.max(0, pressure.requests - 1);
                pressure.bytes = Math.max(0, pressure.bytes - bytes);
                if (!pressure.requests) this.handlerPressureByGeneration.delete(generation);
            }
        }
    }

    /** Applies a flow-control credit: a 4-byte write to a stream ID owned by this client's senders (odd IDs). */
    private applyByteStreamCredit(generation: number, op: NonNullable<TServerOutput['byteStreamOperation']>): boolean {
        if (op.write == null || !isPlainObject(op.write) || !(op.write.chunk instanceof Uint8Array)) return false;
        if (typeof op.streamId !== 'number' || !Number.isSafeInteger(op.streamId) || op.streamId <= 0 || op.streamId > MaxByteStreamId) return false;
        if (op.streamId % 2 === 0) return false;
        const credit = decodeByteStreamCredit(op.write.chunk);
        if (credit === undefined) return false;
        const transport = this.byteStreamsByGeneration.get(generation);
        if (transport) SrpcByteStream.grantSender({ byteStream: transport }, op.streamId, credit);
        return true;
    }

    private handleByteStreamOperation(generation: number, op: NonNullable<TServerOutput['byteStreamOperation']>): void {
        if (op.destroy != null && SrpcByteStream.consumeTerminalSender(this, op.streamId)) return;
        if (op.write != null && this.byteStreamsByGeneration?.get(generation)?.flowControl) {
            SrpcByteStream.writeReceiver(this, op.streamId, op.write.chunk);
            this.updateByteStreamBufferedBytes(generation, op.streamId, SrpcByteStream.getReceiverBufferedBytes(this, op.streamId));
            const state = this.getByteStreamPressureState(generation);
            // Well-behaved streams hold at most one window (or a requested large read) each, so the configured cap
            // only limits what exceeds that: a slow reader never costs other streams or a large concurrent set.
            const buffered = this.totalByteStreamBufferedBytes(state);
            if (buffered > this.maxBufferedBytes && buffered > SrpcByteStream.getReceiveAllowanceBytes(this)) {
                this.logger?.warn('SRPC client byte-stream buffer limit exceeded', {
                    srpc: { ...this.logData(), byteStreamId: op.streamId, bufferedBytes: buffered }
                });
                SrpcByteStream.abortReceiver(this, op.streamId, new Error('Too many buffered SRPC byte stream bytes'));
                this.clearByteStreamPressure(generation, op.streamId);
            }
            return;
        }
        if (op.write != null) {
            const state = this.getByteStreamPressureState(generation);
            const wasBackpressured = state.backpressured.has(op.streamId);
            const hasReceiver = SrpcByteStream.hasReceiver(this, op.streamId);
            const accepted = SrpcByteStream.writeReceiver(this, op.streamId, op.write.chunk);
            this.updateByteStreamBufferedBytes(generation, op.streamId, SrpcByteStream.getReceiverBufferedBytes(this, op.streamId));
            if (!accepted && wasBackpressured && !hasReceiver) {
                this.logger?.warn('SRPC client byte-stream receiver is not draining', { srpc: { ...this.logData(), byteStreamId: op.streamId } });
                SrpcByteStream.abortReceiver(this, op.streamId, new Error(`SRPC byte stream ${op.streamId} receiver is not draining`));
                this.clearByteStreamPressure(generation, op.streamId);
                return;
            }
            if (!accepted && !wasBackpressured) {
                if (state.backpressured.size >= MaxBackpressuredByteStreams) {
                    this.logger?.warn('SRPC client has too many backpressured byte streams', {
                        srpc: { ...this.logData(), byteStreamId: op.streamId, backpressuredStreams: state.backpressured.size }
                    });
                    SrpcByteStream.abortReceiver(this, op.streamId, new Error('Too many backpressured SRPC byte streams'));
                    this.clearByteStreamPressure(generation, op.streamId);
                    return;
                }
                state.backpressured.add(op.streamId);
            } else if (accepted && wasBackpressured) {
                state.backpressured.delete(op.streamId);
            }
            if (this.totalByteStreamBufferedBytes(state) > this.maxBufferedBytes) {
                this.logger?.warn('SRPC client byte-stream buffer limit exceeded', {
                    srpc: { ...this.logData(), byteStreamId: op.streamId, bufferedBytes: this.totalByteStreamBufferedBytes(state) }
                });
                SrpcByteStream.abortReceiver(this, op.streamId, new Error('Too many buffered SRPC byte stream bytes'));
                this.clearByteStreamPressure(generation, op.streamId);
            }
        } else if (op.finish != null) {
            this.getByteStreamPressureState(generation).backpressured.delete(op.streamId);
            SrpcByteStream.finishReceiver(this, op.streamId);
        } else if (op.destroy != null) {
            this.clearByteStreamPressure(generation, op.streamId);
            SrpcByteStream.destroySubstream(this, op.streamId, op.destroy.error);
        }
    }

    private handleReply(ws: WebSocket, generation: number, requestId: string, message: TServerOutput & BaseMessage): void {
        const queueItem = this.requestQueue.get(requestId);
        if (!queueItem) {
            if (this.isLateReply(requestId)) {
                this.logger?.debug('Ignoring reply for an expired SRPC client request', {
                    srpc: { ...this.logData(), requestId: logSafeText(requestId) }
                });
                return;
            }
            this.logger?.warn('SRPC client received a reply for an unknown request', {
                srpc: { ...this.logData(), requestId: logSafeText(requestId) }
            });
            this.closeGenerationWithError(ws, generation, 'badArg', 'Unknown request ID');
            return;
        }
        this.requestQueue.delete(requestId);
        this.requestBytes.delete(requestId);
        if (message.error !== undefined) queueItem.reject(deserializeSrpcError(message.error, message.userError));
        else queueItem.resolve(message);
    }

    private scheduleRequestAcknowledgment(generation: number, requestId: string): () => void {
        const timers = this.requestAcknowledgmentsByGeneration.get(generation) ?? new Set<ReturnType<typeof setTimeout>>();
        const forget = () => {
            timers.delete(timer);
            if (!timers.size && this.requestAcknowledgmentsByGeneration.get(generation) === timers) {
                this.requestAcknowledgmentsByGeneration.delete(generation);
            }
        };
        const timer = setTimeout(() => {
            forget();
            this.writeMessage({ requestId, requestAck: true } as TClientInput, generation);
        }, SrpcClientRequestAckDelayMs);
        timer.unref?.();
        timers.add(timer);
        this.requestAcknowledgmentsByGeneration.set(generation, timers);
        return () => {
            clearTimeout(timer);
            forget();
        };
    }

    private async handleServerRequest(generation: number, requestId: string, message: TServerOutput & BaseMessage): Promise<void> {
        for (const [key, handlerMeta] of this.streamMessageHandlers) {
            const requestData = (message as Record<string, unknown>)[key];
            if (requestData == null) continue;
            const trace = isValidSrpcTrace(message.trace) ? message.trace : undefined;
            const logMeta = { ...this.logData(), requestId: logSafeText(requestId), requestType: key, traceId: trace?.traceId };
            const response = await withRemoteSpan('srpc:handleServerRequest', trace, logMeta, () =>
                withLoggerContext({ srpc: logMeta }, async () => {
                    try {
                        this.logger?.info('SRPC server request received');
                        const result = await this.handlerRequestId.run({ requestId, generation }, () => handlerMeta.handler(requestData));
                        this.logger?.info('SRPC server request processed');
                        return { [handlerMeta.resultType]: result } as Partial<TClientInput>;
                    } catch (error) {
                        if (error instanceof SrpcStreamDisconnectedError) {
                            this.logger?.info('SRPC request interrupted by socket disconnection', {
                                srpc: { ...logMeta, errorCode: error.code, disconnectCause: error.disconnectCause }
                            });
                        } else if (error instanceof SrpcError && error.isUserError) {
                            this.logger?.info('SRPC server request returned a user error', {
                                srpc: { ...logMeta, error: logSafeText(error.message) }
                            });
                        } else {
                            this.logger?.warn('SRPC server request failed', error);
                        }
                        throw error;
                    }
                })
            ).catch(error => ({ ...serializeSrpcError(error) }) as Partial<TClientInput>);
            this.writeMessage({ requestId, reply: true, ...response } as TClientInput, generation);
            return;
        }
        this.logger?.error('Unhandled SRPC server message type', { srpc: { ...this.logData(), requestId: logSafeText(requestId) } });
        this.writeMessage({ requestId, reply: true, error: 'Unhandled message type' } as TClientInput, generation);
    }

    private async handleServerNotification(generation: number, message: TServerOutput): Promise<void> {
        const notificationType = srpcMessageTypes(message)[0];
        const handler = this.streamNotificationHandlers.get(notificationType as NotificationKeys<TServerOutput>);
        const trace = isValidSrpcTrace(message.trace) ? message.trace : undefined;
        const logMeta = { ...this.logData(), notificationType, traceId: trace?.traceId };
        if (!handler) {
            this.logger.warn('Unhandled SRPC server notification type', { srpc: logMeta });
            return;
        }
        const data = (message as Record<string, unknown>)[notificationType];
        try {
            await withRemoteSpan('srpc:handleServerNotification', trace, logMeta, () =>
                withLoggerContext({ srpc: logMeta }, async () => {
                    this.logger.info('SRPC server notification received');
                    await this.handlerRequestId.run({ generation }, () => handler(data));
                    this.logger.info('SRPC server notification processed');
                })
            );
        } catch (error) {
            this.logger.warn('SRPC server notification failed', error, { srpc: logMeta });
        }
    }

    private generateWsUrl(): string {
        const appVersion = '0.0.0';
        const timestamp = String(Date.now());
        const tls = this.clientOptions?.tls;
        const baseUri = tls || this.uri.startsWith('ws://') || this.uri.startsWith('wss://') ? this.uri : `ws://${this.uri}`;
        const url = new URL(baseUri);
        if (tls && url.protocol !== 'wss:') throw new Error('SRPC client certificates require a wss: URL');
        const appId = this.clientOptions?.appId;
        const capabilities = normalizeSrpcCapabilities([
            this.senderAnnouncements ? 'sender-announcements' : '',
            this.byteStreamFlowControl ? ByteStreamFlowControlCapability : ''
        ].join(','));
        const metadata = srpcQueryMetadata(
            Object.fromEntries(Object.entries(this.clientMeta ?? {}).map(([key, value]) => [key, String(value)])),
            true
        );
        const params = new URLSearchParams({
            '~p': '5',
            '~v': appVersion,
            '~t': timestamp,
            '~i': this.streamId,
            ...(appId ? { '~a': appId } : {}),
            ...(capabilities ? { '~c': capabilities } : {}),
            ...(this.supersede ? { '~x': '1' } : {}),
            ...metadata
        });

        if (!tls) {
            const secret = this.clientSecret ?? getCurrentApp().config.SRPC_AUTH_SECRET;
            if (!secret) throw new Error('SRPC_AUTH_SECRET is not configured.');
            const audience = this.clientOptions?.authAudience ?? url.pathname;
            const signable = canonicalSrpcAuth(url.pathname, 5, {
                appId,
                appVersion,
                timestamp,
                connectionId: this.streamId,
                clientId: this.clientId,
                nonce: this.streamId,
                audience,
                supersede: this.supersede,
                capabilities,
                metadata
            });
            const signature = createHmac('sha256', secret).update(signable).digest('hex');
            params.set('~n', this.clientId);
            params.set('~d', audience);
            params.set('~s', signature);
        }

        this.supersede = false;
        url.search = params.toString();
        return url.toString();
    }

    private decodeMessage(data: WebSocket.RawData): (TServerOutput & BaseMessage) | null {
        try {
            return this.serverMessage.decode(toBuffer(data)) as TServerOutput & BaseMessage;
        } catch (error) {
            this.logger.error('Failed to decode SRPC message', error, { srpc: this.logData() });
            return null;
        }
    }

    private writeMessage(message: TClientInput, generation = this.generation): boolean {
        let encoded: Buffer;
        try {
            encoded = encodeSrpcMessage(this.clientMessage, message);
        } catch (error) {
            this.logger.error('Failed to encode SRPC message', error, { srpc: this.logData() });
            return false;
        }
        return this.writeEncodedMessage(message, encoded, generation);
    }

    private writeEncodedMessage(message: TClientInput, encoded: Buffer, generation = this.generation): boolean {
        const ws = this.ws;
        if (!ws || !this.isCurrent(ws, generation) || ws.readyState !== WebSocket.OPEN) return false;
        if (encoded.byteLength > this.maxMessageBytes || (ws.bufferedAmount ?? 0) + encoded.byteLength > this.maxBufferedBytes) {
            this.logger.warn('SRPC client outgoing buffer limit exceeded', { srpc: { ...this.logData(), messageBytes: encoded.byteLength } });
            this.closeGenerationWithError(ws, generation, 'badArg', 'sRPC stream outgoing buffer limit exceeded');
            return false;
        }
        try {
            ws.send(encoded);
            this.logTraffic('outbound', message);
            return true;
        } catch (error) {
            this.logger.warn('Failed to send SRPC message', error, { srpc: this.logData() });
            this.closeGenerationWithError(ws, generation, 'badArg', 'Failed to send SRPC message');
            return false;
        }
    }

    private writeMessageAsync(message: TClientInput, generation = this.generation): Promise<void> {
        const ws = this.ws;
        if (!ws || !this.isCurrent(ws, generation) || ws.readyState !== WebSocket.OPEN)
            return Promise.reject(new Error('Failed to send SRPC message: not connected'));
        let encoded: Buffer;
        try {
            encoded = encodeSrpcMessage(this.clientMessage, message);
        } catch (error) {
            this.logger.error('Failed to encode SRPC message', error, { srpc: this.logData() });
            return Promise.reject(error);
        }
        if (encoded.byteLength > this.maxMessageBytes || (ws.bufferedAmount ?? 0) + encoded.byteLength > this.maxBufferedBytes) {
            this.logger.warn('SRPC client outgoing buffer limit exceeded', { srpc: { ...this.logData(), messageBytes: encoded.byteLength } });
            this.closeGenerationWithError(ws, generation, 'badArg', 'sRPC stream outgoing buffer limit exceeded');
            return Promise.reject(new SrpcBackpressureError('sRPC stream outgoing buffer limit exceeded'));
        }
        return new Promise((resolve, reject) => {
            try {
                ws.send(encoded, error => {
                    if (error) {
                        this.logger.warn('Failed to send SRPC message', error, { srpc: this.logData() });
                        this.closeGenerationWithError(ws, generation, 'badArg', 'Failed to send SRPC message');
                        reject(error);
                    } else if (!this.isCurrent(ws, generation)) reject(new Error('Failed to send SRPC message: generation revoked'));
                    else {
                        this.logTraffic('outbound', message);
                        resolve();
                    }
                });
            } catch (error) {
                this.logger.warn('Failed to send SRPC message', error, { srpc: this.logData() });
                this.closeGenerationWithError(ws, generation, 'badArg', 'Failed to send SRPC message');
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    private currentByteStream: IByteStream = this.createByteStream(0);

    private logTraffic(direction: 'inbound' | 'outbound', message: BaseMessage): void {
        const options = this.clientOptions?.logTraffic;
        if (!options) return;
        if (!(typeof options === 'object' && options.pingPong === true) && isSrpcPingPongOnly(message)) return;
        const bodies = typeof options === 'object' && options.bodies === true;
        this.logger.info('SRPC traffic', {
            direction,
            clientId: this.clientId,
            messageTypes: srpcMessageTypes(message),
            ...(bodies ? { body: message } : {})
        });
    }

    private logData(): { clientId: string; streamId: string; generation: number } {
        return { clientId: this.clientId, streamId: this.streamId, generation: this.generation };
    }

    get byteStream(): IByteStream {
        return this.resolveByteStream();
    }

    private createByteStream(generation: number): IByteStream {
        const streamId = this.streamId;
        return {
            parentStreamId: streamId,
            remoteSenderIdParity: 0,
            enforceFlowControlWindow: false,
            // Confirm lazily, on first byte-stream use: codecs without byteStreamOperation cannot carry the frame.
            activateFlowControl: () => {
                const transport = this.byteStreamsByGeneration.get(generation);
                if (!transport || !this.flowControlOffered.delete(generation)) return;
                transport.flowControl = true;
                this.writeMessage(
                    { byteStreamOperation: { streamId: 0, write: { chunk: new Uint8Array(ByteStreamFlowControlConfirmation) } } } as TClientInput,
                    generation
                );
            },
            receiverBufferChanged: (streamId, bufferedBytes) => this.updateByteStreamBufferedBytes(generation, streamId, bufferedBytes),
            sendCredit: (streamId, bytes) =>
                this.writeMessage({ byteStreamOperation: { streamId, write: { chunk: encodeByteStreamCredit(bytes) } } } as TClientInput, generation),
            logDebug: (message, data) => this.logger?.debug(message, { srpc: { clientId: this.clientId, streamId, generation, ...data } }),
            write: (streamId, chunk) =>
                this.writeMessageAsync(
                    { byteStreamOperation: { streamId, write: { chunk: new Uint8Array(chunk as ArrayLike<number>) } } } as TClientInput,
                    generation
                ),
            finish: streamId => this.writeMessage({ byteStreamOperation: { streamId, finish: {} } } as TClientInput, generation),
            destroy: (streamId, error) =>
                this.writeMessage(
                    { byteStreamOperation: { streamId, destroy: { error: byteStreamDestroyReason(error) } } } as TClientInput,
                    generation
                ),
            announceSender: streamId => {
                const context = this.handlerRequestId.getStore();
                if (!this.senderAnnouncements || !context?.requestId || context.generation !== generation) return;
                this.writeMessage(
                    { requestId: context.requestId, byteStreamOperation: { streamId, write: { chunk: new Uint8Array() } } } as TClientInput,
                    generation
                );
            },
            attachDisconnectHandler: handler => {
                let handlers = this.byteStreamDisconnectHandlersByGeneration.get(generation);
                if (!handlers) {
                    handlers = new Set();
                    this.byteStreamDisconnectHandlersByGeneration.set(generation, handlers);
                }
                handlers.add(handler);
            },
            detachDisconnectHandler: handler => this.byteStreamDisconnectHandlersByGeneration.get(generation)?.delete(handler),
            getBufferedAmount: () => (this.generation === generation ? (this.ws?.bufferedAmount ?? 0) : 0)
        };
    }

    resolveByteStream(): IByteStream {
        const context = this.handlerRequestId.getStore();
        const generation = context?.generation ?? this.generation;
        const activation = this.awaitingActivation;
        const isCurrentActivation = activation?.generation === generation && this.isCurrent(activation.ws, generation);
        if (generation !== this.generation || (!this.isConnected && !isCurrentActivation)) {
            throw new Error('Cannot create an SRPC byte stream from a stale handler generation');
        }
        const transport = this.byteStreamsByGeneration.get(generation);
        if (!transport) throw new Error('SRPC handler transport is unavailable');
        return transport;
    }

    private revokeByteStreamGeneration(generation: number): void {
        const handlers = this.byteStreamDisconnectHandlersByGeneration?.get(generation);
        this.byteStreamDisconnectHandlersByGeneration?.delete(generation);
        if (handlers) {
            for (const handler of handlers) {
                try {
                    handler();
                } catch (error) {
                    this.logger.error('SRPC byte stream disconnect handler failed', error, { srpc: this.logData() });
                }
            }
        }
        this.byteStreamsByGeneration?.delete(generation);
        this.byteStreamPressureByGeneration?.delete(generation);
    }

    registerConnectionHandler(handler: () => void): void {
        this.streamConnectionHandlers.add(handler);
    }

    registerMessageHandler<P extends InvokePrefixes<TServerOutput, TClientInput>>(
        prefix: P,
        handler: (data: HandlerRequestData<TServerOutput, P>) => Promise<ResponseData<TClientInput, P>> | ResponseData<TClientInput, P>
    ): void {
        const actionType = `${prefix}Request` as RequestKeys<TServerOutput>;
        this.streamMessageHandlers.set(actionType, {
            resultType: `${prefix}Response`,
            handler: handler as (data: unknown) => Promise<unknown> | unknown
        });
    }

    registerNotificationHandler<P extends NotificationPrefixes<TServerOutput>>(
        prefix: P,
        handler: (data: NotificationData<TServerOutput, P>) => void | Promise<void>
    ): void {
        this.streamNotificationHandlers.set(
            `${prefix}Notification` as NotificationKeys<TServerOutput>,
            handler as (data: unknown) => void | Promise<void>
        );
    }

    registerDisconnectHandler(handler: (cause: SrpcDisconnectCause) => void): void {
        this.streamDisconnectionHandlers.add(handler);
    }

    /** Resolves after the local WebSocket send; no response or remote acknowledgement is requested. */
    notify<P extends NotificationPrefixes<TClientInput>>(prefix: P, data: NotificationData<TClientInput, P>): Promise<void> {
        const generation = this.handlerRequestId.getStore()?.generation ?? this.generation;
        const notificationType = `${prefix}Notification`;
        const spanMeta = { ...this.logData(), notificationType };
        return withSpan('srpc:notifyServer', spanMeta, () => {
            const trace = toWireTrace(getTraceContext());
            const logMeta = { ...spanMeta, traceId: trace?.traceId };
            return withLoggerContext({ srpc: logMeta }, async () => {
                await this.writeMessageAsync({ trace, [notificationType]: data } as unknown as TClientInput, generation);
            });
        });
    }

    invoke<P extends InvokePrefixes<TClientInput, TServerOutput>>(
        prefix: P,
        data: RequestData<TClientInput, P>,
        timeoutMs = 30_000
    ): Promise<ResponseData<TServerOutput, P>> {
        assertTimeout(timeoutMs);
        const requestType = `${prefix}Request`;
        const resultType = `${prefix}Response`;
        const requestId = uuid7();
        const spanMeta = { ...this.logData(), requestId, requestType };
        return withSpan('srpc:invokeServer', spanMeta, () => {
            const trace = toWireTrace(getTraceContext());
            const logMeta = { ...spanMeta, traceId: trace?.traceId };
            return withLoggerContext({ srpc: logMeta }, async () => {
                try {
                    this.logger?.info('Requesting SRPC server invocation');
                    const message = { requestId, trace, [requestType]: data } as unknown as TClientInput;
                    const encoded = encodeSrpcMessage(this.clientMessage, message);
                    const encodedBytes = encoded.byteLength;
                    if (encodedBytes > this.maxMessageBytes) throw new SrpcBackpressureError('sRPC request exceeds message limit');
                    if (this.requestQueue.size >= this.maxPendingRequests || this.pendingRequestBytes + encodedBytes > this.maxPendingRequestBytes) {
                        throw new SrpcBackpressureError('Too many pending SRPC requests');
                    }

                    const response = await new Promise<unknown>((resolve, reject) => {
                        const timeout = setTimeout(() => {
                            if (!this.requestQueue.delete(requestId)) return;
                            this.requestBytes.delete(requestId);
                            this.addLateReplyTombstone(requestId);
                            reject(new SrpcIndeterminateDeliveryError(this.clientId, new Error(`Request timeout after ${timeoutMs}ms`)));
                        }, timeoutMs);

                        this.requestQueue.set(requestId, {
                            exp: Date.now() + timeoutMs,
                            resolve: response => {
                                clearTimeout(timeout);
                                this.requestBytes.delete(requestId);
                                resolve(response);
                            },
                            reject: error => {
                                clearTimeout(timeout);
                                this.requestBytes.delete(requestId);
                                reject(error);
                            }
                        });
                        this.requestBytes.set(requestId, encodedBytes);

                        const sent = this.writeEncodedMessage(message, encoded, this.generation);
                        if (!sent) {
                            this.requestQueue.delete(requestId);
                            this.requestBytes.delete(requestId);
                            clearTimeout(timeout);
                            reject(new Error('Failed to send request: not connected'));
                        }
                    });
                    const result = (response as Record<string, unknown>)[resultType];
                    if (result == null) throw new Error('Invalid response from server');
                    this.logger?.info('SRPC server invocation completed');
                    return result as ResponseData<TServerOutput, P>;
                } catch (error) {
                    if (error instanceof SrpcStreamDisconnectedError) {
                        this.logger?.info('SRPC invocation interrupted by socket disconnection', {
                            srpc: { ...logMeta, errorCode: error.code, disconnectCause: error.disconnectCause }
                        });
                    } else if (error instanceof SrpcError) {
                        this.logger?.[error.isUserError ? 'info' : 'warn']('SRPC server invocation returned a remote error', {
                            srpc: { ...logMeta, error: logSafeText(error.message), userError: error.isUserError === true }
                        });
                    } else {
                        this.logger?.warn('SRPC server invocation failed', error);
                    }
                    throw error;
                }
            });
        });
    }

    private isCurrent(ws: WebSocket, generation: number): boolean {
        return this.ws === ws && this.generation === generation;
    }

    private rejectAllRequests(error: Error): void {
        for (const [requestId, queueItem] of this.requestQueue?.entries() ?? []) {
            this.addLateReplyTombstone(requestId);
            queueItem.reject(error);
        }
        this.requestQueue?.clear();
        this.requestBytes?.clear();
    }

    private validRemoteByteStreamOperation(op: NonNullable<TServerOutput['byteStreamOperation']>): boolean {
        const id = op.streamId;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id > MaxByteStreamId) return false;
        const hasWrite = op.write != null;
        const hasFinish = op.finish != null;
        const hasDestroy = op.destroy != null;
        const operationCount = Number(hasWrite) + Number(hasFinish) + Number(hasDestroy);
        if (operationCount !== 1) return false;
        if (hasWrite && (!isPlainObject(op.write) || !(op.write.chunk instanceof Uint8Array))) return false;
        if (hasFinish && !isPlainObject(op.finish)) return false;
        if (hasDestroy && (!isPlainObject(op.destroy) || (op.destroy.error != null && typeof op.destroy.error !== 'string'))) return false;
        if (hasDestroy) return id % 2 === 0 || SrpcByteStream.hasSender(this, id) || SrpcByteStream.hasTerminalSender(this, id);
        return id % 2 === 0;
    }

    private getByteStreamPressureState(generation: number): ByteStreamPressureState {
        const existing = this.byteStreamPressureByGeneration.get(generation);
        if (existing) return existing;
        const state = { backpressured: new Set<number>(), bufferedBytes: new Map<number, number>() };
        this.byteStreamPressureByGeneration.set(generation, state);
        return state;
    }

    private updateByteStreamBufferedBytes(generation: number, streamId: number, bufferedBytes: number): void {
        if (generation !== this.generation) return;
        const state = this.getByteStreamPressureState(generation);
        const previous = state.bufferedBytes.get(streamId) ?? 0;
        if (bufferedBytes < previous) state.backpressured.delete(streamId);
        if (bufferedBytes > 0) state.bufferedBytes.set(streamId, bufferedBytes);
        else state.bufferedBytes.delete(streamId);
    }

    private clearByteStreamPressure(generation: number, streamId: number): void {
        const state = this.byteStreamPressureByGeneration.get(generation);
        state?.backpressured.delete(streamId);
        state?.bufferedBytes.delete(streamId);
    }

    private totalByteStreamBufferedBytes(state: ByteStreamPressureState): number {
        let total = 0;
        for (const bytes of state.bufferedBytes.values()) total += bytes;
        return total;
    }

    private addLateReplyTombstone(requestId: string): void {
        const now = Date.now();
        this.pruneLateReplyTombstones(now);
        this.lateReplyTombstones.set(requestId, now + this.lateReplyTombstoneTtlMs);
        while (this.lateReplyTombstones.size > MaxLateReplyTombstones) {
            const oldestRequestId = this.lateReplyTombstones.keys().next().value;
            if (oldestRequestId === undefined) break;
            this.lateReplyTombstones.delete(oldestRequestId);
        }
    }

    private isLateReply(requestId: string): boolean {
        const now = Date.now();
        this.pruneLateReplyTombstones(now);
        return (this.lateReplyTombstones.get(requestId) ?? 0) > now;
    }

    private pruneLateReplyTombstones(now: number): void {
        for (const [requestId, expiresAt] of this.lateReplyTombstones) {
            if (expiresAt <= now) this.lateReplyTombstones.delete(requestId);
        }
    }

    private get lateReplyTombstoneTtlMs(): number {
        return configuredPositiveInteger(this.clientOptions?.lateReplyTombstoneTtlMs, DefaultLateReplyTombstoneTtlMs);
    }

    private get pendingRequestBytes(): number {
        let total = 0;
        for (const bytes of this.requestBytes.values()) total += bytes;
        return total;
    }

    private get maxPendingRequests(): number {
        return configuredPositiveInteger(this.clientOptions?.maxPendingRequests, DefaultMaxRequests);
    }
    private get maxPendingRequestBytes(): number {
        return configuredPositiveInteger(this.clientOptions?.maxPendingRequestBytes, DefaultMaxBytes);
    }
    private get maxInFlightServerRequests(): number {
        return configuredPositiveInteger(this.clientOptions?.maxInFlightServerRequests, DefaultMaxRequests);
    }
    private get maxInFlightServerRequestBytes(): number {
        return configuredPositiveInteger(this.clientOptions?.maxInFlightServerRequestBytes, DefaultMaxBytes);
    }
    private get maxBufferedBytes(): number {
        return configuredPositiveInteger(this.clientOptions?.maxBufferedBytes, DefaultMaxBytes);
    }
    private get maxMessageBytes(): number {
        return configuredPositiveInteger(this.clientOptions?.maxMessageBytes, DefaultMaxMessageBytes);
    }
    private get webSocketOptions(): WebSocket.ClientOptions {
        const tlsServerName = this.clientOptions?.tlsServerName?.trim();
        const tls = this.clientOptions?.tls;
        return {
            maxPayload: this.maxMessageBytes,
            ...(tlsServerName ? { servername: tlsServerName } : {}),
            ...(tls ? { ca: tls.ca, cert: tls.cert, key: tls.key, rejectUnauthorized: true } : {})
        };
    }
    private get connectTimeoutMs(): number {
        const value = this.clientOptions?.connectTimeoutMs;
        return value != null && Number.isSafeInteger(value) && value > 0 && value <= MAX_SAFE_TIMER_MS ? value : DefaultConnectTimeoutMs;
    }
}

function parseDisconnectCause(code: number): SrpcDisconnectCause {
    if (code === 4000) return 'badArg';
    if (code === 4001) return 'conflict';
    if (code === 4002) return 'supersede';
    if (code === 4003) return 'timeout';
    return 'disconnect';
}

function closeCodeForCause(cause: SrpcDisconnectCause): number {
    return { disconnect: 1000, badArg: 4000, conflict: 4001, supersede: 4002, timeout: 4003 }[cause];
}

function toBuffer(data: WebSocket.RawData): Buffer {
    if (Buffer.isBuffer(data)) return data;
    if (Array.isArray(data)) return Buffer.concat(data);
    return Buffer.from(data);
}

function toWireTrace(traceContext: ReturnType<typeof getTraceContext>): BaseMessage['trace'] {
    if (!traceContext) return undefined;
    return {
        traceId: traceContext.traceId,
        spanId: traceContext.spanId,
        traceFlags: traceContext.traceFlags
    };
}

function logSafeText(value: unknown, maxBytes = 256): string | undefined {
    if (typeof value !== 'string') return undefined;
    const printable = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
    if (Buffer.byteLength(printable) <= maxBytes) return printable;
    const suffix = '…';
    const prefixBytes = Math.max(0, maxBytes - Buffer.byteLength(suffix));
    let truncated = Buffer.from(printable).subarray(0, prefixBytes).toString('utf8');
    while (Buffer.byteLength(truncated) > prefixBytes) truncated = truncated.slice(0, -1);
    return `${truncated}${suffix}`;
}

function configuredPositiveInteger(value: number | undefined, fallback: number): number {
    return value != null && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function validateClientResourceOptions(options: SrpcClientOptions | undefined): void {
    if (!options) return;
    for (const [name, value] of [
        ['maxPendingRequests', options.maxPendingRequests],
        ['maxPendingRequestBytes', options.maxPendingRequestBytes],
        ['maxInFlightServerRequests', options.maxInFlightServerRequests],
        ['maxInFlightServerRequestBytes', options.maxInFlightServerRequestBytes],
        ['maxBufferedBytes', options.maxBufferedBytes],
        ['maxMessageBytes', options.maxMessageBytes]
    ] as const) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
            throw new Error(`sRPC client ${name} must be a positive integer`);
        }
    }
    const timer = options.lateReplyTombstoneTtlMs;
    if (timer !== undefined && (!Number.isSafeInteger(timer) || timer < 1 || timer > MAX_SAFE_TIMER_MS)) {
        throw new Error(`sRPC client lateReplyTombstoneTtlMs must be a safe positive integer between 1 and ${MAX_SAFE_TIMER_MS}`);
    }
    const connectTimeout = options.connectTimeoutMs;
    if (connectTimeout !== undefined && (!Number.isSafeInteger(connectTimeout) || connectTimeout < 1 || connectTimeout > MAX_SAFE_TIMER_MS)) {
        throw new Error(`sRPC client connectTimeoutMs must be a safe positive integer between 1 and ${MAX_SAFE_TIMER_MS}`);
    }
}

function assertTimeout(value: number): void {
    assertSafeTimerMs(value, 'Request timeout');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
