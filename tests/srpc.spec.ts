import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { afterEach, describe, it, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';

import {
    BaseAppConfig,
    createApp,
    createLogger,
    HttpBadRequestError,
    SrpcBackpressureError,
    SrpcByteStream,
    SrpcClient,
    SrpcConflictError,
    SrpcError,
    SrpcIndeterminateDeliveryError,
    SrpcStreamDisconnectedError,
    SrpcMessageFns,
    SrpcMeta,
    SrpcPingPongType,
    SrpcServer,
    SrpcStream,
    deferred,
    registerSrpcObserver
} from '../src';
import type {
    BaseMessage,
    IByteStreamable,
    ISrpcClientOptions,
    ISrpcServerOptions,
    SrpcClientOptions,
    SrpcDisconnectCause,
    SrpcObservation
} from '../src';
import { init as initTelemetry, resetTelemetryForTests } from '../src/telemetry/otel';
import {
    serializeSrpcError,
    deserializeSrpcError,
    isSrpcNotification,
    srpcMessageTypes,
    supportsSrpcRequestAcknowledgments
} from '../src/srpc/types';
import { DevConsoleClientMessage, DevConsoleServerMessage, PingPong, PingPongType } from '../src/devconsole/generated/devconsole';
import { LegacyEnvelope } from './fixtures/generated/srpc-legacy';
import { restoreProcessEnv } from './environment';
import { ByteStreamFlowControlWindowBytes, decodeByteStreamCredit, encodeByteStreamCredit } from '../src/srpc/SrpcByteStream';

const originalEnv = { ...process.env };
const secret = 'srpc-test-secret';

interface ClientMessage extends BaseMessage {
    uChangedNotification?: { message: string };
    uUnhandledNotification?: { message: string };
    uEchoRequest?: { message: string };
    uComplexRequest?: {
        stringField: string;
        intField: number;
        boolField: boolean;
        arrayField: string[];
        mapField: Record<string, string>;
    };
    uSlowRequest?: { delayMs: number };
    uErrorRequest?: { message: string; userError?: boolean };
    uUploadRequest?: { streamId: number; filename: string };
    uDownloadRequest?: { filename: string };
    dNotifyResponse?: { received: number };
    dComputeResponse?: { result: number; streamId?: number };
}

interface ServerMessage extends BaseMessage {
    dChangedNotification?: { message: string };
    dUnhandledNotification?: { message: string };
    uEchoResponse?: { message: string };
    uComplexResponse?: { result: string; count: number };
    uSlowResponse?: { ok: boolean };
    uErrorResponse?: { ok: boolean };
    uUploadResponse?: { bytesReceived: number };
    uDownloadResponse?: { streamId: number; bytesTotal: number };
    dNotifyRequest?: { message: string };
    dComputeRequest?: { number: number; operation: 'square' | 'double' };
}

class SrpcTestConfig extends BaseAppConfig {
    APP_ENV = 'test';
    SRPC_AUTH_SECRET = secret;
    SRPC_AUTH_CLOCK_DRIFT_MS = 60_000;
    USE_REAL_IP_HEADER = true;
}

const JsonMessage: SrpcMessageFns<any> = {
    encode(message: unknown) {
        return {
            finish: () => Buffer.from(JSON.stringify(message, bytesReplacer))
        };
    },
    decode(input: Uint8Array) {
        return JSON.parse(Buffer.from(input).toString('utf8'), bytesReviver);
    }
};

afterEach(() => {
    restoreProcessEnv(originalEnv);
});

describe('srpc', () => {
    describe('mutual TLS', () => {
        it('authenticates v5 with the certificate ID', async t => {
            const { server, https, url, credentials } = await createMtlsHarness(t);
            let handshake: URL | undefined;
            https.prependListener('upgrade', request => {
                handshake = new URL(request.url!, url);
            });
            server.registerMessageHandler('uEcho', (_stream, data) => Promise.resolve(data));
            const options: ISrpcClientOptions<ClientMessage, ServerMessage> = {
                logger: createLogger('SrpcMtlsClient'),
                uri: url,
                clientMessage: JsonMessage,
                serverMessage: JsonMessage,
                clientId: 'label',
                enableReconnect: false,
                tls: credentials
            };
            const client = new SrpcClient(options);
            t.after(() => client.disconnect());

            await client.connect();
            assert.equal(handshake?.searchParams.get('cid'), null);
            assert.equal(handshake?.searchParams.get('signature'), null);
            assert.equal(handshake?.searchParams.get('~n'), null);
            assert.equal(handshake?.searchParams.get('~s'), null);
            assert.equal(handshake?.searchParams.get('~p'), '5');
            assert.ok(server.streamsByClientId.has('verified-edge'));
            const response = await client.invoke('uEcho', { message: 'hello' });
            assert.deepEqual(response, { message: 'hello' });
        });

        for (const protocolVersion of [3, 5] as const)
            it(`gives the v${protocolVersion} authorizer the verified ID`, async t => {
                const { server, url, credentials } = await createMtlsHarness(t);
                let capturedId: string | undefined;
                let compactId: string | undefined;
                server.setClientAuthorizer(query => {
                    capturedId = query.cid;
                    compactId = query['~n'];
                    return false;
                });
                const handshake = new URL(url);
                handshake.search = new URLSearchParams(
                    protocolVersion === 5
                        ? { '~i': randomUUID(), '~v': 'test', '~p': '5', '~n': 'claimed-id' }
                        : { id: randomUUID(), appv: 'test', pv: '3', cid: 'claimed-id' }
                ).toString();

                await assertWebSocketRejected(handshake.href, 403, credentials);
                assert.equal(capturedId, 'verified-edge');
                assert.equal(compactId, protocolVersion === 5 ? 'verified-edge' : undefined);
                assert.equal(server.streamsById.size, 0);
            });

        it('rejects a plaintext client even when it has valid HMAC credentials', async () => {
            const harness = await createHarness({ getTlsClientId: () => 'must-not-be-used' });
            try {
                await assertWebSocketRejected(createSignedRawWebSocketUrl(harness.port, 'signed-client'), 403);
                assert.equal(harness.server.streamsById.size, 0);
            } finally {
                await harness.close();
            }
        });

        it('rejects HTTPS clients without an authorized client certificate', async t => {
            const { url, credentials } = await createMtlsHarness(t, false);
            const handshake = new URL(url);
            handshake.search = new URLSearchParams({ id: randomUUID(), appv: 'test', pv: '3', cid: 'verified-edge' }).toString();

            await assertWebSocketRejected(handshake.href, 403, { ca: credentials.ca });
        });

        it('requires wss and verifies the server certificate hostname', async t => {
            const { url, credentials } = await createMtlsHarness(t);
            const createClient = (uri: string) =>
                new SrpcClient<ClientMessage, ServerMessage>({
                    logger: createLogger('SrpcMtlsClient'),
                    uri,
                    clientMessage: JsonMessage,
                    serverMessage: JsonMessage,
                    clientId: 'edge',
                    enableReconnect: false,
                    tls: credentials
                });
            const wrongHost = createClient(url.replace('localhost', '127.0.0.1'));
            t.after(() => wrongHost.disconnect());

            assert.throws(() => createClient(url.replace('wss:', 'ws:')).connect(), /require a wss:/);
            await assert.rejects(wrongHost.connect(), /altname|does not match certificate|Connection failed/i);
            assert.equal(wrongHost.isConnected, false);
        });
    });

    describe('v5 handshake', () => {
        it('uses the connection ID as the nonce and signs URI-encoded application fields and metadata', async () => {
            const audience = 'compute / alpha';
            const harness = await createHarness({ authAudience: audience });
            const appId = 'worker + compute';
            const meta = { 'worker role': 'R&D + café' };
            const client = harness.createClient('compact-client', meta, secret, { appId, authAudience: audience });
            let requestedUrl: URL | undefined;
            let replayToken: string | undefined;
            harness.httpServer.prependListener('upgrade', request => {
                requestedUrl = new URL(request.url!, 'http://localhost');
            });
            harness.server.setAuthNonceConsumer((_principal, token) => {
                replayToken = token;
                return true;
            });
            try {
                await client.connect({ supersede: true });
                const stream = harness.server.streamsByClientId.get('compact-client');
                assert.ok(stream && requestedUrl);
                assert.equal(stream.protocolVersion, 5);
                assert.equal(stream.appId, appId);
                assert.equal(stream.supersede, true);
                assert.deepEqual(stream.meta, meta);
                const { searchParams } = requestedUrl;
                assert.equal(searchParams.get('~a'), appId);
                assert.equal(searchParams.get('~d'), audience);
                assert.equal(searchParams.get('~i'), replayToken);
                assert.equal(searchParams.has('~o'), false);
                assert.equal(searchParams.has('pv'), false);
                assert.equal(searchParams.has('nonce'), false);
            } finally {
                await harness.close();
            }
        });

        it('accepts a separate nonce and rejects its reuse with another connection ID', async () => {
            const harness = await createHarness();
            const nonce = randomUUID();
            const first = new WebSocket(createSignedCompactWebSocketUrl(harness.port, nonce));
            try {
                await waitForWebSocketOpen(first);
                await assertWebSocketRejected(createSignedCompactWebSocketUrl(harness.port, nonce), 403);
            } finally {
                first.close();
                await harness.close();
            }
        });

        it('rejects duplicate and mixed handshake parameters and verifies the signed application ID', async () => {
            const harness = await createHarness();
            try {
                const url = new URL(createSignedCompactWebSocketUrl(harness.port, randomUUID()));
                const duplicate = new URL(url);
                duplicate.searchParams.append('~p', '5');
                await assertWebSocketRejected(duplicate.href, 400);
                const mixed = new URL(url);
                mixed.searchParams.set('pv', '3');
                await assertWebSocketRejected(mixed.href, 400);
                url.searchParams.set('~a', 'another-app');
                await assertWebSocketRejected(url.href, 403);
            } finally {
                await harness.close();
            }
        });
    });

    for (const cause of ['disconnect', 'supersede', 'timeout', 'conflict', 'badArg'] as const) {
        it(`preserves the disconnect code and ${cause} cause through an existing protobuf envelope`, () => {
            const serialized = serializeSrpcError(new SrpcStreamDisconnectedError('endpoint', cause));
            const bytes = DevConsoleServerMessage.encode({ requestId: 'request', reply: true, ...serialized }).finish();
            const decoded = DevConsoleServerMessage.decode(bytes);
            assert.equal(decoded.error, cause === 'disconnect' ? 'srpc_stream_disconnected' : `srpc_stream_disconnected:${cause}`);
            const error = deserializeSrpcError(decoded.error!, decoded.userError);
            assert.ok(error instanceof SrpcStreamDisconnectedError);
            assert.equal(error.code, 'srpc_stream_disconnected');
            assert.equal(error.disconnectCause, cause);
            assert.equal(error.isUserError, false);
        });
    }

    for (const direction of ['server-to-client', 'client-to-server'] as const) {
        it(`exchanges v5 receipts before a slow ${direction} handler completes`, async () => {
            const harness = await createHarness();
            const clientId = `v5-${direction}`;
            const client = harness.createClient(clientId);
            const entered = deferred<void>();
            const release = deferred<void>();
            client.registerMessageHandler('dCompute', async () => {
                entered.resolve();
                await release.promise;
                return { result: 1 };
            });
            harness.server.registerMessageHandler('uSlow', async () => {
                entered.resolve();
                await release.promise;
                return { ok: true };
            });
            try {
                await client.connect();
                const stream = await harness.server.resolveClient(clientId);
                assert.ok(stream);
                assert.equal((stream as SrpcStream).protocolVersion, 5);
                const request =
                    direction === 'server-to-client'
                        ? harness.server.invoke(stream as SrpcStream, 'dCompute', { number: 2, operation: 'square' }, 4_000)
                        : client.invoke('uSlow', { delayMs: 1_000 }, 500);
                const rejection = assert.rejects(request, SrpcIndeterminateDeliveryError);
                await entered.promise;
                await rejection;
                assert.equal(client.isConnected, true);
                assert.equal(stream.connected, true);
                release.resolve();
                await delay(20);
                assert.equal(client.isConnected, true, 'the late result must be ignored');
                assert.equal(stream.connected, true);
            } finally {
                release.resolve();
                await harness.close();
            }
        });
    }

    it('requires acknowledgment codecs before negotiating v5, without consuming handshake capacity', async () => {
        assert.equal(supportsSrpcRequestAcknowledgments(DevConsoleClientMessage), true);
        assert.equal(supportsSrpcRequestAcknowledgments(DevConsoleServerMessage), true);
        assert.equal(supportsSrpcRequestAcknowledgments(LegacyEnvelope), false);
        const harness = await createHarness({
            clientMessage: withEnvelopeDefaults(LegacyEnvelope),
            serverMessage: withEnvelopeDefaults(LegacyEnvelope)
        });
        try {
            assert.throws(
                () =>
                    harness.createClient('legacy-codec-v5', {}, secret, undefined, {
                        clientMessage: withEnvelopeDefaults(LegacyEnvelope),
                        serverMessage: withEnvelopeDefaults(LegacyEnvelope)
                    }),
                /acknowledgment codecs/
            );
            const client = harness.createClient('v5-on-old-codec');
            await assert.rejects(client.connect(), /Connection failed/);
            const url = (client as any).generateWsUrl();
            await assertWebSocketRejected(url, 400);
            assert.equal((harness.server as any).pendingHandshakeCount, 0);
            const streams = await harness.server.getLocalStreams();
            assert.deepEqual(streams, []);
        } finally {
            await harness.close();
        }
    });

    it('preserves optional pingPong type presence and compatibility with old protobuf codecs', () => {
        assert.equal(PingPong.decode(PingPong.encode({}).finish()).type, undefined);
        assert.equal(PingPong.decode(PingPong.encode({ type: PingPongType.PING_PONG_TYPE_UNSPECIFIED }).finish()).type, 0);
        for (const type of [
            SrpcPingPongType.UNSPECIFIED,
            SrpcPingPongType.HELLO,
            SrpcPingPongType.HELLO_ACK,
            SrpcPingPongType.ACTIVATED,
            SrpcPingPongType.PING,
            SrpcPingPongType.PONG,
            123
        ]) {
            const message = { pingPong: { type } };
            const encoded = DevConsoleServerMessage.encode(DevConsoleServerMessage.fromPartial(message)).finish();
            assert.equal(DevConsoleServerMessage.decode(encoded).pingPong?.type, type);
            assert.deepEqual(LegacyEnvelope.decode(encoded).pingPong, {});
            const legacyEncoded = LegacyEnvelope.encode({ requestId: '', reply: false, pingPong: message.pingPong }).finish();
            assert.equal(DevConsoleServerMessage.decode(legacyEncoded).pingPong?.type, undefined);
            assert.deepEqual(srpcMessageTypes(message), ['pingPong']);
            assert.equal(isSrpcNotification(message), false);
        }
        assert.equal(PingPongType.PING_PONG_TYPE_HELLO, SrpcPingPongType.HELLO);
        assert.equal(PingPongType.PING_PONG_TYPE_HELLO_ACK, SrpcPingPongType.HELLO_ACK);
        assert.equal(PingPongType.PING_PONG_TYPE_ACTIVATED, SrpcPingPongType.ACTIVATED);
        assert.equal(PingPongType.PING_PONG_TYPE_PING, SrpcPingPongType.PING);
        assert.equal(PingPongType.PING_PONG_TYPE_PONG, SrpcPingPongType.PONG);
    });

    it('sends HELLO before activation, ACTIVATED after activation, and bare-envelope PONG responses', async () => {
        const harness = await createHarness();
        const entered = deferred<SrpcStream<SrpcMeta>>();
        const release = deferred<void>();
        const messages: ServerMessage[] = [];
        harness.server.registerConnectionHandler(stream => {
            entered.resolve(stream);
            return release.promise;
        });
        const socket = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'typed-server-pings'));
        socket.on('message', data => messages.push(JsonMessage.decode(webSocketDataToBuffer(data))));

        try {
            await waitForWebSocketOpen(socket);
            const stream = await entered.promise;
            await waitForCondition(() => messages.length === 1, 1_000, 'Missing HELLO');
            assert.deepEqual(messages, [{ pingPong: { type: SrpcPingPongType.HELLO } }]);
            stream.lastPingAt = 1;
            socket.send(encodeRawSrpcMessage({ pingPong: { type: SrpcPingPongType.HELLO_ACK }, reply: true }));
            await waitForCondition(() => stream.lastPingAt > 1, 1_000, 'HELLO_ACK did not update liveness');
            assert.equal(messages.length, 1);
            assert.equal(stream.isActivated, false);

            stream.lastPingAt = 1;
            socket.send(encodeRawSrpcMessage({ pingPong: { type: SrpcPingPongType.PING } }));
            await waitForCondition(() => stream.lastPingAt > 1, 1_000, 'Pending PING did not update liveness');
            assert.equal(messages.length, 1);

            release.resolve();
            await waitForCondition(() => messages.length === 2, 1_000, 'Missing ACTIVATED');
            assert.equal(stream.isActivated, true);
            assert.deepEqual(messages[1], { pingPong: { type: SrpcPingPongType.ACTIVATED } });

            for (const type of [undefined, SrpcPingPongType.UNSPECIFIED, SrpcPingPongType.PING]) {
                for (const reply of [false, true]) {
                    const count: number = messages.length;
                    stream.lastPingAt = 1;
                    socket.send(encodeRawSrpcMessage({ pingPong: type === undefined ? {} : { type }, reply, requestId: 'ignored-heartbeat-id' }));
                    await waitForCondition(() => messages.length === count + 1, 1_000, 'Missing PONG');
                    assert.equal(stream.lastPingAt > 1, true);
                    assert.deepEqual(messages[count], { pingPong: { type: SrpcPingPongType.PONG } });
                }
            }

            for (const type of [SrpcPingPongType.HELLO, SrpcPingPongType.HELLO_ACK, SrpcPingPongType.ACTIVATED, SrpcPingPongType.PONG, 123]) {
                const count: number = messages.length;
                stream.lastPingAt = 1;
                socket.send(encodeRawSrpcMessage({ pingPong: { type }, reply: true }));
                await waitForCondition(() => stream.lastPingAt > 1, 1_000, 'Heartbeat did not update liveness');
                // A round trip confirms that the ignored type was processed without a response.
                socket.send(encodeRawSrpcMessage({ pingPong: { type: SrpcPingPongType.PING } }));
                await waitForCondition(() => messages.length > count, 1_000, 'Missing PONG after ignored heartbeat');
                assert.equal(messages.length, count + 1);
                assert.deepEqual(messages[count], { pingPong: { type: SrpcPingPongType.PONG } });
            }
        } finally {
            release.resolve();
            socket.terminate();
            await harness.close();
        }
    });

    it('answers typed HELLOs and waits for ACTIVATED while PONG only updates liveness', async () => {
        const test = createPingPongClient();
        try {
            await test.receive({ pingPong: { type: SrpcPingPongType.HELLO }, reply: true }, true);
            assert.deepEqual(test.sent, [{ pingPong: { type: SrpcPingPongType.HELLO_ACK } }]);
            assert.equal(test.client.isConnected, false);
            assert.equal(test.client.pingInterval, undefined);
            await test.receive({ pingPong: { type: SrpcPingPongType.HELLO } });
            assert.equal(test.client.isConnected, false);
            assert.deepEqual(test.sent, [{ pingPong: { type: SrpcPingPongType.HELLO_ACK } }, { pingPong: { type: SrpcPingPongType.HELLO_ACK } }]);
            for (const type of [SrpcPingPongType.HELLO_ACK, SrpcPingPongType.PING, SrpcPingPongType.PONG, 123]) {
                test.client.lastPongMs = 1;
                await test.receive({ pingPong: { type }, reply: true });
                assert.equal(test.client.lastPongMs > 1, true);
                assert.equal(test.client.isConnected, false);
                assert.equal(test.sent.length, 2);
            }
            await test.receive({ pingPong: { type: SrpcPingPongType.ACTIVATED }, reply: true });
            assert.equal(test.client.isConnected, true);
            assert.equal(test.connectionCount(), 1);
            assert.equal(test.timeoutClearCount(), 1);
            await test.receive({ pingPong: { type: SrpcPingPongType.ACTIVATED } });
            await test.receive({ pingPong: { type: SrpcPingPongType.PONG } });
            await test.receive({ pingPong: {} });
            assert.equal(test.sent.length, 2);
            await test.receive({ pingPong: { type: SrpcPingPongType.HELLO } });
            assert.deepEqual(test.sent[2], { pingPong: { type: SrpcPingPongType.HELLO_ACK } });
            assert.equal(test.connectionCount(), 1);
        } finally {
            test.client.disconnect();
        }
    });

    it('accepts ACTIVATED without HELLO and does not answer it', async () => {
        for (const firstType of [SrpcPingPongType.ACTIVATED, SrpcPingPongType.HELLO_ACK, SrpcPingPongType.PING, SrpcPingPongType.PONG, 123]) {
            const test = createPingPongClient();
            try {
                await test.receive({ pingPong: { type: firstType } }, true);
                assert.equal(test.client.isConnected, firstType === SrpcPingPongType.ACTIVATED);
                assert.deepEqual(test.sent, []);
                await test.receive({ pingPong: { type: SrpcPingPongType.ACTIVATED } });
                assert.equal(test.client.isConnected, true);
                assert.equal(test.connectionCount(), 1);
                assert.equal(test.timeoutClearCount(), 1);
                assert.deepEqual(test.sent, []);
            } finally {
                test.client.disconnect();
            }
        }
    });

    it('keeps the legacy two-ping sequence for absent and UNSPECIFIED types regardless of reply flags', async () => {
        for (const type of [undefined, SrpcPingPongType.UNSPECIFIED]) {
            for (const reply of [false, true]) {
                const test = createPingPongClient();
                const message = { pingPong: type === undefined ? {} : { type }, reply };
                try {
                    await test.receive(message, true);
                    assert.equal(test.client.isConnected, false);
                    assert.deepEqual(test.sent, [{ pingPong: {} }]);
                    await test.receive(message);
                    assert.equal(test.client.isConnected, true);
                    await test.receive(message);
                    assert.equal(test.connectionCount(), 1);
                    assert.deepEqual(test.sent, [{ pingPong: {} }]);
                } finally {
                    test.client.disconnect();
                }
            }
        }
    });

    it('still performs an untyped handshake if a typed liveness message arrives first', async () => {
        const test = createPingPongClient();
        try {
            await test.receive({ pingPong: { type: SrpcPingPongType.PONG } }, true);
            await test.receive({ pingPong: {} });
            assert.equal(test.client.isConnected, false);
            assert.deepEqual(test.sent, [{ pingPong: {} }]);
            await test.receive({ pingPong: {} });
            assert.equal(test.client.isConnected, true);
            assert.equal(test.sent.length, 1);
        } finally {
            test.client.disconnect();
        }
    });

    it('sends typed client PING keepalives at 55 seconds and keeps the strict 75-second pong timeout', async context => {
        context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 });
        const test = createPingPongClient();
        try {
            await test.receive({ pingPong: { type: SrpcPingPongType.ACTIVATED } }, true);
            context.mock.timers.tick(54_999);
            assert.deepEqual(test.sent, []);
            context.mock.timers.tick(1);
            assert.deepEqual(test.sent, [{ pingPong: { type: SrpcPingPongType.PING } }]);
            context.mock.timers.tick(20_000);
            test.client.doPingPong();
            assert.equal(test.closes.length, 0);
            assert.deepEqual(test.sent[1], { pingPong: { type: SrpcPingPongType.PING } });
            context.mock.timers.tick(1);
            test.client.doPingPong();
            assert.deepEqual(test.closes, [[4003, 'Pong timeout']]);
        } finally {
            test.client.disconnect();
        }
    });

    it('uses a typed PING for an immediate connection check without answering PONG', async () => {
        const test = createPingPongClient();
        try {
            test.client.triggerConnectionCheck();
            assert.deepEqual(test.sent, []);
            await test.receive({ pingPong: { type: SrpcPingPongType.ACTIVATED } }, true);
            test.client.triggerConnectionCheck();
            assert.deepEqual(test.sent, [{ pingPong: { type: SrpcPingPongType.PING } }]);
            await test.receive({ pingPong: { type: SrpcPingPongType.PONG } });
            assert.equal(test.sent.length, 1);
            assert.equal(test.client.isConnected, true);
        } finally {
            test.client.disconnect();
        }
    });

    it('exchanges v5 heartbeats when the server codec omits PingPong.type', async () => {
        const serverCodec = withEnvelopeDefaults(DevConsoleServerMessage);
        const harness = await createHarness({
            clientMessage: withEnvelopeDefaults(DevConsoleClientMessage),
            serverMessage: {
                ...serverCodec,
                encode: (message: DevConsoleServerMessage) => serverCodec.encode(message.pingPong ? { ...message, pingPong: {} } : message)
            }
        });
        const entered = deferred<void>();
        const release = deferred<void>();
        const client = harness.createClient('old-proto-server', {}, secret, undefined, {
            clientMessage: withEnvelopeDefaults(DevConsoleClientMessage),
            serverMessage: withEnvelopeDefaults(DevConsoleServerMessage)
        }) as any;
        harness.server.registerConnectionHandler(() => {
            entered.resolve();
            return release.promise;
        });
        try {
            const connecting = client.connect();
            await Promise.race([entered.promise, connecting]);
            await waitForCondition(() => !!client.awaitingActivation, 1_000, 'Legacy HELLO was not answered');
            assert.equal(client.isConnected, false);
            release.resolve();
            await connecting;
            client.triggerConnectionCheck();
            await waitForCondition(() => client.lastPongMs > Date.now() - 1_000, 1_000, 'Legacy PONG did not refresh liveness');
        } finally {
            release.resolve();
            await harness.close();
        }
    });

    it('supports an old client that decodes empty PingPong and connects on the first server ping', async () => {
        const harness = await createHarness({
            clientMessage: withEnvelopeDefaults(DevConsoleClientMessage),
            serverMessage: withEnvelopeDefaults(DevConsoleServerMessage)
        });
        const messages: ReturnType<typeof LegacyEnvelope.decode>[] = [];
        const socket = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'old-proto-client'));
        socket.on('message', data => {
            const message = LegacyEnvelope.decode(webSocketDataToBuffer(data));
            messages.push(message);
            // Legacy first-ping handshake; subsequent server pings are liveness only.
            if (messages.length === 1) socket.send(LegacyEnvelope.encode({ requestId: '', reply: false, pingPong: {} }).finish());
        });
        try {
            await waitForWebSocketOpen(socket);
            await waitForCondition(() => messages.length >= 2, 1_000, 'Old client did not receive handshake pings');
            const count = messages.length;
            socket.send(LegacyEnvelope.encode({ requestId: '', reply: false, pingPong: {} }).finish());
            // The initial handshake pong can also be in flight after ACTIVATED.
            await waitForCondition(() => messages.length >= count + 1, 1_000, 'Old client did not receive PONG');
            for (const message of messages) {
                assert.deepEqual(message, { requestId: '', reply: false, pingPong: {} });
            }
            assert.equal(harness.server.streamsByClientId.get('old-proto-client')?.isActivated, true);
        } finally {
            socket.terminate();
            await harness.close();
        }
    });

    it('distinguishes notifications from malformed requests and replies, including protobuf envelope defaults', () => {
        assert.equal(isSrpcNotification({ requestId: '', reply: false, uChangedNotification: {} } as ClientMessage), true);
        for (const message of [
            {},
            { uEchoRequest: { message: 'missing id' } },
            { reply: true, uChangedNotification: {} },
            { error: 'failed', uChangedNotification: {} },
            { userError: false, uChangedNotification: {} },
            { requestId: 'unexpected', uChangedNotification: {} },
            { uChangedNotification: {}, uEchoRequest: {} },
            { uChangedNotification: {}, uUnhandledNotification: {} },
            { uChangedNotification: null }
        ]) {
            assert.equal(isSrpcNotification(message as ClientMessage), false);
        }
    });

    it('rejects invalid configured sRPC resource and timer limits', () => {
        const serverOptions = {
            logger: createLogger('SrpcResourceOptionsTest'),
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            wsPath: '/srpc-resource-options'
        };
        for (const name of [
            'maxPendingClientRequests',
            'maxPendingClientRequestBytes',
            'maxInFlightClientRequests',
            'maxInFlightClientRequestBytes',
            'maxBufferedBytes',
            'maxMessageBytes',
            'maxPendingServerRequests',
            'maxPendingServerRequestBytes',
            'maxPendingHandshakes',
            'maxActiveStreams',
            'maxClientIdBytes',
            'maxClientMetadataBytes',
            'maxAuthReplayPrincipals'
        ]) {
            assert.throws(() => new SrpcServer({ ...serverOptions, [name]: 0 }), new RegExp(name));
        }
        assert.throws(() => new SrpcServer({ ...serverOptions, lateReplyTombstoneTtlMs: 0x80000000 }), /lateReplyTombstoneTtlMs/);
        assert.throws(() => new SrpcServer({ ...serverOptions, defaultUnspecifiedProtocolVersion: 4 as never }), /defaultUnspecifiedProtocolVersion/);

        const createClient = (clientOptions: SrpcClientOptions) =>
            new SrpcClient<ClientMessage, ServerMessage>({
                logger: createLogger('SrpcClientResourceOptionsTest'),
                uri: 'ws://127.0.0.1:1/srpc-resource-options',
                clientMessage: JsonMessage,
                serverMessage: JsonMessage,
                clientId: 'resource-options-client',
                ...clientOptions
            });
        for (const name of [
            'maxPendingRequests',
            'maxPendingRequestBytes',
            'maxInFlightServerRequests',
            'maxInFlightServerRequestBytes',
            'maxBufferedBytes',
            'maxMessageBytes'
        ]) {
            assert.throws(() => createClient({ [name]: 0 }), new RegExp(name));
        }
        assert.throws(() => createClient({ lateReplyTombstoneTtlMs: 0x80000000 }), /lateReplyTombstoneTtlMs/);
        assert.throws(() => createClient({ connectTimeoutMs: 0x80000000 }), /connectTimeoutMs/);

        const directTlsClient = createClient({ maxMessageBytes: 4_096, tlsServerName: '  nexus.service.test  ' }) as any;
        assert.deepEqual(directTlsClient.webSocketOptions, { maxPayload: 4_096, servername: 'nexus.service.test' });
        const defaultTlsClient = createClient({}) as any;
        assert.deepEqual(defaultTlsClient.webSocketOptions, { maxPayload: 8 * 1024 * 1024 });
    });

    it('logs sRPC traffic types by default and bodies when requested', () => {
        const entries: unknown[][] = [];
        const logger = {
            info(...messages: unknown[]) {
                entries.push(messages);
            },
            warn() {},
            error() {},
            debug() {}
        };
        const message = { requestId: 'request-id', uEchoRequest: { message: 'hello' } };
        const stream = {
            id: 'stream-id',
            clientId: 'client-id',
            clientStreamId: 'client-stream-id',
            address: '127.0.0.1',
            protocolVersion: 2
        };
        const server = Object.create(SrpcServer.prototype) as any;
        server.logger = logger;
        server.options = { logTraffic: true };
        server.logTraffic(stream, 'inbound', message);
        server.options = { logTraffic: { bodies: true } };
        server.logTraffic(stream, 'outbound', message);

        const client = Object.create(SrpcClient.prototype) as any;
        client.logger = logger;
        client.clientId = 'client-id';
        client.clientOptions = { logTraffic: true };
        client.logTraffic('inbound', message);
        client.clientOptions = { logTraffic: { bodies: true } };
        client.logTraffic('outbound', message);

        assert.deepEqual(entries, [
            ['SRPC traffic', { direction: 'inbound', streamId: 'stream-id', clientId: 'client-id', messageTypes: ['uEchoRequest'] }],
            ['SRPC traffic', { direction: 'outbound', streamId: 'stream-id', clientId: 'client-id', messageTypes: ['uEchoRequest'], body: message }],
            ['SRPC traffic', { direction: 'inbound', clientId: 'client-id', messageTypes: ['uEchoRequest'] }],
            ['SRPC traffic', { direction: 'outbound', clientId: 'client-id', messageTypes: ['uEchoRequest'], body: message }]
        ]);
    });

    for (const peer of ['server', 'client'] as const) {
        it(`omits heartbeat-only traffic on the ${peer} unless explicitly enabled`, () => {
            const heartbeats: ClientMessage[] = [
                { pingPong: {} },
                { pingPong: {}, reply: true },
                { requestId: 'x', reply: true, pingPong: {} },
                {
                    requestId: '',
                    reply: false,
                    error: undefined,
                    userError: undefined,
                    trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 },
                    pingPong: {},
                    byteStreamOperation: undefined,
                    uEchoRequest: undefined,
                    uChangedNotification: undefined
                },
                {
                    requestId: 'x',
                    reply: true,
                    trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 },
                    pingPong: {},
                    error: undefined,
                    userError: undefined,
                    byteStreamOperation: undefined,
                    uEchoRequest: undefined
                }
            ];
            for (const options of [true, {}, { bodies: true }, { pingPong: false }, { bodies: true, pingPong: false }]) {
                const fixture = createTrafficLoggingFixture(peer, options);
                for (const direction of ['inbound', 'outbound'] as const) {
                    for (const heartbeat of heartbeats) fixture.logTraffic(direction, heartbeat);
                }
                assert.deepEqual(fixture.entries, [], `Unexpected ${peer} heartbeat logs with ${JSON.stringify(options)}`);
            }
        });

        it(`logs heartbeat traffic on the ${peer} when pingPong is enabled, with optional bodies`, () => {
            const messages = [{ pingPong: {} }, { pingPong: {}, reply: true }, { requestId: 'x', reply: true, pingPong: {} }];
            for (const bodies of [false, true]) {
                const fixture = createTrafficLoggingFixture(peer, bodies ? { pingPong: true, bodies: true } : { pingPong: true });
                for (const direction of ['inbound', 'outbound'] as const) {
                    for (const message of messages) fixture.logTraffic(direction, message);
                }
                assert.deepEqual(
                    fixture.entries,
                    ['inbound', 'outbound'].flatMap(direction =>
                        messages.map(message => [
                            'SRPC traffic',
                            { direction, ...fixture.identifiers, messageTypes: ['pingPong'], ...(bodies ? { body: message } : {}) }
                        ])
                    )
                );
            }
        });

        it(`preserves other and mixed-envelope traffic logging on the ${peer}`, () => {
            const byteStreamOperation = { streamId: 1, finish: {} };
            const payload = { message: 'hello' };
            const messages: Array<[ClientMessage, string]> = [
                [{ requestId: 'request-id', uEchoRequest: payload }, 'uEchoRequest'],
                [{ requestId: 'request-id', reply: true }, 'reply'],
                [{ requestId: 'request-id', error: 'failed' }, 'error'],
                [{ byteStreamOperation }, 'byteStreamOperation'],
                [{ uChangedNotification: payload }, 'uChangedNotification'],
                [{ pingPong: {}, uEchoRequest: payload }, 'pingPong'],
                [{ requestId: 'x', reply: true, pingPong: {}, uEchoRequest: payload }, 'pingPong'],
                [{ pingPong: {}, byteStreamOperation }, 'pingPong'],
                [{ pingPong: {}, error: 'failed' }, 'pingPong'],
                [{ requestId: 'x', reply: true, pingPong: {}, error: 'failed' }, 'pingPong'],
                [{ pingPong: {}, error: '' }, 'pingPong'],
                [{ pingPong: {}, userError: true }, 'pingPong'],
                [{ pingPong: {}, userError: false }, 'pingPong'],
                [{ requestId: 'x', reply: true, pingPong: {}, userError: false }, 'pingPong']
            ];
            for (const options of [true, { bodies: true }]) {
                const fixture = createTrafficLoggingFixture(peer, options);
                for (const direction of ['inbound', 'outbound'] as const) {
                    for (const [message, messageType] of messages) {
                        fixture.logTraffic(direction, message);
                        assert.deepEqual(fixture.entries.pop(), [
                            'SRPC traffic',
                            {
                                direction,
                                ...fixture.identifiers,
                                messageTypes: [messageType],
                                ...(typeof options === 'object' ? { body: message } : {})
                            }
                        ]);
                    }
                }
            }
        });
    }

    for (const pingPong of [false, true]) {
        it(`preserves heartbeat observation and RPC traffic with heartbeat logging ${pingPong ? 'enabled' : 'disabled'}`, async () => {
            const traffic: Array<{ peer: string; direction: string; messageTypes: string[] }> = [];
            const createTrafficLogger = (peer: string) => ({
                info(message: unknown, data: unknown) {
                    if (message === 'SRPC traffic') traffic.push({ peer, ...(data as { direction: string; messageTypes: string[] }) });
                },
                warn() {},
                error() {},
                debug() {}
            });
            const logTraffic = pingPong ? { pingPong: true } : true;
            const harness = await createHarness({ logger: createTrafficLogger('server'), logTraffic });
            const clientId = 'traffic-logging-client';
            const observedDirections = new Set<string>();
            const unregister = registerSrpcObserver(entry => {
                if (entry.type === 'message' && entry.stream.clientId === clientId && entry.data.pingPong) observedDirections.add(entry.direction);
            });
            const client = harness.createClient(clientId, {}, secret, { logTraffic });
            (client as any).logger = createTrafficLogger('client');
            harness.server.registerMessageHandler('uEcho', (_stream, data) => data);

            try {
                await client.connect();
                assert.deepEqual(await client.invoke('uEcho', { message: 'hello' }), { message: 'hello' });
                assert.deepEqual([...observedDirections].sort(), ['inbound', 'outbound']);
                for (const peer of ['server', 'client']) {
                    for (const direction of ['inbound', 'outbound']) {
                        const entries = traffic.filter(entry => entry.peer === peer && entry.direction === direction);
                        assert.ok(
                            entries.some(entry => entry.messageTypes.some(type => type.startsWith('uEcho'))),
                            `Missing ${peer} ${direction} RPC log`
                        );
                        assert.equal(
                            entries.some(entry => entry.messageTypes.includes('pingPong')),
                            pingPong,
                            `${peer} ${direction} heartbeat logging`
                        );
                    }
                }
            } finally {
                unregister();
                await harness.close();
            }
        });
    }

    it('ignores bounded late replies and rejects unknown UUID replies', async () => {
        const server = Object.create(SrpcServer.prototype) as any;
        const sent: Record<string, unknown>[] = [];
        const closed: [number, string][] = [];
        server.options = { serverMessage: JsonMessage, lateReplyTombstoneTtlMs: 1_000 };
        server.logger = createLogger('SrpcLateReplyTest');
        server.pendingServerRequestBytes = new WeakMap();
        server.lateReplyTombstonesByStream = new WeakMap();

        const stream = {
            $queue: new Map(),
            $ws: {
                readyState: WebSocket.OPEN,
                bufferedAmount: 0,
                close: (code: number, reason: string) => closed.push([code, reason]),
                send: (data: Buffer) => sent.push(JsonMessage.decode(data))
            },
            clientId: 'late-reply-client',
            isActivated: true
        };
        const request = server.invoke(stream as any, 'dNotify', { message: 'late reply' }, 1);
        await assert.rejects(request, error => {
            assert.equal(error instanceof SrpcIndeterminateDeliveryError, true);
            assert.match(String((error as Error & { cause?: unknown }).cause), /Request timeout after 1ms/);
            return true;
        });
        const requestId = sent[0]?.requestId;
        assert.equal(typeof requestId, 'string');

        server.handleStreamDataReceived(stream, { requestId, reply: true, dNotifyResponse: { received: 1 } });
        assert.deepEqual(closed, []);

        // Expire the tombstone explicitly. A real-time short sleep is flaky
        // under the full suite because event-loop load can delay the first
        // "immediate" reply until after the tombstone has already elapsed.
        server.lateReplyTombstonesByStream.get(stream)?.set(requestId, Date.now() - 1);
        server.handleStreamDataReceived(stream, { requestId, reply: true, dNotifyResponse: { received: 1 } });
        assert.deepEqual(closed, [[4000, 'Unknown request ID']]);

        const unknownClosed: [number, string][] = [];
        const unknownStream = {
            $queue: new Map(),
            $ws: {
                readyState: WebSocket.OPEN,
                bufferedAmount: 0,
                close: (code: number, reason: string) => unknownClosed.push([code, reason])
            },
            clientId: 'unknown-reply-client',
            isActivated: true
        };
        server.handleStreamDataReceived(unknownStream, { requestId: randomUUID(), reply: true, dNotifyResponse: { received: 1 } });
        assert.deepEqual(unknownClosed, [[4000, 'Unknown request ID']]);

        server.options = {
            serverMessage: {
                ...JsonMessage,
                encode() {
                    throw new Error('encode failed');
                }
            }
        };
        const sendFailureStream = { $queue: new Map() };
        await assert.rejects(server.invoke(sendFailureStream as any, 'dNotify', { message: 'fail' }), /encode failed/);
        assert.equal(sendFailureStream.$queue.size, 0);

        const client = Object.create(SrpcClient.prototype) as any;
        client.requestQueue = new Map();
        client.requestBytes = new Map();
        client.lateReplyTombstones = new Map();
        client.clientOptions = { lateReplyTombstoneTtlMs: 10 };
        client.clientId = 'late-reply-client';
        client.clientMessage = JsonMessage;
        client.generation = 1;
        const clientSent: Record<string, unknown>[] = [];
        const clientWs = {
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            send: (data: Buffer) => clientSent.push(JsonMessage.decode(data))
        };
        client.ws = clientWs;
        const timedOutRequest = client.invoke('uEcho', { message: 'late reply' }, 1);
        await assert.rejects(timedOutRequest, SrpcIndeterminateDeliveryError);
        const timedOutRequestId = clientSent[0]?.requestId;
        assert.equal(typeof timedOutRequestId, 'string');
        const clientClosed: string[] = [];
        client.closeGenerationWithError = (_ws: unknown, _generation: number, _cause: string, reason: string) => clientClosed.push(reason);
        client.handleReply(clientWs, 1, timedOutRequestId, {
            requestId: timedOutRequestId,
            reply: true
        });
        assert.deepEqual(clientClosed, []);

        const unknownClientRequestId = randomUUID();
        client.handleReply(clientWs, 1, unknownClientRequestId, { requestId: unknownClientRequestId, reply: true });
        assert.deepEqual(clientClosed, ['Unknown request ID']);

        client.lateReplyTombstones.set(timedOutRequestId, Date.now() - 1);
        client.handleReply(clientWs, 1, timedOutRequestId, { requestId: timedOutRequestId, reply: true });
        assert.deepEqual(clientClosed, ['Unknown request ID', 'Unknown request ID']);
    });

    it('bounds pending server RPC count and encoded bytes and recovers after settlement', async () => {
        const server = Object.create(SrpcServer.prototype) as any;
        server.options = {
            serverMessage: JsonMessage,
            maxPendingServerRequests: 1,
            maxPendingServerRequestBytes: 512
        };
        server.pendingServerRequestBytes = new WeakMap();
        const sent: Record<string, unknown>[] = [];
        const stream = {
            clientId: 'server-pressure-client',
            $queue: new Map(),
            $ws: {
                readyState: WebSocket.OPEN,
                bufferedAmount: 0,
                close() {},
                send: (data: Buffer) => sent.push(JsonMessage.decode(data))
            }
        };

        const first = server.invoke(stream, 'dNotify', { message: 'first' }, 1_000);
        await assert.rejects(server.invoke(stream, 'dNotify', { message: 'second' }, 1_000), /Too many pending server SRPC requests/);
        const firstRequestId = sent[0].requestId as string;
        const firstQueueItem = stream.$queue.get(firstRequestId);
        stream.$queue.delete(firstRequestId);
        firstQueueItem.resolve({ dNotifyResponse: { received: 1 } });
        assert.deepEqual(await first, { received: 1 });
        assert.equal(server.pendingServerRequestBytes.get(stream), undefined);

        server.options.maxPendingServerRequestBytes = 16;
        await assert.rejects(server.invoke(stream, 'dNotify', { message: 'too large' }, 1_000), /Too many pending server SRPC request bytes/);
        assert.equal(stream.$queue.size, 0);

        server.options.maxPendingServerRequestBytes = 512;
        const recovered = server.invoke(stream, 'dNotify', { message: 'recovered' }, 1_000);
        const recoveredMessage = sent.at(-1)!;
        const recoveredRequestId = recoveredMessage.requestId as string;
        const recoveredQueueItem = stream.$queue.get(recoveredRequestId);
        stream.$queue.delete(recoveredRequestId);
        recoveredQueueItem.resolve({ dNotifyResponse: { received: 2 } });
        assert.deepEqual(await recovered, { received: 2 });
        assert.equal(server.pendingServerRequestBytes.get(stream), undefined);
    });

    it('encodes a client invocation once and sends the exact retained bytes', async () => {
        const client = Object.create(SrpcClient.prototype) as any;
        const sent: Buffer[] = [];
        let encodeCalls = 0;
        client.logger = createLogger('SrpcEncodeOnceTest');
        client.clientId = 'encode-once-client';
        client.clientOptions = {
            maxPendingRequestBytes: 32,
            maxMessageBytes: 64,
            maxBufferedBytes: 64
        };
        client.clientMessage = {
            encode() {
                encodeCalls++;
                return { finish: () => Buffer.alloc(32, encodeCalls) };
            },
            decode: JsonMessage.decode
        };
        client.requestQueue = new Map();
        client.requestBytes = new Map();
        client.generation = 1;
        client.ws = {
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            close() {},
            send: (data: Buffer) => sent.push(Buffer.from(data))
        };

        const response = client.invoke('uEcho', { message: 'stateful' }, 1_000);
        assert.equal(encodeCalls, 1);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].byteLength, 32);
        assert.equal(sent[0][0], 1);
        assert.equal(client.requestBytes.values().next().value, 32);

        const requestId = client.requestQueue.keys().next().value as string;
        client.handleReply(client.ws, 1, requestId, {
            requestId,
            reply: true,
            uEchoResponse: { message: 'ok' }
        });
        assert.deepEqual(await response, { message: 'ok' });
        assert.equal(client.requestBytes.size, 0);
    });

    it('accounts raw client inbound frame bytes before dispatch', async () => {
        const client = Object.create(SrpcClient.prototype) as any;
        const closed: string[] = [];
        const ws = {
            close: (_code: number, reason: string) => closed.push(reason)
        };
        client.logger = createLogger('SrpcRawFrameBytesTest');
        client.clientOptions = {
            maxMessageBytes: 128,
            maxInFlightServerRequestBytes: 16
        };
        client.serverMessage = {
            encode: JsonMessage.encode,
            decode: () => ({
                requestId: randomUUID(),
                dNotifyRequest: { message: 'compact decoded request' }
            })
        };
        client.ws = ws;
        client.generation = 1;
        client.isConnected = true;
        client.handlerPressureByGeneration = new Map();

        await client.handleMessage(ws, 1, Buffer.alloc(32));
        assert.deepEqual(closed, ['Too many in-flight server requests']);
    });

    it('bounds pending, in-flight, and outgoing client RPC pressure per stream', async () => {
        const closed: string[] = [];
        const server = Object.create(SrpcServer.prototype) as any;
        server.options = {
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            maxPendingClientRequests: 2,
            maxInFlightClientRequests: 1,
            maxBufferedBytes: 16
        };
        server.streamMessageHandlers = new Map();
        server.pendingClientRequests = new WeakMap();
        server.pendingClientRequestBytes = new WeakMap();
        server.inFlightClientRequests = new WeakMap();
        server.inFlightClientRequestBytes = new WeakMap();
        server.blockedClientRequests = new WeakSet();
        const pendingStream = {
            isActivated: false,
            $queue: new Map(),
            $ws: { close: (_code: number, reason: string) => closed.push(reason) }
        };

        server.handleStreamDataReceived(pendingStream, { requestId: 'one', uEchoRequest: { message: 'one' } });
        server.handleStreamDataReceived(pendingStream, { requestId: 'two', uEchoRequest: { message: 'two' } });
        server.handleStreamDataReceived(pendingStream, { requestId: 'three', uEchoRequest: { message: 'three' } });
        assert.equal(server.pendingClientRequests.get(pendingStream), undefined);
        assert.equal(server.pendingClientRequestBytes.get(pendingStream), undefined);
        assert.deepEqual(closed, ['Too many pending client requests']);

        const handler = deferred<{ message: string }>();
        server.streamMessageHandlers.set('uEchoRequest', { resultType: 'uEchoResponse', handler: async () => handler.promise });
        server.writeToStream = () => true;
        const activeStream = {
            isActivated: true,
            $queue: new Map(),
            $ws: { close: (_code: number, reason: string) => closed.push(reason) }
        };
        server.handleStreamDataReceived(activeStream, { requestId: 'one', uEchoRequest: { message: 'one' } });
        server.handleStreamDataReceived(activeStream, { requestId: 'two', uEchoRequest: { message: 'two' } });
        assert.deepEqual(closed, ['Too many pending client requests', 'Too many in-flight client requests']);
        handler.resolve({ message: 'done' });
        await delay(0);
        assert.equal(server.inFlightClientRequests.get(activeStream), undefined);

        const writes: Buffer[] = [];
        const bufferedStream = {
            $ws: {
                readyState: WebSocket.OPEN,
                bufferedAmount: 16,
                close: (_code: number, reason: string) => closed.push(reason),
                send: (data: Buffer) => writes.push(data)
            }
        };
        assert.equal(
            (SrpcServer.prototype as any).writeToStream.call(server, bufferedStream, { dNotifyRequest: { message: 'backpressure' } }),
            false
        );
        assert.equal(writes.length, 0);
        assert.equal(closed.at(-1), 'sRPC stream outgoing buffer limit exceeded');
    });

    it('bounds retained pending and in-flight request bytes per stream', async () => {
        const closed: string[] = [];
        const server = Object.create(SrpcServer.prototype) as any;
        server.options = {
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            maxPendingClientRequests: 8,
            maxPendingClientRequestBytes: 32,
            maxInFlightClientRequests: 8,
            maxInFlightClientRequestBytes: 32
        };
        server.streamMessageHandlers = new Map();
        server.pendingClientRequests = new WeakMap();
        server.pendingClientRequestBytes = new WeakMap();
        server.inFlightClientRequests = new WeakMap();
        server.inFlightClientRequestBytes = new WeakMap();
        server.blockedClientRequests = new WeakSet();
        const pendingStream = { isActivated: false, $queue: new Map(), $ws: { close: (_code: number, reason: string) => closed.push(reason) } };
        server.handleStreamDataReceived(pendingStream, { requestId: 'one', uEchoRequest: { message: 'x'.repeat(64) } });
        assert.equal(closed.at(-1), 'Too many pending client request bytes');

        const handler = deferred<{ message: string }>();
        server.streamMessageHandlers.set('uEchoRequest', { resultType: 'uEchoResponse', handler: async () => handler.promise });
        server.writeToStream = () => true;
        const activeStream = { isActivated: true, $queue: new Map(), $ws: { close: (_code: number, reason: string) => closed.push(reason) } };
        server.handleStreamDataReceived(activeStream, { requestId: 'one', uEchoRequest: { message: 'x'.repeat(64) } });
        assert.equal(closed.at(-1), 'Too many in-flight client request bytes');
        assert.equal(server.inFlightClientRequestBytes.get(activeStream), undefined);
    });

    it('revokes server dispatch synchronously before protocol and backpressure closes', async () => {
        const server = Object.create(SrpcServer.prototype) as any;
        server.logger = createLogger('SrpcServerRevocationTest');
        server.options = {
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            maxPendingClientRequests: 8,
            maxPendingClientRequestBytes: 512,
            maxInFlightClientRequests: 8,
            maxInFlightClientRequestBytes: 512,
            maxBufferedBytes: 64
        };
        server.streamDisconnectionHandlers = new Set();
        server.streamMessageHandlers = new Map();
        server.blockedClientRequests = new WeakSet();
        server.pendingClientRequests = new WeakMap();
        server.pendingClientRequestBytes = new WeakMap();
        server.inFlightClientRequests = new WeakMap();
        server.inFlightClientRequestBytes = new WeakMap();
        server.pendingServerRequestBytes = new WeakMap();
        server.backpressuredByteStreams = new WeakMap();
        server.backpressuredByteStreamBytes = new WeakMap();
        server.initialPongWaiters = new WeakMap();
        server.publishedStreams = new WeakSet();
        server.streamsById = new Map();
        server.streamsByClientId = new Map();
        server.pendingStreamsByClientId = new Map();

        let streamSequence = 0;
        const makeStream = (active = true, bufferedAmount = 0) => {
            const closes: Array<[number, string]> = [];
            const sends: Buffer[] = [];
            let sendCallback: ((error?: Error) => void) | undefined;
            const clientId = `revocation-${++streamSequence}`;
            const ws = {
                readyState: WebSocket.OPEN,
                bufferedAmount,
                close: (code: number, reason: string) => closes.push([code, reason]),
                send: (data: Buffer, callback?: (error?: Error) => void) => {
                    sends.push(Buffer.from(data));
                    sendCallback = callback;
                },
                on() {}
            };
            const stream = {
                id: `stream-${streamSequence}`,
                clientId,
                clientStreamId: `client-stream-${streamSequence}`,
                lastPingAt: Date.now(),
                isActivated: active,
                $queue: new Map(),
                $ws: ws
            };
            server.streamsById.set(stream.id, stream);
            if (active) {
                server.streamsByClientId.set(clientId, stream);
                server.publishedStreams.add(stream);
            } else {
                server.pendingStreamsByClientId.set(clientId, stream);
                server.blockedClientRequests.add(stream);
            }
            return { stream, ws, closes, sends, takeSendCallback: () => sendCallback };
        };
        const makeActualStream = (clientId: string) => {
            const closes: Array<[number, string]> = [];
            const ws = {
                readyState: WebSocket.OPEN,
                bufferedAmount: 0,
                close: (code: number, reason: string) => closes.push([code, reason]),
                send() {},
                on() {},
                off() {}
            };
            const stream = server.createStream(ws, {
                clientStreamId: `${clientId}-transport`,
                clientId,
                appVersion: 'test',
                configureTs: Date.now(),
                protocolVersion: 2,
                capabilities: new Set(),
                supersede: false,
                address: '127.0.0.1',
                meta: {}
            });
            stream.isActivated = true;
            server.streamsById.set(stream.id, stream);
            server.streamsByClientId.set(clientId, stream);
            server.publishedStreams.add(stream);
            return { stream, ws, closes };
        };

        let disconnects = 0;
        server.registerDisconnectHandler(() => {
            disconnects++;
        });
        let handlerCalls = 0;
        server.registerMessageHandler('uEcho', () => {
            handlerCalls++;
            return { message: 'handled' };
        });

        const decoded = makeStream();
        server.handleWsMessage(decoded.stream, Buffer.from('{'));
        server.handleWsMessage(decoded.stream, encodeRawSrpcMessage({ requestId: 'valid-after-invalid', uEchoRequest: { message: 'must-not-run' } }));
        assert.equal(handlerCalls, 0);
        assert.deepEqual(decoded.closes, [[4000, 'Invalid message format']]);
        assert.equal(decoded.stream.lastPingAt, -1);
        assert.equal(server.streamsById.has(decoded.stream.id), false);
        assert.equal(server.streamsByClientId.has(decoded.stream.clientId), false);
        assert.equal(disconnects, 1);

        let byteStreamOperations = 0;
        server.handleByteSubstreamOperation = () => {
            byteStreamOperations++;
        };
        server.handleStreamDataReceived(decoded.stream, {
            byteStreamOperation: { streamId: 2, write: { chunk: Buffer.from('buffered') } }
        });
        assert.equal(byteStreamOperations, 0);
        server.handleStreamDisconnected(decoded.stream, 4000);
        assert.equal(disconnects, 1);

        const pending = makeStream(false);
        server.handleStreamDataReceived(pending.stream, {
            requestId: 'pending',
            uEchoRequest: { message: 'pending' }
        });
        assert.equal(server.pendingClientRequests.get(pending.stream)?.length, 1);
        server.handleStreamDataReceived(pending.stream, {});
        assert.equal(server.pendingClientRequests.get(pending.stream), undefined);
        assert.equal(server.pendingClientRequestBytes.get(pending.stream), undefined);
        assert.equal(server.blockedClientRequests.has(pending.stream), false);

        const handlerRelease = deferred<{ message: string }>();
        server.streamMessageHandlers.set('uEchoRequest', {
            resultType: 'uEchoResponse',
            handler: () => handlerRelease.promise
        });
        const completing = makeStream();
        let queuedRejects = 0;
        completing.stream.$queue.set('outgoing-request', {
            exp: Date.now() + 1_000,
            resolve() {},
            reject() {
                queuedRejects++;
            }
        });
        server.pendingServerRequestBytes.set(completing.stream, 32);
        server.backpressuredByteStreams.set(completing.stream, new Set([2]));
        server.backpressuredByteStreamBytes.set(completing.stream, new Map([[2, 32]]));
        server.handleStreamDataReceived(completing.stream, {
            requestId: 'held-handler',
            uEchoRequest: { message: 'held' }
        });
        const queuedWrite = server.writeToStreamAsync(completing.stream, { pingPong: {} });
        server.handleStreamDataReceived(completing.stream, {});
        assert.equal(queuedRejects, 1);
        assert.equal(completing.stream.$queue.size, 0);
        assert.equal(server.inFlightClientRequests.get(completing.stream), undefined);
        assert.equal(server.inFlightClientRequestBytes.get(completing.stream), undefined);
        assert.equal(server.pendingServerRequestBytes.get(completing.stream), undefined);
        assert.equal(server.backpressuredByteStreams.get(completing.stream), undefined);
        assert.equal(server.backpressuredByteStreamBytes.get(completing.stream), undefined);
        handlerRelease.resolve({ message: 'late response' });
        await delay(0);
        assert.equal(completing.sends.length, 1);
        completing.takeSendCallback()?.();
        await assert.rejects(queuedWrite, /stream revoked/);
        assert.equal(completing.sends.length, 1);

        const delayedSurface = makeActualStream('delayed-server-surface');
        const enteredDelayedHandler = deferred<void>();
        const releaseDelayedHandler = deferred<void>();
        let staleByteStreamError: Error | undefined;
        server.streamMessageHandlers.set('uEchoRequest', {
            resultType: 'uEchoResponse',
            handler: async () => {
                enteredDelayedHandler.resolve();
                await releaseDelayedHandler.promise;
                try {
                    SrpcByteStream.createSender(delayedSurface.stream);
                } catch (error) {
                    staleByteStreamError = error as Error;
                }
                return { message: 'late' };
            }
        });
        server.handleStreamDataReceived(delayedSurface.stream, {
            requestId: 'delayed-byte-stream-handler',
            uEchoRequest: { message: 'held' }
        });
        await enteredDelayedHandler.promise;
        assert.equal(delayedSurface.stream.connected, true);
        server.handleStreamDataReceived(delayedSurface.stream, {});
        assert.equal(delayedSurface.stream.connected, false);
        releaseDelayedHandler.resolve();
        await delay(0);
        assert.match(staleByteStreamError?.message ?? '', /generation is revoked/);

        const unknownReply = makeStream();
        server.handleStreamDataReceived(unknownReply.stream, {
            requestId: 'not-an-srpc-id',
            reply: true
        });
        assert.deepEqual(unknownReply.closes, [[4000, 'Unknown request ID']]);
        assert.equal(unknownReply.stream.lastPingAt, -1);

        const outgoingPressure = makeStream(true, 64);
        assert.equal(server.writeToStream(outgoingPressure.stream, { pingPong: {} }), false);
        assert.deepEqual(outgoingPressure.closes, [[4000, 'sRPC stream outgoing buffer limit exceeded']]);
        assert.equal(outgoingPressure.stream.lastPingAt, -1);
        assert.equal(server.streamsByClientId.has(outgoingPressure.stream.clientId), false);

        server.options.maxMessageBytes = 32;
        server.options.maxBufferedBytes = 1_024;
        const oversizedSync = makeStream();
        assert.equal(server.writeToStream(oversizedSync.stream, { uEchoResponse: { message: 'x'.repeat(128) } }), false);
        assert.deepEqual(oversizedSync.closes, [[4000, 'sRPC stream outgoing message limit exceeded']]);

        const oversizedAsync = makeStream();
        await assert.rejects(
            server.writeToStreamAsync(oversizedAsync.stream, {
                byteStreamOperation: { streamId: 2, write: { chunk: Buffer.alloc(128) } }
            }),
            SrpcBackpressureError
        );
        assert.deepEqual(oversizedAsync.closes, [[4000, 'sRPC stream outgoing message limit exceeded']]);

        server.streamMessageHandlers.set('uEchoRequest', {
            resultType: 'uEchoResponse',
            handler: () => ({ message: 'x'.repeat(128) })
        });
        const oversizedHandler = makeStream();
        server.handleStreamDataReceived(oversizedHandler.stream, {
            requestId: 'oversized-handler-response',
            uEchoRequest: { message: 'small' }
        });
        await delay(0);
        assert.deepEqual(oversizedHandler.closes, [[4000, 'sRPC stream outgoing message limit exceeded']]);

        server.options.maxMessageBytes = 512;
        const callbackFailure = makeStream();
        const failedWrite = server.writeToStreamAsync(callbackFailure.stream, { pingPong: {} });
        callbackFailure.takeSendCallback()?.(new Error('async send failed'));
        await assert.rejects(failedWrite, /async send failed/);
        assert.deepEqual(callbackFailure.closes, [[4000, 'Failed to send response']]);
        assert.equal(callbackFailure.stream.lastPingAt, -1);

        const syncSendFailure = makeStream();
        syncSendFailure.ws.send = () => {
            throw new Error('sync server send failed');
        };
        assert.equal(server.writeToStream(syncSendFailure.stream, { pingPong: {} }), false);
        assert.deepEqual(syncSendFailure.closes, [[4000, 'Failed to send response']]);
        assert.equal(syncSendFailure.stream.lastPingAt, -1);
        const disconnectsAfterSyncFailure = disconnects;
        server.handleStreamDisconnected(syncSendFailure.stream, 4000);
        assert.equal(disconnects, disconnectsAfterSyncFailure);

        const asyncThrowFailure = makeStream();
        asyncThrowFailure.ws.send = () => {
            throw new Error('async server send throw');
        };
        await assert.rejects(server.writeToStreamAsync(asyncThrowFailure.stream, { pingPong: {} }), /async server send throw/);
        assert.deepEqual(asyncThrowFailure.closes, [[4000, 'Failed to send response']]);
        assert.equal(asyncThrowFailure.stream.lastPingAt, -1);

        const graceful = makeActualStream('graceful-reason');
        await graceful.stream.close('requested graceful reason');
        assert.deepEqual(graceful.closes, [[1000, 'requested graceful reason']]);
        assert.equal(graceful.stream.connected, false);
    });

    it('revokes client generations synchronously before protocol and backpressure closes', async () => {
        const makeClient = (bufferedAmount = 0) => {
            const client = new SrpcClient<ClientMessage, ServerMessage>(
                createLogger('SrpcClientRevocationTest'),
                'ws://127.0.0.1/srpc',
                JsonMessage,
                JsonMessage,
                'client-revocation',
                {},
                secret,
                {
                    enableReconnect: false,
                    maxBufferedBytes: 1_024,
                    maxMessageBytes: 512,
                    maxInFlightServerRequests: 8,
                    maxInFlightServerRequestBytes: 512
                }
            ) as any;
            const closes: Array<[number, string]> = [];
            const sends: Buffer[] = [];
            let sendCallback: ((error?: Error) => void) | undefined;
            const ws = {
                readyState: WebSocket.OPEN,
                bufferedAmount,
                close: (code: number, reason: string) => closes.push([code, reason]),
                send: (data: Buffer, callback?: (error?: Error) => void) => {
                    sends.push(Buffer.from(data));
                    sendCallback = callback;
                },
                on() {}
            };
            client.ws = ws;
            client.generation = 1;
            client.isConnected = true;
            client.intentionalDisconnect = false;
            return { client, ws, closes, sends, takeSendCallback: () => sendCallback };
        };
        const encodeServer = (message: ServerMessage) => encodeRawSrpcMessage(message);

        for (const failure of ['throw', 'backpressure'] as const) {
            const handshake = makeClient(failure === 'backpressure' ? 1_024 : 0);
            handshake.client.isConnected = false;
            let connectionRejects = 0;
            let messageListeners = 0;
            let staleHandlerCalls = 0;
            handshake.client.connectReject = () => {
                connectionRejects++;
            };
            handshake.client.registerMessageHandler('dNotify', () => {
                staleHandlerCalls++;
                return { received: 1 };
            });
            handshake.ws.on = () => {
                messageListeners++;
            };
            if (failure === 'throw') {
                handshake.ws.send = () => {
                    throw new Error('handshake pong send failed');
                };
            }

            handshake.client.handleInitialHandshake(handshake.ws, 1, encodeServer({ pingPong: {} }), () => {});
            assert.equal(handshake.client.ws, undefined);
            assert.equal(handshake.client.awaitingActivation, undefined);
            assert.equal(messageListeners, 0);
            assert.equal(connectionRejects, 1);
            assert.equal(handshake.client.reconnectionTimeout, undefined);
            assert.deepEqual(handshake.closes, [
                [4000, failure === 'throw' ? 'Failed to send SRPC message' : 'sRPC stream outgoing buffer limit exceeded']
            ]);

            await handshake.client.handleMessage(
                handshake.ws,
                1,
                encodeServer({ requestId: 'stale-handshake-request', dNotifyRequest: { message: 'must-not-run' } })
            );
            assert.equal(staleHandlerCalls, 0);
            handshake.client.handleClose(handshake.ws, 1, 4000, Buffer.alloc(0), () => {});
            assert.equal(connectionRejects, 1);
        }

        const intentional = makeClient();
        intentional.client.enableReconnect = true;
        let intentionalDisconnects = 0;
        let delayedHandlerCalls = 0;
        intentional.client.registerDisconnectHandler(() => {
            intentionalDisconnects++;
        });
        intentional.client.registerMessageHandler('dNotify', () => {
            delayedHandlerCalls++;
            return { received: 1 };
        });
        const intentionalByteStream = intentional.client.createByteStream(1);
        intentional.client.currentByteStream = intentionalByteStream;
        intentional.client.byteStreamsByGeneration.set(1, intentionalByteStream);
        SrpcByteStream.init({ byteStream: intentionalByteStream }, { startId: 1, step: 2 });
        const revokedReceiver = SrpcByteStream.createReceiver(intentional.client, 2);
        revokedReceiver.on('error', () => {});
        const pendingAtDisconnect = intentional.client.invoke('uEcho', { message: 'pending' }, 1_000);
        intentional.client.disconnect();
        await assert.rejects(pendingAtDisconnect, SrpcStreamDisconnectedError);
        assert.equal(intentional.client.ws, undefined);
        assert.equal(intentional.client.isConnected, false);
        assert.equal(intentional.client.enableReconnect, false);
        assert.equal(intentional.client.reconnectionTimeout, undefined);
        assert.equal(intentionalDisconnects, 1);
        assert.deepEqual(intentional.closes, [[1000, 'Client disconnect']]);
        assert.equal(revokedReceiver.destroyed, true);
        assert.throws(() => SrpcByteStream.createReceiver(intentional.client, 4), /stale handler generation/);
        await intentional.client.handleMessage(
            intentional.ws,
            1,
            encodeServer({ requestId: 'delayed-after-disconnect', dNotifyRequest: { message: 'must-not-run' } })
        );
        intentional.client.handleClose(intentional.ws, 1, 1000, Buffer.alloc(0), () => {});
        assert.equal(delayedHandlerCalls, 0);
        assert.equal(intentionalDisconnects, 1);

        const decoded = makeClient();
        let disconnects = 0;
        let handlerCalls = 0;
        let byteStreamOperations = 0;
        decoded.client.registerDisconnectHandler(() => {
            disconnects++;
        });
        decoded.client.registerMessageHandler('dNotify', () => {
            handlerCalls++;
            return { received: 1 };
        });
        decoded.client.handleByteStreamOperation = () => {
            byteStreamOperations++;
        };
        decoded.client.handlerPressureByGeneration.set(1, { requests: 1, bytes: 32 });
        decoded.client.byteStreamsByGeneration.set(1, {});
        decoded.client.byteStreamPressureByGeneration.set(1, {
            backpressured: new Set([2]),
            bufferedBytes: new Map([[2, 32]])
        });
        const pendingRequest = decoded.client.invoke('uEcho', { message: 'pending' }, 1_000);
        const invalid = decoded.client.handleMessage(decoded.ws, 1, Buffer.from('{'));
        const validAfterInvalid = decoded.client.handleMessage(
            decoded.ws,
            1,
            encodeServer({ requestId: 'valid-after-invalid', dNotifyRequest: { message: 'must-not-run' } })
        );
        await Promise.all([invalid, validAfterInvalid]);
        await assert.rejects(pendingRequest, SrpcStreamDisconnectedError);
        assert.equal(handlerCalls, 0);
        assert.deepEqual(decoded.closes, [[4000, 'Invalid message format']]);
        assert.equal(decoded.client.ws, undefined);
        assert.equal(decoded.client.isConnected, false);
        assert.equal(decoded.client.requestQueue.size, 0);
        assert.equal(decoded.client.requestBytes.size, 0);
        assert.equal(decoded.client.handlerPressureByGeneration.has(1), false);
        assert.equal(decoded.client.byteStreamsByGeneration.has(1), false);
        assert.equal(decoded.client.byteStreamPressureByGeneration.has(1), false);
        assert.equal(disconnects, 1);

        await decoded.client.handleMessage(
            decoded.ws,
            1,
            encodeServer({ byteStreamOperation: { streamId: 2, write: { chunk: Buffer.from('buffered') } } })
        );
        assert.equal(byteStreamOperations, 0);
        decoded.client.handleClose(decoded.ws, 1, 4000, Buffer.alloc(0), () => {});
        assert.equal(disconnects, 1);

        const completion = makeClient();
        const handlerRelease = deferred<{ received: number }>();
        let enteredHandler = 0;
        completion.client.registerMessageHandler('dNotify', () => {
            enteredHandler++;
            return handlerRelease.promise;
        });
        const queuedWrite = completion.client.writeMessageAsync({ pingPong: {} }, 1);
        const handling = completion.client.handleMessage(
            completion.ws,
            1,
            encodeServer({ requestId: 'held-handler', dNotifyRequest: { message: 'held' } })
        );
        assert.equal(enteredHandler, 1);
        await completion.client.handleMessage(completion.ws, 1, encodeServer({}));
        handlerRelease.resolve({ received: 1 });
        await handling;
        assert.equal(completion.sends.length, 1);
        completion.takeSendCallback()?.();
        await assert.rejects(queuedWrite, /generation revoked/);
        assert.equal(completion.sends.length, 1);
        assert.equal(completion.client.handlerPressureByGeneration.has(1), false);

        const unknownReply = makeClient();
        await unknownReply.client.handleMessage(unknownReply.ws, 1, encodeServer({ requestId: 'not-an-srpc-id', reply: true }));
        assert.deepEqual(unknownReply.closes, [[4000, 'Unknown request ID']]);
        assert.equal(unknownReply.client.ws, undefined);

        const outgoingPressure = makeClient(1_024);
        assert.equal(outgoingPressure.client.writeMessage({ pingPong: {} }, 1), false);
        assert.deepEqual(outgoingPressure.closes, [[4000, 'sRPC stream outgoing buffer limit exceeded']]);
        assert.equal(outgoingPressure.client.ws, undefined);
        assert.equal(outgoingPressure.client.isConnected, false);

        const syncSendFailure = makeClient();
        syncSendFailure.ws.send = () => {
            throw new Error('sync send failed');
        };
        assert.equal(syncSendFailure.client.writeMessage({ pingPong: {} }, 1), false);
        assert.deepEqual(syncSendFailure.closes, [[4000, 'Failed to send SRPC message']]);
        assert.equal(syncSendFailure.client.ws, undefined);

        const callbackSendFailure = makeClient();
        let callbackDisconnects = 0;
        callbackSendFailure.client.registerDisconnectHandler(() => {
            callbackDisconnects++;
        });
        const callbackWrite = callbackSendFailure.client.writeMessageAsync({ pingPong: {} }, 1);
        callbackSendFailure.takeSendCallback()?.(new Error('async callback send failed'));
        await assert.rejects(callbackWrite, /async callback send failed/);
        assert.deepEqual(callbackSendFailure.closes, [[4000, 'Failed to send SRPC message']]);
        assert.equal(callbackSendFailure.client.ws, undefined);
        assert.equal(callbackDisconnects, 1);
        callbackSendFailure.client.handleClose(callbackSendFailure.ws, 1, 4000, Buffer.alloc(0), () => {});
        assert.equal(callbackDisconnects, 1);

        const asyncThrowFailure = makeClient();
        asyncThrowFailure.ws.send = () => {
            throw new Error('async send throw');
        };
        await assert.rejects(asyncThrowFailure.client.writeMessageAsync({ pingPong: {} }, 1), /async send throw/);
        assert.deepEqual(asyncThrowFailure.closes, [[4000, 'Failed to send SRPC message']]);
        assert.equal(asyncThrowFailure.client.ws, undefined);

        const pongTimeout = makeClient();
        pongTimeout.client.lastPongMs = 0;
        pongTimeout.client.doPingPong();
        assert.deepEqual(pongTimeout.closes, [[4003, 'Pong timeout']]);
        assert.equal(pongTimeout.client.ws, undefined);
    });

    it('preserves the exact presence and text of client byte-stream destroy reasons', async () => {
        const client = new SrpcClient<ClientMessage, ServerMessage>(
            createLogger('SrpcClientDestroyReasonTest'),
            'ws://127.0.0.1/srpc',
            JsonMessage,
            JsonMessage,
            'destroy-reason-client',
            {},
            secret,
            { enableReconnect: false }
        ) as any;
        const messages: any[] = [];
        client.writeMessage = (message: unknown) => {
            messages.push(message);
            return true;
        };
        const transport = client.createByteStream(1);
        await transport.destroy(1);
        await transport.destroy(3, '');
        await transport.destroy(5, new Error(''));
        assert.deepEqual(
            messages.map(message => message.byteStreamOperation.destroy.error),
            [undefined, '', '']
        );
    });

    it('connects with HMAC auth and invokes in both directions', async () => {
        const harness = await createHarness();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        harness.server.registerMessageHandler('uEcho', (_stream, data) => ({
            message: `Echo: ${data.message}`
        }));
        harness.server.registerMessageHandler('uComplex', (_stream, data) => ({
            result: `Processed: ${data.stringField}, ${data.intField}, ${data.boolField}`,
            count: data.arrayField.length + Object.keys(data.mapField).length
        }));

        const client = harness.createClient('client-1', { tenant: 'alpha' });
        client.registerMessageHandler('dNotify', data => ({ received: data.message.length }));
        client.registerMessageHandler('dCompute', data => ({
            result: data.operation === 'square' ? data.number * data.number : data.number * 2
        }));

        try {
            await client.connect();
            const stream = await connected.promise;

            assert.equal(client.isConnected, true);
            assert.equal(stream.clientId, 'client-1');
            assert.equal(stream.capabilities?.has('sender-announcements'), true);
            assert.deepEqual(stream.meta, { tenant: 'alpha' });
            await waitForCondition(() => stream.isActivated, 1_000, 'SRPC stream was not activated after connection handlers');
            assert.equal(await harness.server.resolveClient('client-1'), stream);
            assert.deepEqual(await harness.server.listClients(), [stream]);
            assert.equal(await harness.server.updateClientMetadata(stream, { region: 'test' }), true);
            assert.deepEqual(stream.meta, { tenant: 'alpha', region: 'test' });

            const broadcasts: string[] = [];
            harness.server.registerBroadcastHandler('refresh', (data: { key: string }) => {
                broadcasts.push(data.key);
            });
            await harness.server.broadcast('refresh', { key: 'local' });
            assert.deepEqual(broadcasts, ['local']);

            const echo = await client.invoke('uEcho', { message: 'hello' });
            assert.deepEqual(echo, { message: 'Echo: hello' });

            const complex = await client.invoke('uComplex', {
                stringField: 'test',
                intField: 42,
                boolField: true,
                arrayField: ['a', 'b', 'c'],
                mapField: { left: 'right', up: 'down' }
            });
            assert.deepEqual(complex, {
                result: 'Processed: test, 42, true',
                count: 5
            });

            const concurrent = await Promise.all(Array.from({ length: 10 }, (_, i) => client.invoke('uEcho', { message: `Message ${i}` })));
            assert.deepEqual(
                concurrent.map(response => response.message),
                Array.from({ length: 10 }, (_, i) => `Echo: Message ${i}`)
            );

            const notified = await harness.server.invoke(stream, 'dNotify', {
                message: 'server-to-client'
            });
            assert.deepEqual(notified, { received: 'server-to-client'.length });

            const computed = await harness.server.invoke(stream, 'dCompute', {
                number: 5,
                operation: 'square'
            });
            assert.deepEqual(computed, { result: 25 });
        } finally {
            await harness.close();
        }
    });

    it('sends notifications in both directions without replies or pending requests', async () => {
        const harness = await createHarness();
        const serverReceived = deferred<string>();
        const clientReceived = deferred<string>();
        const release = deferred<void>();
        const messages: SrpcObservation[] = [];
        const unregister = registerSrpcObserver(entry => {
            if (
                entry.type === 'message' &&
                entry.stream.clientId === 'notification-client' &&
                !entry.data.pingPong &&
                !entry.data.byteStreamOperation
            )
                messages.push(entry);
        });
        let instances = 0;
        class ChangedHandler {
            constructor() {
                instances++;
            }
            async handle(_stream: SrpcStream, data: { message: string }): Promise<void> {
                serverReceived.resolve(data.message);
                await release.promise;
            }
        }
        harness.server.registerNotificationHandler('uChanged', ChangedHandler);
        const client = harness.createClient('notification-client');
        client.registerNotificationHandler('dChanged', async data => {
            clientReceived.resolve(data.message);
            await release.promise;
        });

        try {
            await client.connect();
            const stream = harness.server.streamsByClientId.get('notification-client');
            assert.ok(stream);
            await withTimeout(client.notify('uChanged', { message: 'upstream' }), 1_000, 'Client notify waited for a handler');
            await withTimeout(harness.server.notify(stream, 'dChanged', { message: 'downstream' }), 1_000, 'Server notify waited for a handler');
            const upstreamMessage = await withTimeout(serverReceived.promise, 1_000, 'Server did not receive notification');
            const downstreamMessage = await withTimeout(clientReceived.promise, 1_000, 'Client did not receive notification');
            assert.equal(upstreamMessage, 'upstream');
            assert.equal(downstreamMessage, 'downstream');
            assert.equal((client as any).requestQueue.size, 0);
            assert.equal((client as any).requestBytes.size, 0);
            assert.equal(stream.$queue.size, 0);
            assert.equal(instances, 1);
            release.resolve();
            await waitForCondition(
                () => !(harness.server as any).inFlightClientRequests.has(stream) && !(client as any).handlerPressureByGeneration.size,
                1_000,
                'Notification handlers did not release pressure'
            );
            await client.notify('uChanged', { message: 'second' });
            await waitForCondition(
                () => instances === 2 && !(harness.server as any).inFlightClientRequests.has(stream),
                1_000,
                'Second notification not handled'
            );
            assert.equal(messages.length, 3);
            for (const entry of messages) {
                assert.equal(entry.type, 'message');
                if (entry.type !== 'message') continue;
                assert.equal(entry.data.requestId, undefined);
                assert.equal(entry.data.reply, undefined);
                assert.equal(entry.data.error, undefined);
            }
            assert.equal((client as any).lateReplyTombstones.size, 0);
            assert.equal((harness.server as any).lateReplyTombstonesByStream.has(stream), false);
        } finally {
            release.resolve();
            unregister();
            await harness.close();
        }
    });

    it('logs failed and unhandled notifications without replies or disconnecting either peer', async () => {
        const warnings: string[] = [];
        const logger = { info() {}, debug() {}, error() {}, warn: (message: string) => warnings.push(message) };
        const harness = await createHarness({ logger });
        const client = harness.createClient('notification-errors');
        (client as any).logger = logger;
        harness.server.registerNotificationHandler('uChanged', () => {
            throw new SrpcError('server failure', true);
        });
        client.registerNotificationHandler('dChanged', async () => {
            throw new Error('client failure');
        });
        harness.server.registerMessageHandler('uEcho', (_stream, data) => ({ message: data.message }));
        const messages: BaseMessage[] = [];
        const unregister = registerSrpcObserver(entry => {
            if (
                entry.type === 'message' &&
                entry.stream.clientId === 'notification-errors' &&
                !entry.data.pingPong &&
                !entry.data.byteStreamOperation
            )
                messages.push(entry.data);
        });
        try {
            await client.connect();
            const stream = harness.server.streamsByClientId.get('notification-errors');
            assert.ok(stream);
            await client.notify('uChanged', { message: 'fail' });
            await client.notify('uUnhandled', { message: 'no handler' });
            await harness.server.notify(stream, 'dChanged', { message: 'fail' });
            await harness.server.notify(stream, 'dUnhandled', { message: 'no handler' });
            await waitForCondition(() => warnings.length === 4, 1_000, 'Notification diagnostics were not logged');
            assert.deepEqual(warnings.sort(), [
                'SRPC client notification failed',
                'SRPC server notification failed',
                'Unhandled SRPC client notification type',
                'Unhandled SRPC server notification type'
            ]);
            assert.equal(messages.length, 4);
            assert.equal(
                messages.some(message => message.reply || message.error),
                false
            );
            assert.equal(client.isConnected, true);
            assert.equal(stream.connected, true);
            const echo = await client.invoke('uEcho', { message: 'still connected' });
            assert.deepEqual(echo, { message: 'still connected' });
        } finally {
            unregister();
            await harness.close();
        }
    });

    it('queues notifications until server activation completes', async () => {
        const harness = await createHarness();
        const activationGate = deferred<void>();
        const handlerEntered = deferred<void>();
        const notificationReceived = deferred<void>();
        const handled = deferred<string>();
        let handlerCalls = 0;
        const unregister = registerSrpcObserver(entry => {
            if (entry.type === 'message' && entry.stream.clientId === 'notification-activation' && (entry.data as ClientMessage).uChangedNotification)
                notificationReceived.resolve();
        });
        harness.server.registerConnectionHandler(() => {
            handlerEntered.resolve();
            return activationGate.promise;
        });
        harness.server.registerNotificationHandler('uChanged', (_stream, data) => {
            handlerCalls++;
            handled.resolve(data.message);
        });
        const socket = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'notification-activation'));
        try {
            await waitForWebSocketOpen(socket);
            await handlerEntered.promise;
            socket.send(encodeRawSrpcMessage<ClientMessage>({ requestId: '', reply: false, uChangedNotification: { message: 'queued' } }));
            await withTimeout(notificationReceived.promise, 1_000, 'Notification was not queued');
            assert.equal(handlerCalls, 0);
            activationGate.resolve();
            const handledMessage = await withTimeout(handled.promise, 1_000, 'Notification was not dispatched after activation');
            assert.equal(handledMessage, 'queued');
            assert.equal(handlerCalls, 1);
        } finally {
            activationGate.resolve();
            socket.close();
            unregister();
            await harness.close();
        }
    });

    it('applies request count and byte limits to notification handlers in both directions', async () => {
        for (const limit of ['count', 'bytes'] as const) {
            for (const direction of ['upstream', 'downstream'] as const) {
                const harness = await createHarness({
                    maxInFlightClientRequests: limit === 'count' ? 1 : 8,
                    maxInFlightClientRequestBytes: limit === 'bytes' ? 64 : 1_024
                });
                const client = harness.createClient(`notification-pressure-${limit}-${direction}`, {}, secret, {
                    maxInFlightServerRequests: limit === 'count' ? 1 : 8,
                    maxInFlightServerRequestBytes: limit === 'bytes' ? 64 : 1_024
                });
                const entered = deferred<void>();
                const release = deferred<void>();
                harness.server.registerNotificationHandler('uChanged', () => {
                    entered.resolve();
                    return release.promise;
                });
                client.registerNotificationHandler('dChanged', () => {
                    entered.resolve();
                    return release.promise;
                });
                try {
                    await client.connect();
                    const stream = harness.server.streamsByClientId.get(`notification-pressure-${limit}-${direction}`);
                    assert.ok(stream);
                    const send = () =>
                        direction === 'upstream'
                            ? client.notify('uChanged', { message: 'held' })
                            : harness.server.notify(stream, 'dChanged', { message: 'held' });
                    await send();
                    await withTimeout(entered.promise, 1_000, 'Notification handler did not start');
                    await send();
                    await waitForCondition(() => !client.isConnected && !stream.connected, 1_000, 'Notification pressure did not close the stream');
                    assert.equal(stream.$queue.size, 0);
                    assert.equal((client as any).requestQueue.size, 0);
                } finally {
                    release.resolve();
                    await harness.close();
                }
            }
        }
    });

    it('bounds notification count and bytes while server activation is pending', async () => {
        for (const limit of ['count', 'bytes'] as const) {
            const harness = await createHarness({
                maxPendingClientRequests: limit === 'count' ? 1 : 8,
                maxPendingClientRequestBytes: limit === 'bytes' ? 64 : 1_024
            });
            const activationGate = deferred<void>();
            const handlerEntered = deferred<void>();
            const queued = deferred<void>();
            harness.server.registerConnectionHandler(() => {
                handlerEntered.resolve();
                return activationGate.promise;
            });
            const clientId = `notification-pending-${limit}`;
            const unregister = registerSrpcObserver(entry => {
                if (entry.type === 'message' && entry.stream.clientId === clientId && (entry.data as ClientMessage).uChangedNotification)
                    queued.resolve();
            });
            const socket = new WebSocket(createSignedRawWebSocketUrl(harness.port, clientId));
            const closed = new Promise<[number, string]>(resolve => socket.once('close', (code, reason) => resolve([code, reason.toString()])));
            try {
                await waitForWebSocketOpen(socket);
                await handlerEntered.promise;
                const message = encodeRawSrpcMessage<ClientMessage>({ uChangedNotification: { message: 'queued' } });
                socket.send(message);
                await withTimeout(queued.promise, 1_000, 'Notification did not reach the pending queue');
                socket.send(message);
                const closeResult = await withTimeout(closed, 1_000, 'Pending notifications exceeded their limits without closing');
                assert.deepEqual(closeResult, [
                    4000,
                    limit === 'count' ? 'Too many pending client requests' : 'Too many pending client request bytes'
                ]);
            } finally {
                activationGate.resolve();
                socket.close();
                unregister();
                await harness.close();
            }
        }
    });

    it('reports local notification send failures without retaining pending RPCs', async () => {
        const harness = await createHarness();
        const server = harness.server as any;
        try {
            for (const failure of ['disconnected', 'encode', 'throw', 'callback', 'buffer'] as const) {
                const client = harness.createClient(`notification-send-${failure}`) as any;
                const ws = {
                    readyState: failure === 'disconnected' ? WebSocket.CLOSED : WebSocket.OPEN,
                    bufferedAmount: failure === 'buffer' ? 16 * 1024 * 1024 : 0,
                    send(_bytes: Buffer, callback: (error?: Error) => void) {
                        if (failure === 'throw') throw new Error('notification send throw');
                        callback(new Error('notification send callback'));
                    },
                    close() {},
                    on() {},
                    off() {}
                };
                client.ws = ws;
                client.generation = 1;
                client.isConnected = true;
                const stream = server.createStream(ws, {
                    clientStreamId: `transport-${failure}`,
                    clientId: `notification-send-${failure}`,
                    appVersion: 'test',
                    configureTs: Date.now(),
                    protocolVersion: 2,
                    capabilities: new Set(),
                    supersede: false,
                    address: '127.0.0.1',
                    meta: {}
                });
                server.streamsById.set(stream.id, stream);
                server.pendingStreamsByClientId.set(stream.clientId, stream);
                if (failure === 'encode') {
                    const failingCodec = {
                        ...JsonMessage,
                        encode() {
                            throw new Error('notification encode failure');
                        }
                    };
                    client.clientMessage = failingCodec;
                    server.options.serverMessage = failingCodec;
                } else server.options.serverMessage = JsonMessage;
                const pattern = {
                    disconnected: /not connected/,
                    encode: /notification encode failure/,
                    throw: /notification send throw/,
                    callback: /notification send callback/,
                    buffer: /outgoing buffer limit/
                }[failure];
                await assert.rejects(client.notify('uChanged', { message: 'fail' }), pattern);
                await assert.rejects(harness.server.notify(stream, 'dChanged', { message: 'fail' }), pattern);
                assert.equal(client.requestQueue.size, 0);
                assert.equal(client.requestBytes.size, 0);
                assert.equal(stream.$queue.size, 0);
            }
        } finally {
            await harness.close();
        }
    });

    it('keeps asynchronous notification handlers pinned to their client generation', async () => {
        const harness = await createHarness();
        const client = harness.createClient('notification-generation') as any;
        const release = deferred<void>();
        const outcome = deferred<{ byteStreamError: unknown; sendError: unknown }>();
        let writes = 0;
        const ws = {
            readyState: WebSocket.OPEN,
            bufferedAmount: 0,
            send() {
                writes++;
            },
            close() {}
        };
        client.ws = ws;
        client.generation = 1;
        client.isConnected = true;
        client.registerNotificationHandler('dChanged', async () => {
            await release.promise;
            let byteStreamError: unknown;
            let sendError: unknown;
            try {
                client.resolveByteStream();
            } catch (error) {
                byteStreamError = error;
            }
            try {
                await client.notify('uChanged', { message: 'stale handler' });
            } catch (error) {
                sendError = error;
            }
            outcome.resolve({ byteStreamError, sendError });
        });
        try {
            const handling = client.handleMessage(ws, 1, encodeRawSrpcMessage<ServerMessage>({ dChangedNotification: { message: 'held' } }));
            client.generation = 2;
            release.resolve();
            await handling;
            const errors = await withTimeout(outcome.promise, 1_000, 'Stale notification handler did not finish');
            assert.ok(errors.byteStreamError instanceof Error);
            assert.match(errors.byteStreamError.message, /stale handler generation/);
            assert.ok(errors.sendError instanceof Error);
            assert.match(errors.sendError.message, /not connected/);
            assert.equal(writes, 0);
            assert.equal(client.handlerPressureByGeneration.size, 0);
        } finally {
            release.resolve();
            await harness.close();
        }
    });

    it('propagates traces through notifications in both directions', async () => {
        const exporter = new InMemorySpanExporter();
        initTelemetry({ serviceName: 'srpc-notification-trace-test', spanProcessors: [new SimpleSpanProcessor({ exporter })] });
        const harness = await createHarness();
        const serverReceived = deferred<void>();
        const clientReceived = deferred<void>();
        harness.server.registerNotificationHandler('uChanged', () => serverReceived.resolve());
        const client = harness.createClient('notification-traces');
        client.registerNotificationHandler('dChanged', () => clientReceived.resolve());
        try {
            await client.connect();
            const stream = harness.server.streamsByClientId.get('notification-traces');
            assert.ok(stream);
            await client.notify('uChanged', { message: 'upstream trace' });
            await withTimeout(serverReceived.promise, 1_000, 'Server notification trace did not run');
            await harness.server.notify(stream, 'dChanged', { message: 'downstream trace' });
            await withTimeout(clientReceived.promise, 1_000, 'Client notification trace did not run');
            await waitForCondition(() => exporter.getFinishedSpans().length >= 4, 1_000, 'Notification spans did not finish');
            const spans = exporter.getFinishedSpans();
            for (const [sendName, handlerName] of [
                ['srpc:notifyServer', 'srpc:handleClientNotification'],
                ['srpc:notifyClient', 'srpc:handleServerNotification']
            ]) {
                const sendSpan = spans.find(span => span.name === sendName);
                const handlerSpan = spans.find(span => span.name === handlerName);
                assert.ok(sendSpan);
                assert.ok(handlerSpan);
                assert.equal(handlerSpan.spanContext().traceId, sendSpan.spanContext().traceId);
                assert.equal(handlerSpan.parentSpanContext?.spanId, sendSpan.spanContext().spanId);
            }
        } finally {
            await harness.close();
            resetTelemetryForTests();
        }
    });

    it('queues client requests until server activation completes', async () => {
        const harness = await createHarness();
        const activationGate = deferred<void>();
        const handlerEntered = deferred<void>();
        const requestReceived = deferred<void>();
        const responseReceived = deferred<NonNullable<ServerMessage['uEchoResponse']>>();
        let handled = false;

        const unregister = registerSrpcObserver(entry => {
            if (entry.type === 'message' && entry.stream.clientId === 'client-activation' && (entry.data as ClientMessage).uEchoRequest) {
                requestReceived.resolve();
            }
        });
        harness.server.registerConnectionHandler(() => {
            handlerEntered.resolve();
            return activationGate.promise;
        });
        harness.server.registerMessageHandler('uEcho', (_stream, data) => {
            handled = true;
            return { message: `Echo: ${data.message}` };
        });

        const socket = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'client-activation'));
        const requestId = randomUUID();
        socket.on('message', data => {
            const message = JsonMessage.decode(webSocketDataToBuffer(data)) as ServerMessage;
            if (message.reply && message.requestId === requestId && message.uEchoResponse) responseReceived.resolve(message.uEchoResponse);
        });

        try {
            await waitForWebSocketOpen(socket);
            await handlerEntered.promise;
            socket.send(encodeRawSrpcMessage<ClientMessage>({ requestId, uEchoRequest: { message: 'queued' } }));
            await requestReceived.promise;

            assert.equal(handled, false);

            activationGate.resolve();
            assert.deepEqual(await responseReceived.promise, { message: 'Echo: queued' });
            assert.equal(handled, true);
        } finally {
            socket.close();
            await harness.close();
            unregister();
        }
    });

    it('allows activation handlers to run beyond the former ten-second client boundary', async () => {
        const harness = await createHarness();
        harness.server.registerConnectionHandler(() => delay(10_050));
        const client = harness.createClient('slow-activation');

        try {
            const startedAt = Date.now();
            await client.connect();
            assert.equal(Date.now() - startedAt >= 10_000, true);
            assert.equal(client.isConnected, true);
        } finally {
            await harness.close();
        }
    });

    it('clears a pending generation connect timer when connect is superseded', async () => {
        const harness = await createHarness();
        const entered = deferred<void>();
        const release = deferred<void>();
        harness.server.registerConnectionHandler(() => {
            entered.resolve();
            return release.promise;
        });
        const client = harness.createClient('pending-connect-timer');

        try {
            const first = client.connect();
            first.catch(() => {});
            await entered.promise;
            const originalClear = (client as any).clearConnectTimeout as (() => void) | undefined;
            assert.equal(typeof originalClear, 'function');
            let cleared = 0;
            (client as any).clearConnectTimeout = () => {
                cleared++;
                originalClear!();
            };

            const second = client.connect({ supersede: true });
            await assert.rejects(first, /superseded/);
            assert.equal(cleared, 1);
            release.resolve();
            await second;
        } finally {
            release.resolve();
            await harness.close();
        }
    });

    it('rejects invalid HMAC credentials', async () => {
        const harness = await createHarness();
        const badClient = harness.createClient('bad-client', {}, 'wrong-secret');

        try {
            await assert.rejects(badClient.connect(), /Connection failed|Unexpected server response|Failed authentication/);
            assert.equal(badClient.isConnected, false);
        } finally {
            await harness.close();
        }
    });

    it('lets a custom authorizer replace HMAC auth and merge authorization metadata', async () => {
        const harness = await createHarness();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        let keyFetcherCalls = 0;
        let receivedQuery: Record<string, string> | undefined;
        harness.server.setClientKeyFetcher(() => {
            keyFetcherCalls++;
            return false;
        });
        harness.server.setClientAuthorizer(query => {
            receivedQuery = query;
            return query.cid === 'authorized-client' ? { authorizedRole: 'worker' } : false;
        });
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));

        const client = harness.createClient('authorized-client', { tenant: 'alpha', appv: 'metadata-appv' }, 'not-the-hmac-secret');
        const rejected = harness.createClient('rejected-client', {}, 'not-the-hmac-secret');

        try {
            await client.connect();
            const stream = await connected.promise;

            assert.equal(keyFetcherCalls, 0);
            assert.equal(receivedQuery?.cid, 'authorized-client');
            assert.equal(receivedQuery?.appv, '0.0.0');
            assert.equal(receivedQuery?.tenant, 'alpha');
            assert.equal(receivedQuery?.['m--tenant'], undefined);
            assert.deepEqual(stream.meta, { tenant: 'alpha', authorizedRole: 'worker' });
            await assert.rejects(rejected.connect(), /Connection failed|Unexpected server response|Failed authentication/);
        } finally {
            await harness.close();
        }
    });

    it('preserves HttpError status codes thrown by custom WebSocket authorizers', async () => {
        const harness = await createHarness();
        harness.server.setClientAuthorizer(() => {
            throw new HttpBadRequestError('Invalid SRPC authorization metadata');
        });

        try {
            await assertWebSocketRejected(createSignedRawWebSocketUrl(harness.port, 'http-error-authorizer'), 400);
        } finally {
            await harness.close();
        }
    });

    it('propagates trace context through client and server SRPC invocations', async () => {
        const exporter = new InMemorySpanExporter();
        initTelemetry({ serviceName: 'srpc-trace-test', spanProcessors: [new SimpleSpanProcessor({ exporter })] });
        const harness = await createHarness();
        harness.server.registerMessageHandler('uEcho', async (_stream, data) => ({ message: data.message }));
        const client = harness.createClient('trace-client');
        client.registerMessageHandler('dCompute', async data => ({ result: data.number * 2 }));

        try {
            await client.connect();
            assert.deepEqual(await client.invoke('uEcho', { message: 'traced' }), { message: 'traced' });
            const stream = harness.server.streamsByClientId.get('trace-client');
            assert.ok(stream);
            assert.deepEqual(await harness.server.invoke(stream, 'dCompute', { number: 21, operation: 'double' }), { result: 42 });

            const spans = exporter.getFinishedSpans();
            const clientInvocation = spans.find(span => span.name === 'srpc:invokeServer');
            const serverHandler = spans.find(span => span.name === 'srpc:handleClientRequest');
            const serverInvocation = spans.find(span => span.name === 'srpc:invokeClient');
            const clientHandler = spans.find(span => span.name === 'srpc:handleServerRequest');
            assert.ok(clientInvocation);
            assert.ok(serverHandler);
            assert.ok(serverInvocation);
            assert.ok(clientHandler);
            assert.equal(serverHandler.spanContext().traceId, clientInvocation.spanContext().traceId);
            assert.equal(serverHandler.parentSpanContext?.spanId, clientInvocation.spanContext().spanId);
            assert.equal(clientHandler.spanContext().traceId, serverInvocation.spanContext().traceId);
            assert.equal(clientHandler.parentSpanContext?.spanId, serverInvocation.spanContext().spanId);
        } finally {
            await harness.close();
            resetTelemetryForTests();
        }
    });

    it('rejects signed handshakes outside a finite, positive, bounded clock drift', async () => {
        const harness = await createHarness();

        try {
            const url = createSignedRawWebSocketUrl(harness.port, 'stale-client', Date.now() - 120_000);
            await assertWebSocketRejected(url, 403);
            (harness.app.config as any).SRPC_AUTH_CLOCK_DRIFT_MS = Infinity;
            await assertWebSocketRejected(createSignedRawWebSocketUrl(harness.port, 'infinite-drift-client'), 403);
        } finally {
            await harness.close();
        }
    });

    it('rejects duplicate v5 clients unless superseded', async () => {
        const harness = await createHarness();
        const client1 = harness.createClient('shared-client');
        const client2 = harness.createClient('shared-client');
        const client3 = harness.createClient('shared-client');
        const disconnected = deferred<string>();
        client1.registerDisconnectHandler(cause => disconnected.resolve(cause));

        try {
            await client1.connect();
            await assert.rejects(client2.connect(), error => error instanceof SrpcConflictError);

            await client3.connect({ supersede: true });
            assert.equal(await disconnected.promise, 'supersede');
            assert.equal(client1.isConnected, false);
            assert.equal(client3.isConnected, true);
        } finally {
            await harness.close();
        }
    });

    it('runs class message handlers and emits connection, message, and disconnect observations', async () => {
        const harness = await createHarness();
        const observations: SrpcObservation[] = [];
        const disconnected = deferred<void>();
        const unregister = registerSrpcObserver(entry => {
            observations.push(entry);
            if (entry.type === 'disconnection' && entry.stream.clientId === 'observed-client') disconnected.resolve();
        });

        class EchoHandler {
            handle(_stream: SrpcStream<SrpcMeta>, data: { message: string }) {
                return { message: `Class: ${data.message}` };
            }
        }

        harness.server.registerMessageHandler('uEcho', EchoHandler);
        const client = harness.createClient('observed-client');

        try {
            await client.connect();
            assert.deepEqual(await client.invoke('uEcho', { message: 'hello' }), { message: 'Class: hello' });
            client.disconnect();
            await disconnected.promise;

            assert.equal(
                observations.some(entry => entry.type === 'connection' && entry.stream.clientId === 'observed-client'),
                true
            );
            assert.equal(
                observations.some(
                    entry =>
                        entry.type === 'message' && entry.direction === 'inbound' && (entry.data as ClientMessage).uEchoRequest?.message === 'hello'
                ),
                true
            );
            assert.equal(
                observations.some(
                    entry =>
                        entry.type === 'message' &&
                        entry.direction === 'outbound' &&
                        (entry.data as ServerMessage).uEchoResponse?.message === 'Class: hello'
                ),
                true
            );
            assert.equal(
                observations.some(
                    entry => entry.type === 'disconnection' && entry.stream.clientId === 'observed-client' && entry.cause === 'disconnect'
                ),
                true
            );
        } finally {
            unregister();
            await harness.close();
        }
    });

    it('reconnects after an unexpected disconnect and answers an explicit ping check', async () => {
        const harness = await createHarness();
        const reconnected = deferred<SrpcStream<SrpcMeta>>();
        let connectionCount = 0;
        harness.server.registerConnectionHandler(stream => {
            connectionCount++;
            if (connectionCount === 2) reconnected.resolve(stream);
        });
        const client = harness.createClient('reconnecting-client', {}, secret, { enableReconnect: true });

        try {
            await client.connect();
            harness.server.streamsByClientId.get('reconnecting-client')?.$ws.terminate();

            await withTimeout(reconnected.promise, 3_000, 'SRPC client did not reconnect');
            await waitForCondition(() => client.isConnected, 1_000, 'SRPC client handshake did not finish after reconnect');
            client.triggerConnectionCheck();
            await delay(20);
            assert.equal(client.isConnected, true);
        } finally {
            await harness.close();
        }
    });

    it('automatically supersedes an established generation retained by the server after an asymmetric break', async () => {
        const harness = await createHarness();
        const connectedStreams: SrpcStream<SrpcMeta>[] = [];
        harness.server.registerConnectionHandler(stream => {
            connectedStreams.push(stream);
        });
        const client = harness.createClient('asymmetric-reconnect-client', {}, secret, { enableReconnect: true });

        try {
            await client.connect();
            const staleStream = harness.server.streamsByClientId.get('asymmetric-reconnect-client')!;
            const serverCloseListeners = staleStream.$ws.listeners('close');
            assert.equal(serverCloseListeners.length > 0, true);
            // Retain the server registry entry while allowing ws's own internal
            // close bookkeeping to run, modeling a missed remote close signal.
            staleStream.$ws.off('close', serverCloseListeners.at(-1)!);
            (client as any).ws.terminate();

            await waitForCondition(() => client.isConnected === false, 1_000, 'client did not observe the asymmetric break');
            await waitForCondition(() => connectedStreams.length === 2, 3_000, 'client did not supersede the stale server generation');
            await waitForCondition(() => client.isConnected === true, 1_000, 'client reconnect handshake did not complete');

            const replacement = harness.server.streamsByClientId.get('asymmetric-reconnect-client');
            assert.notStrictEqual(replacement, staleStream);
            assert.strictEqual(replacement, connectedStreams[1]);
        } finally {
            await harness.close();
        }
    });

    for (const direction of ['server-to-client', 'client-to-server'] as const) {
        it(`returns a stream-disconnected error for an in-flight ${direction} call on abnormal socket close`, async () => {
            const harness = await createHarness();
            const client = harness.createClient(`disconnect-${direction}`);
            const entered = deferred<void>();
            const release = deferred<void>();
            client.registerMessageHandler('dCompute', async () => {
                entered.resolve();
                await release.promise;
                return { result: 1 };
            });
            harness.server.registerMessageHandler('uSlow', async () => {
                entered.resolve();
                await release.promise;
                return { ok: true };
            });
            try {
                await client.connect();
                const stream = harness.server.streamsByClientId.get(`disconnect-${direction}`)!;
                const request =
                    direction === 'server-to-client'
                        ? harness.server.invoke(stream, 'dCompute', { number: 2, operation: 'square' })
                        : client.invoke('uSlow', { delayMs: 1_000 });
                const rejection = assert.rejects(request, error => {
                    assert.ok(error instanceof SrpcStreamDisconnectedError);
                    assert.ok(error instanceof SrpcError);
                    assert.equal(error.name, 'SrpcStreamDisconnectedError');
                    assert.equal(error.code, 'srpc_stream_disconnected');
                    assert.equal(error.disconnectCause, 'disconnect');
                    assert.equal(error.isUserError, false);
                    assert.equal(error instanceof SrpcIndeterminateDeliveryError, false);
                    return true;
                });
                await entered.promise;
                stream.$ws.terminate();
                await rejection;
            } finally {
                release.resolve();
                await harness.close();
            }
        });

        it(`reports supersession for an in-flight ${direction} call when another client replaces the session`, async () => {
            const harness = await createHarness();
            const client = harness.createClient(`supersede-${direction}`);
            const replacement = harness.createClient(`supersede-${direction}`);
            const entered = deferred<void>();
            const release = deferred<void>();
            client.registerMessageHandler('dCompute', async () => {
                entered.resolve();
                await release.promise;
                return { result: 1 };
            });
            harness.server.registerMessageHandler('uSlow', async () => {
                entered.resolve();
                await release.promise;
                return { ok: true };
            });
            try {
                await client.connect();
                const stream = harness.server.streamsByClientId.get(`supersede-${direction}`)!;
                const request =
                    direction === 'server-to-client'
                        ? harness.server.invoke(stream, 'dCompute', { number: 2, operation: 'square' })
                        : client.invoke('uSlow', { delayMs: 1_000 });
                const rejection = assert.rejects(request, error => {
                    assert.ok(error instanceof SrpcStreamDisconnectedError);
                    assert.equal(error.disconnectCause, 'supersede');
                    assert.equal(error.code, 'srpc_stream_disconnected');
                    assert.equal(error.isUserError, false);
                    return true;
                });
                await entered.promise;
                await replacement.connect({ supersede: true });
                await rejection;
                assert.equal(replacement.isConnected, true);
            } finally {
                release.resolve();
                await harness.close();
            }
        });

        it(`preserves the disconnect class and code across a ${direction} error reply`, async () => {
            const unexpectedLogs: unknown[][] = [];
            const logger = {
                info: () => {},
                debug: () => {},
                warn: (...args: unknown[]) => unexpectedLogs.push(args),
                error: (...args: unknown[]) => unexpectedLogs.push(args)
            };
            const harness = await createHarness({ logger });
            const client = harness.createClient(`relay-disconnect-${direction}`);
            (client as any).logger = logger;
            const fail = () => {
                throw new SrpcStreamDisconnectedError('downstream-agent', 'supersede');
            };
            harness.server.registerMessageHandler('uError', fail);
            client.registerMessageHandler('dNotify', fail);
            try {
                await client.connect();
                const stream = harness.server.streamsByClientId.get(`relay-disconnect-${direction}`)!;
                const request =
                    direction === 'server-to-client'
                        ? harness.server.invoke(stream, 'dNotify', { message: 'trigger' })
                        : client.invoke('uError', { message: 'trigger' });
                await assert.rejects(request, error => {
                    assert.ok(error instanceof SrpcStreamDisconnectedError);
                    assert.equal(error.name, 'SrpcStreamDisconnectedError');
                    assert.equal(error.code, 'srpc_stream_disconnected');
                    assert.equal(error.disconnectCause, 'supersede');
                    assert.equal(error.isUserError, false);
                    return true;
                });
                assert.equal(client.isConnected, true, 'the forwarding socket stays connected');
                assert.deepEqual(unexpectedLogs, [], 'a downstream disconnect is an expected transport failure');
            } finally {
                await harness.close();
            }
        });
    }

    it('returns user errors and request timeouts', async () => {
        const harness = await createHarness();
        harness.server.registerMessageHandler('uError', (_stream, data) => {
            throw new SrpcError(data.message, data.userError);
        });
        harness.server.registerMessageHandler('uSlow', async (_stream, data) => {
            await delay(data.delayMs);
            return { ok: true };
        });

        const client = harness.createClient('client-errors');

        try {
            await client.connect();
            for (const expected of [
                { message: 'expected failure', userError: true },
                { message: '', userError: false },
                { message: '', userError: undefined }
            ]) {
                const request: { message: string; userError?: boolean } = { message: expected.message };
                if (expected.userError !== undefined) request.userError = expected.userError;
                await assert.rejects(client.invoke('uError', request), error => {
                    assert.ok(error instanceof SrpcError);
                    assert.equal(error.message, expected.message);
                    assert.equal(error.isUserError, expected.userError);
                    return true;
                });
            }
            await assert.rejects(client.invoke('uSlow', { delayMs: 50 }, 5), error => {
                assert.equal(error instanceof SrpcIndeterminateDeliveryError, true);
                assert.match(String((error as Error & { cause?: unknown }).cause), /Request timeout after 5ms/);
                return true;
            });
        } finally {
            await harness.close();
        }
    });

    it('preserves client-handler SrpcError identity and user-error state on the server', async () => {
        const harness = await createHarness();
        const client = harness.createClient('client-handler-error');
        let clientError = new SrpcError('client-side expected failure', true);
        client.registerMessageHandler('dNotify', () => {
            throw clientError;
        });

        try {
            await client.connect();
            const stream = harness.server.streamsByClientId.get('client-handler-error')!;
            for (const expected of [
                { message: 'client-side expected failure', userError: true },
                { message: '', userError: false },
                { message: '', userError: undefined }
            ]) {
                clientError = new SrpcError(expected.message, expected.userError);
                await assert.rejects(harness.server.invoke(stream, 'dNotify', { message: 'trigger' }), error => {
                    assert.ok(error instanceof SrpcError);
                    assert.equal(error.message, expected.message);
                    assert.equal(error.isUserError, expected.userError);
                    return true;
                });
            }
        } finally {
            await harness.close();
        }
    });

    it('streams bytes from client to server through SrpcByteStream', async () => {
        const harness = await createHarness();
        harness.server.registerMessageHandler('uUpload', async (stream, data) => {
            const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
            const chunks: Buffer[] = [];
            for await (const chunk of receiver) chunks.push(Buffer.from(chunk as Buffer));
            return { bytesReceived: Buffer.concat(chunks).length };
        });

        const client = harness.createClient('client-upload');

        try {
            await client.connect();
            const sender = SrpcByteStream.createSender(client);
            const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'payload.bin' });
            sender.write(Buffer.from('abc'));
            sender.end(Buffer.from('def'));

            assert.deepEqual(await upload, { bytesReceived: 6 });
        } finally {
            await harness.close();
        }
    });

    it('streams bytes in both directions over real WebSockets', async () => {
        const harness = await createHarness();
        harness.server.registerMessageHandler('uUpload', async (stream, data) => {
            const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
            const body = await collectByteStream(receiver);
            return { bytesReceived: body.length };
        });
        harness.server.registerMessageHandler('uDownload', (stream, data) => {
            const body = Buffer.from(`Test file contents for ${data.filename}`, 'utf8');
            const sender = SrpcByteStream.createSender(stream);
            queueMicrotask(() => sender.end(body));
            return { streamId: sender.id, bytesTotal: body.length };
        });

        const client = harness.createClient('client-byte-parity');

        try {
            await client.connect();

            const uploadData = Buffer.from('Hello from client byte stream!', 'utf8');
            const sender = SrpcByteStream.createSender(client);
            const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'test.txt' });
            sender.end(uploadData);
            assert.deepEqual(await upload, { bytesReceived: uploadData.length });

            const download = await client.invoke('uDownload', { filename: 'download.txt' });
            const receiver = SrpcByteStream.createReceiver(client, download.streamId);
            assert.equal((await collectByteStream(receiver)).toString('utf8'), 'Test file contents for download.txt');
            assert.equal(download.bytesTotal, 'Test file contents for download.txt'.length);

            const largePayload = Buffer.alloc(1024 * 1024, 'x');
            const largeSender = SrpcByteStream.createSender(client);
            const largeUpload = client.invoke('uUpload', {
                streamId: largeSender.id,
                filename: 'large.bin'
            });
            largeSender.end(largePayload);
            assert.deepEqual(await largeUpload, { bytesReceived: largePayload.length });

            const textChunks = ['Hello ', 'from ', 'chunked ', 'stream!'];
            const chunkSender = SrpcByteStream.createSender(client);
            const chunkUpload = client.invoke('uUpload', {
                streamId: chunkSender.id,
                filename: 'chunks.txt'
            });
            for (const chunk of textChunks) chunkSender.write(Buffer.from(chunk, 'utf8'));
            chunkSender.end();
            assert.deepEqual(await chunkUpload, { bytesReceived: textChunks.join('').length });

            const readableData = 'Stream from Readable!';
            const readableSender = SrpcByteStream.createSender(client);
            const readableUpload = client.invoke('uUpload', {
                streamId: readableSender.id,
                filename: 'readable.txt'
            });
            const readableFinished = new Promise<void>((resolve, reject) => {
                readableSender.once('finish', resolve);
                readableSender.once('error', reject);
            });
            Readable.from([Buffer.from(readableData, 'utf8')]).pipe(readableSender);
            await readableFinished;
            assert.deepEqual(await readableUpload, { bytesReceived: readableData.length });
        } finally {
            await harness.close();
        }
    });

    describe('byte-stream flow control', () => {
        const MiB = 1024 * 1024;

        // Writes `total` bytes of a position-dependent pattern, honouring writable backpressure.
        async function writePattern(sender: SrpcByteStream, total: number, chunkBytes = 64 * 1024): Promise<void> {
            for (let offset = 0; offset < total; offset += chunkBytes) {
                const chunk = Buffer.alloc(Math.min(chunkBytes, total - offset));
                for (let i = 0; i < chunk.length; i++) chunk[i] = (offset + i) % 251;
                if (!sender.write(chunk)) await once(sender, 'drain');
            }
            sender.end();
        }

        function verifyPattern(received: Buffer[]): { bytes: number; intact: boolean } {
            let offset = 0;
            let intact = true;
            for (const chunk of received) {
                for (let i = 0; i < chunk.length && intact; i++) if (chunk[i] !== (offset + i) % 251) intact = false;
                offset += chunk.length;
            }
            return { bytes: offset, intact };
        }

        function pauseUntil(
            receiver: SrpcByteStream,
            resume: Promise<void>,
            maxBuffered: { value: number }
        ): Promise<{ bytes: number; intact: boolean }> {
            const chunks: Buffer[] = [];
            const sampler = setInterval(() => (maxBuffered.value = Math.max(maxBuffered.value, receiver.readableLength)), 5);
            return resume.then(async () => {
                clearInterval(sampler);
                for await (const chunk of receiver) chunks.push(Buffer.from(chunk as Buffer));
                return verifyPattern(chunks);
            });
        }

        it('negotiates through the upgrade response and falls back when either side opts out', async () => {
            for (const [serverEnabled, clientEnabled, expected] of [
                [true, true, true],
                [false, true, false],
                [true, false, false]
            ] as const) {
                const harness = await createHarness({ byteStreamFlowControl: serverEnabled });
                const client = harness.createClient(`negotiate-${serverEnabled}-${clientEnabled}`, {}, secret, {
                    byteStreamFlowControl: clientEnabled
                });
                try {
                    await client.connect();
                    const stream = (await harness.server.resolveClient(`negotiate-${serverEnabled}-${clientEnabled}`)) as SrpcStream;
                    if (expected) await waitForCondition(() => stream.byteStream.flowControl === true, 1_000, 'Flow control was not confirmed');
                    assert.equal(client.byteStream.flowControl === true, expected);
                    assert.equal(stream.byteStream.flowControl === true, expected);
                    assert.equal(stream.capabilities?.has('byte-stream-flow-control') ?? false, clientEnabled);
                } finally {
                    await harness.close();
                }
            }
        });

        it('keeps the handshake usable when either peer codec lacks byte-stream operations', async () => {
            const requestOnlyCodec: SrpcMessageFns<ClientMessage> = {
                encode: ({ byteStreamOperation: _operation, ...message }) => JsonMessage.encode(message),
                decode: JsonMessage.decode
            };
            for (const unsupportedPeer of ['client', 'server'] as const) {
                const harness = await createHarness(unsupportedPeer === 'server' ? { clientMessage: requestOnlyCodec } : {});
                harness.server.registerMessageHandler('uEcho', (_stream, { message }) => ({ message }));
                const client = harness.createClient(
                    'flow-request-only',
                    {},
                    secret,
                    {},
                    {
                        clientMessage: unsupportedPeer === 'client' ? requestOnlyCodec : JsonMessage,
                        serverMessage: JsonMessage
                    }
                );
                try {
                    await client.connect();
                    assert.deepEqual(await client.invoke('uEcho', { message: 'ready' }), { message: 'ready' });
                    assert.equal(client.byteStream.flowControl ?? false, false);
                    const stream = await harness.server.resolveClient('flow-request-only');
                    assert.equal(stream?.byteStream.flowControl, false);
                } finally {
                    await harness.close();
                }
            }
        });

        it('lets a slow client-to-server consumer stall only its own stream while the connection and other streams proceed', async () => {
            const harness = await createHarness();
            const releaseSlow = deferred<void>();
            const maxBuffered = { value: 0 };
            let slowResult: Promise<{ bytes: number; intact: boolean }> | undefined;
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                if (data.filename === 'slow.bin') {
                    slowResult = pauseUntil(receiver, releaseSlow.promise, maxBuffered);
                    const result = await slowResult;
                    return { bytesReceived: result.intact ? result.bytes : -1 };
                }
                const result = verifyPattern([...(await collectChunks(receiver))]);
                return { bytesReceived: result.intact ? result.bytes : -1 };
            });
            harness.server.registerMessageHandler('uEcho', async (_stream, data) => ({ message: data.message }));
            const client = harness.createClient('flow-slow-upload');
            try {
                await client.connect();
                const stream = (await harness.server.resolveClient('flow-slow-upload')) as SrpcStream;

                const total = 24 * MiB; // three times the legacy per-connection abort threshold
                const slowSender = SrpcByteStream.createSender(client);
                const slowUpload = client.invoke('uUpload', { streamId: slowSender.id, filename: 'slow.bin' }, 60_000);
                const slowWrite = writePattern(slowSender, total);

                // While the slow receiver is not reading, the connection stays healthy and another stream completes.
                await delay(300);
                assert.deepEqual(await client.invoke('uEcho', { message: 'still alive' }), { message: 'still alive' });
                const fastSender = SrpcByteStream.createSender(client);
                const fastUpload = client.invoke('uUpload', { streamId: fastSender.id, filename: 'fast.bin' }, 30_000);
                await writePattern(fastSender, 4 * MiB);
                assert.deepEqual(await fastUpload, { bytesReceived: 4 * MiB });
                assert.equal(client.isConnected, true);
                assert.equal(stream.connected, true);
                assert.ok(slowSender.writableLength > 0 || slowSender.writableNeedDrain, 'sender must be held back by the receiver window');

                releaseSlow.resolve();
                assert.deepEqual(await slowUpload, { bytesReceived: total });
                await slowWrite;
                assert.ok(maxBuffered.value <= ByteStreamFlowControlWindowBytes, `receiver buffered ${maxBuffered.value} bytes`);
                assert.equal(client.isConnected, true);
                assert.equal(stream.connected, true);
            } finally {
                releaseSlow.resolve();
                await harness.close();
            }
        });

        it('lets a slow client consume a server-to-client stream without disturbing the connection', async () => {
            const harness = await createHarness();
            const total = 20 * MiB;
            harness.server.registerMessageHandler('uDownload', (stream, _data) => {
                const sender = SrpcByteStream.createSender(stream);
                void writePattern(sender, total);
                return { streamId: sender.id, bytesTotal: total };
            });
            harness.server.registerMessageHandler('uEcho', async (_stream, data) => ({ message: data.message }));
            const client = harness.createClient('flow-slow-download');
            try {
                await client.connect();
                const download = await client.invoke('uDownload', { filename: 'big' });
                const receiver = SrpcByteStream.createReceiver(client, download.streamId);
                const maxBuffered = { value: 0 };
                const release = deferred<void>();
                const result = pauseUntil(receiver, release.promise, maxBuffered);
                await delay(300);
                assert.deepEqual(await client.invoke('uEcho', { message: 'ok' }), { message: 'ok' });
                assert.equal(client.isConnected, true);
                release.resolve();
                assert.deepEqual(await result, { bytes: total, intact: true });
                assert.ok(maxBuffered.value <= ByteStreamFlowControlWindowBytes, `receiver buffered ${maxBuffered.value} bytes`);
            } finally {
                await harness.close();
            }
        });

        it('destroys only the offending stream when a sender ignores the window', async () => {
            const harness = await createHarness();
            const release = deferred<void>();
            const outcomes: string[] = [];
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                receiver.on('error', error => outcomes.push(error.message));
                await release.promise;
                return { bytesReceived: 0 };
            });
            harness.server.registerMessageHandler('uEcho', async (_stream, data) => ({ message: data.message }));
            const client = harness.createClient('flow-violation');
            try {
                await client.connect();
                await delay(50);
                const stream = (await harness.server.resolveClient('flow-violation')) as SrpcStream;
                const sender = SrpcByteStream.createSender(client);
                sender.on('error', () => {});
                (sender as unknown as { credits: number }).credits = Number.MAX_SAFE_INTEGER;
                const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'rogue.bin' }, 10_000);
                upload.catch(() => {});
                sender.write(Buffer.alloc(ByteStreamFlowControlWindowBytes * 3, 1));
                await delay(300);
                assert.ok(
                    outcomes.some(message => /flow-control window/.test(message)),
                    `outcomes: ${outcomes.join(',')}`
                );
                assert.equal(client.isConnected, true);
                assert.equal(stream.connected, true);
                assert.deepEqual(await client.invoke('uEcho', { message: 'alive' }), { message: 'alive' });
                release.resolve();
            } finally {
                release.resolve();
                await harness.close();
            }
        });

        it('keeps the legacy behavior for peers that did not negotiate flow control', async () => {
            const harness = await createHarness();
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                const body = await collectByteStream(receiver);
                return { bytesReceived: body.length };
            });
            const client = harness.createClient('flow-legacy', {}, secret, { byteStreamFlowControl: false });
            try {
                await client.connect();
                const stream = (await harness.server.resolveClient('flow-legacy')) as SrpcStream;
                assert.equal(client.byteStream.flowControl ?? false, false);
                assert.equal(stream.byteStream.flowControl ?? false, false);
                const sender = SrpcByteStream.createSender(client);
                const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'legacy.bin' });
                await writePattern(sender, 2 * MiB);
                assert.deepEqual(await upload, { bytesReceived: 2 * MiB });
            } finally {
                await harness.close();
            }
        });

        it('falls back to legacy mode on both sides when the upgrade confirmation never reaches the client', async () => {
            const harness = await createHarness();
            (harness.server as any).wsServer.removeAllListeners('headers');
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                const result = verifyPattern(await collectChunks(receiver));
                return { bytesReceived: result.intact ? result.bytes : -1 };
            });
            harness.server.registerMessageHandler('uDownload', (stream, _data) => {
                const sender = SrpcByteStream.createSender(stream);
                void writePattern(sender, 2 * MiB);
                return { streamId: sender.id, bytesTotal: 2 * MiB };
            });
            const client = harness.createClient('flow-no-header');
            try {
                await client.connect();
                const stream = (await harness.server.resolveClient('flow-no-header')) as SrpcStream;
                assert.equal(client.byteStream.flowControl ?? false, false);
                assert.equal(stream.byteStream.flowControl, false);
                const sender = SrpcByteStream.createSender(client);
                const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'a' }, 20_000);
                await writePattern(sender, 2 * MiB);
                assert.deepEqual(await upload, { bytesReceived: 2 * MiB });
                const download = await client.invoke('uDownload', { filename: 'b' });
                const result = verifyPattern(await collectChunks(SrpcByteStream.createReceiver(client, download.streamId)));
                assert.deepEqual(result, { bytes: 2 * MiB, intact: true });
                assert.equal(client.isConnected, true);
            } finally {
                await harness.close();
            }
        });

        it('lets a reader request more than the window with read(n)', async () => {
            const harness = await createHarness();
            const got = deferred<number>();
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                let bytes = 0;
                receiver.on('readable', () => {
                    for (let chunk = receiver.read(512 * 1024); chunk; chunk = receiver.read(512 * 1024)) bytes += chunk.length;
                });
                await once(receiver, 'end');
                got.resolve(bytes);
                return { bytesReceived: bytes };
            });
            const client = harness.createClient('flow-big-read');
            try {
                await client.connect();
                const sender = SrpcByteStream.createSender(client);
                const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'big-read' }, 20_000);
                await writePattern(sender, 2 * MiB);
                assert.deepEqual(await upload, { bytesReceived: 2 * MiB });
            } finally {
                await harness.close();
            }
        });

        it('settles write callbacks when a sender is destroyed while waiting for credit', async () => {
            const harness = await createHarness();
            harness.server.registerMessageHandler('uUpload', async () => {
                await delay(5_000);
                return { bytesReceived: 0 };
            });
            const client = harness.createClient('flow-destroy-waiting');
            try {
                await client.connect();
                const sender = SrpcByteStream.createSender(client);
                sender.on('error', () => {});
                void client.invoke('uUpload', { streamId: sender.id, filename: 'x' }, 10_000).catch(() => {});
                const callbacks: Array<Error | null | undefined> = [];
                // No receiver is attached, so credit runs out after one window and the later writes queue.
                sender.write(Buffer.alloc(ByteStreamFlowControlWindowBytes * 2), error => callbacks.push(error));
                sender.write(Buffer.alloc(10), error => callbacks.push(error));
                await delay(200);
                sender.destroy(new Error('stop'));
                await delay(100);
                assert.equal(callbacks.length, 2, 'both write callbacks must fire');
            } finally {
                await harness.close();
            }
        });

        it('releases senders whose pending receiver overflowed before the handler attached it', async () => {
            const harness = await createHarness();
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                await delay(800);
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                receiver.on('error', () => {});
                receiver.resume();
                return { bytesReceived: 0 };
            });
            const client = harness.createClient('flow-pending-overflow');
            try {
                await client.connect();
                const senders: SrpcByteStream[] = [];
                for (let i = 0; i < 12; i++) {
                    const sender = SrpcByteStream.createSender(client);
                    sender.on('error', () => {});
                    void client.invoke('uUpload', { streamId: sender.id, filename: `p${i}` }, 10_000).catch(() => {});
                    sender.write(Buffer.alloc(ByteStreamFlowControlWindowBytes * 2));
                    senders.push(sender);
                }
                await delay(2_000);
                const destroyed = senders.filter(sender => sender.destroyed).length;
                assert.ok(destroyed > 0, 'overflowed pending receivers must destroy their senders');
                for (const sender of senders) {
                    assert.ok(sender.destroyed || sender.writableLength === 0, 'a sender is stuck waiting for credit that will never arrive');
                }
                assert.equal(client.isConnected, true);
            } finally {
                await harness.close();
            }
        });

        it('keeps a window violation on the affected stream when the consumer has no error listener', async () => {
            const harness = await createHarness();
            const uncaught: Error[] = [];
            const onUncaught = (error: Error) => uncaught.push(error);
            const attached = deferred<void>();
            const release = deferred<void>();
            harness.server.registerMessageHandler('uUpload', async (stream, data) => {
                const receiver = SrpcByteStream.createReceiver(stream, data.streamId);
                receiver.on('data', () => {}); // the documented pattern, deliberately without an 'error' listener
                receiver.pause();
                attached.resolve();
                await release.promise;
                return { bytesReceived: 0 };
            });
            harness.server.registerMessageHandler('uEcho', async (_stream, data) => ({ message: data.message }));
            const client = harness.createClient('flow-violation-no-listener');
            process.prependListener('uncaughtException', onUncaught);
            try {
                await client.connect();
                await delay(50);
                const sender = SrpcByteStream.createSender(client);
                sender.on('error', () => {});
                (sender as unknown as { credits: number }).credits = Number.MAX_SAFE_INTEGER;
                const upload = client.invoke('uUpload', { streamId: sender.id, filename: 'rogue.bin' }, 10_000);
                upload.catch(() => {});
                await attached.promise;
                sender.write(Buffer.alloc(ByteStreamFlowControlWindowBytes * 3, 1));
                await delay(300);
                assert.deepEqual(
                    uncaught.map(error => error.message),
                    [],
                    'a window violation must not surface as an uncaught exception'
                );
                assert.equal(sender.destroyed, true, 'the offending sender is released');
                assert.equal(client.isConnected, true);
                assert.deepEqual(await client.invoke('uEcho', { message: 'alive' }), { message: 'alive' });
            } finally {
                process.removeListener('uncaughtException', onUncaught);
                release.resolve();
                await harness.close();
            }
        });

        describe('terminal receiver records', () => {
            function fakeTransport() {
                const destroyed: number[] = [];
                const transport = {
                    flowControl: true,
                    write: () => true,
                    finish: () => true,
                    destroy: (id: number) => {
                        destroyed.push(id);
                        return true;
                    },
                    sendCredit: () => true,
                    attachDisconnectHandler: () => {},
                    detachDisconnectHandler: () => {},
                    getBufferedAmount: () => 0,
                    parentStreamId: 'fake'
                };
                return { transport, destroyed, streamable: { byteStream: transport } as IByteStreamable };
            }

            it('discards frames that arrive after the receiver was cancelled instead of re-destroying the stream', async t => {
                t.mock.timers.enable({ apis: ['setTimeout'] });
                const { destroyed, streamable } = fakeTransport();
                const receiver = SrpcByteStream.createReceiver(streamable, 1);
                receiver.on('error', () => {});
                receiver.destroy(new Error('cancelled'));
                assert.deepEqual(destroyed, [1], 'cancelling destroys the remote sender once');
                await new Promise(resolve => setImmediate(resolve)); // let the receiver finish cleaning up

                // A chunk, finish and destroy already in flight from the peer.
                SrpcByteStream.writeReceiver(streamable, 1, Buffer.alloc(100));
                SrpcByteStream.finishReceiver(streamable, 1);
                SrpcByteStream.destroySubstream(streamable, 1, 'late');
                t.mock.timers.tick(10_000);
                assert.deepEqual(destroyed, [1], 'late frames must not cause a second destroy for the closed stream');
            });

            it('fails a receiver attached after its pending upload expired', async t => {
                t.mock.timers.enable({ apis: ['setTimeout'] });
                const { destroyed, streamable } = fakeTransport();
                SrpcByteStream.writeReceiver(streamable, 3, Buffer.alloc(100));
                t.mock.timers.tick(10_000);
                t.mock.timers.reset();
                assert.deepEqual(destroyed, [3], 'the stalled sender is released');

                const receiver = SrpcByteStream.createReceiver(streamable, 3);
                receiver.on('error', () => {});
                await Promise.race([
                    new Promise(resolve => receiver.once('close', resolve)),
                    delay(500).then(() => assert.fail('late receiver waits forever'))
                ]);
                assert.equal(receiver.destroyed, true);
                assert.deepEqual(destroyed, [3], 'the peer is not told twice');
            });

            it('keeps the remote failure reason for a receiver attached after expiry', async t => {
                t.mock.timers.enable({ apis: ['setTimeout'] });
                const { streamable } = fakeTransport();
                SrpcByteStream.destroySubstream(streamable, 5, 'upload aborted');
                t.mock.timers.tick(10_000);
                t.mock.timers.reset();

                const receiver = SrpcByteStream.createReceiver(streamable, 5);
                const [error] = (await Promise.race([
                    once(receiver, 'error'),
                    delay(500).then(() => assert.fail('late receiver waits forever'))
                ])) as [Error];
                assert.equal(error.message, 'upload aborted');
            });

            const tickOnce = () => new Promise(resolve => setImmediate(resolve));
            async function withoutUncaught(fn: (uncaught: Error[]) => Promise<void>): Promise<void> {
                const uncaught: Error[] = [];
                const onUncaught = (error: Error) => uncaught.push(error);
                process.prependListener('uncaughtException', onUncaught);
                try {
                    await fn(uncaught);
                } finally {
                    process.removeListener('uncaughtException', onUncaught);
                }
            }

            it('does not crash a data-only consumer when the peer destroys its stream with a reason', async () => {
                await withoutUncaught(async uncaught => {
                    const { streamable } = fakeTransport();
                    const receiver = SrpcByteStream.createReceiver(streamable, 1);
                    receiver.on('data', () => {});
                    SrpcByteStream.destroySubstream(streamable, 1, 'peer aborted');
                    await tickOnce();
                    await tickOnce();
                    assert.deepEqual(
                        uncaught.map(error => error.message),
                        []
                    );
                    assert.equal(receiver.destroyed, true);
                    assert.equal(receiver.errored?.message, 'peer aborted');
                });
            });

            it('does not crash a data-only consumer attached after a failed upload expired', async t => {
                await withoutUncaught(async uncaught => {
                    t.mock.timers.enable({ apis: ['setTimeout'] });
                    const { streamable } = fakeTransport();
                    SrpcByteStream.destroySubstream(streamable, 5, 'upload aborted');
                    t.mock.timers.tick(10_000);
                    t.mock.timers.reset();
                    const receiver = SrpcByteStream.createReceiver(streamable, 5);
                    receiver.on('data', () => {});
                    await tickOnce();
                    await tickOnce();
                    assert.deepEqual(
                        uncaught.map(error => error.message),
                        []
                    );
                    assert.equal(receiver.destroyed, true);
                });
            });

            it('delivers a violation found while flushing pending data to a listener attached after construction', async () => {
                const { streamable } = fakeTransport();
                SrpcByteStream.writeReceiver(streamable, 11, Buffer.alloc(ByteStreamFlowControlWindowBytes + 1));
                const receiver = SrpcByteStream.createReceiver(streamable, 11);
                const errors: string[] = [];
                receiver.on('error', error => errors.push(error.message));
                await tickOnce();
                await tickOnce();
                assert.equal(errors.length, 1);
                assert.match(errors[0], /flow-control window/);
            });

            it('notifies the peer once when aborting a stream that has no receiver', async t => {
                t.mock.timers.enable({ apis: ['setTimeout'] });
                const { destroyed, streamable } = fakeTransport();
                SrpcByteStream.writeReceiver(streamable, 7, Buffer.alloc(100));
                for (let i = 0; i < 5; i++) {
                    SrpcByteStream.abortReceiver(streamable, 7, new Error('Too many buffered SRPC byte stream bytes'));
                    SrpcByteStream.writeReceiver(streamable, 7, Buffer.alloc(100));
                }
                t.mock.timers.tick(10_000);
                t.mock.timers.reset();
                assert.deepEqual(destroyed, [7], 'later aborts and the expiry must not destroy the stream again');

                const receiver = SrpcByteStream.createReceiver(streamable, 7);
                receiver.on('error', () => {});
                await Promise.race([
                    new Promise(resolve => receiver.once('close', resolve)),
                    delay(500).then(() => assert.fail('late receiver waits forever'))
                ]);
                assert.deepEqual(destroyed, [7]);
            });

            it('does not destroy again when an aggregate-cap abort follows a pending overflow release', async t => {
                t.mock.timers.enable({ apis: ['setTimeout'] });
                const { destroyed, streamable } = fakeTransport();
                for (let i = 0; i < 3; i++) SrpcByteStream.writeReceiver(streamable, 13, Buffer.alloc(1024 * 1024));
                assert.deepEqual(destroyed, [13], 'the overflow releases the sender once');
                SrpcByteStream.abortReceiver(streamable, 13, new Error('Too many buffered SRPC byte stream bytes'));
                t.mock.timers.tick(10_000);
                assert.deepEqual(destroyed, [13]);
            });

            it('keeps the receive allowance at or above what a well-behaved sender buffered after read(n)', () => {
                const MiB = 1024 * 1024;
                let credit = ByteStreamFlowControlWindowBytes;
                const { transport, streamable } = fakeTransport();
                Object.assign(transport, {
                    enforceFlowControlWindow: false,
                    sendCredit: (_id: number, bytes: number) => {
                        credit += bytes;
                        return true;
                    }
                });
                const fill = (id: number) => {
                    while (credit > 0) {
                        const size = Math.min(64 * 1024, credit);
                        credit -= size;
                        SrpcByteStream.writeReceiver(streamable, id, Buffer.alloc(size));
                    }
                };
                const receiver = SrpcByteStream.createReceiver(streamable, 2);
                receiver.on('error', () => {});
                fill(2);
                assert.equal(receiver.read(10 * MiB), null);
                receiver.read(); // consumes the buffered window while the large credit is still outstanding
                fill(2);
                const buffered = SrpcByteStream.getReceiverBufferedBytes(streamable, 2);
                assert.ok(buffered > 8 * MiB, `buffered ${buffered}`);
                assert.ok(SrpcByteStream.getReceiveAllowanceBytes(streamable) >= buffered);
            });

            it('limits the receive allowance to one window for a sender that ignores its credit', () => {
                const { streamable } = fakeTransport();
                (streamable.byteStream as { enforceFlowControlWindow?: boolean }).enforceFlowControlWindow = false;
                const receiver = SrpcByteStream.createReceiver(streamable, 4);
                receiver.on('error', () => {});
                for (let i = 0; i < 40; i++) SrpcByteStream.writeReceiver(streamable, 4, Buffer.alloc(64 * 1024));
                assert.equal(SrpcByteStream.getReceiveAllowanceBytes(streamable), ByteStreamFlowControlWindowBytes);
                assert.ok(
                    SrpcByteStream.getReceiveAllowanceBytes(streamable) < SrpcByteStream.getReceiverBufferedBytes(streamable, 4),
                    'bytes beyond the credit given must not count as allowed'
                );
            });

            it('ignores a receiver destroy that crosses the local sender destroy', async () => {
                const { streamable } = fakeTransport();
                const sender = SrpcByteStream.createSender(streamable);
                sender.on('error', () => {});
                sender.destroy(new Error('cancelled'));
                await tickOnce();
                assert.equal(SrpcByteStream.hasTerminalSender(streamable, sender.id), true);
                assert.equal(SrpcByteStream.consumeTerminalSender(streamable, sender.id), true);
            });

            it('settles an in-flight write once when the sender is destroyed before the transport rejects it', async () => {
                const { streamable } = fakeTransport();
                const writeResult = deferred<boolean>();
                streamable.byteStream.write = () => writeResult.promise;
                const sender = SrpcByteStream.createSender(streamable);
                sender.on('error', () => {});
                const callbacks: Array<Error | null | undefined> = [];
                const cancelled = new Error('cancelled');
                sender.write(Buffer.from('in flight'), error => callbacks.push(error));
                const closed = streamClosed(sender);
                sender.destroy(cancelled);
                await closed;
                writeResult.resolve(false);
                await tickOnce();
                assert.deepEqual(callbacks, [cancelled]);
                assert.equal(sender.errored, cancelled);
            });

            it('fails an oversized fixed-length read without leaving the sender stalled', async () => {
                const { streamable, destroyed } = fakeTransport();
                const receiver = SrpcByteStream.createReceiver(streamable, 2);
                const failed = once(receiver, 'error');
                assert.equal(receiver.read(17 * 1024 * 1024), null);
                const [error] = await failed;
                assert.ok(error instanceof RangeError);
                assert.deepEqual(destroyed, [2]);
            });

            it('does not notify the peer when aborting a stream whose receiver already closed', async () => {
                const { destroyed, streamable } = fakeTransport();
                const receiver = SrpcByteStream.createReceiver(streamable, 1);
                receiver.on('error', () => {});
                receiver.destroy();
                await tickOnce();
                assert.deepEqual(destroyed, [1]);
                SrpcByteStream.abortReceiver(streamable, 1, new Error('late'));
                assert.deepEqual(destroyed, [1]);
            });

            it('prunes expired tombstones whenever a new one is recorded', async t => {
                t.mock.timers.enable({ apis: ['Date'] });
                const { transport, streamable } = fakeTransport();
                const closedCount = () => {
                    const info = Object.getOwnPropertySymbols(transport)
                        .map(symbol => (transport as unknown as Record<symbol, { closedReceivers?: Map<number, unknown> }>)[symbol])
                        .find(value => value?.closedReceivers);
                    return info?.closedReceivers?.size ?? 0;
                };
                for (const id of [1, 3, 5, 7]) {
                    const receiver = SrpcByteStream.createReceiver(streamable, id);
                    receiver.on('error', () => {});
                    receiver.destroy();
                }
                await tickOnce();
                assert.equal(closedCount(), 4);
                t.mock.timers.tick(61_000);
                const receiver = SrpcByteStream.createReceiver(streamable, 9);
                receiver.on('error', () => {});
                receiver.destroy();
                await tickOnce();
                assert.equal(closedCount(), 1, 'expired tombstones must be dropped on insert');
            });

            it('fails a receiver attached after a completed upload expired unattached', async t => {
                t.mock.timers.enable({ apis: ['setTimeout'] });
                const { streamable } = fakeTransport();
                SrpcByteStream.writeReceiver(streamable, 9, Buffer.alloc(100));
                SrpcByteStream.finishReceiver(streamable, 9);
                t.mock.timers.tick(10_000);
                t.mock.timers.reset();
                const receiver = SrpcByteStream.createReceiver(streamable, 9);
                receiver.on('error', () => {});
                await Promise.race([
                    new Promise(resolve => receiver.once('close', resolve)),
                    delay(500).then(() => assert.fail('late receiver waits forever'))
                ]);
                assert.equal(receiver.destroyed, true);
            });
        });

        it('lets a reader use read(n) larger than the default client buffer cap', async () => {
            const harness = await createHarness();
            const total = 12 * MiB;
            harness.server.registerMessageHandler('uDownload', (stream, _data) => {
                const sender = SrpcByteStream.createSender(stream);
                sender.on('error', () => {});
                setTimeout(() => void writePattern(sender, total).catch(() => {}), 200);
                return { streamId: sender.id, bytesTotal: total };
            });
            const client = harness.createClient('flow-big-read-default-cap');
            try {
                await client.connect();
                SrpcByteStream.createSender(client).destroy();
                await delay(50);
                const download = await client.invoke('uDownload', { filename: 'big' });
                const receiver = SrpcByteStream.createReceiver(client, download.streamId);
                receiver.on('error', () => {});
                const got = deferred<number>();
                receiver.on('readable', () => {
                    const chunk = receiver.read(10 * MiB);
                    if (chunk) got.resolve(chunk.length);
                });
                assert.equal(await Promise.race([got.promise, delay(10_000).then(() => -1)]), 10 * MiB);
                assert.equal(receiver.destroyed, false);
            } finally {
                await harness.close();
            }
        });

        it('does not abort many slow well-behaved streams under a small client buffer cap', async () => {
            const harness = await createHarness();
            const count = 8;
            harness.server.registerMessageHandler('uDownload', (stream, _data) => {
                const sender = SrpcByteStream.createSender(stream);
                sender.on('error', () => {});
                setTimeout(() => void writePattern(sender, MiB).catch(() => {}), 300);
                return { streamId: sender.id, bytesTotal: MiB };
            });
            const client = harness.createClient('flow-many-slow', {}, secret, { maxBufferedBytes: MiB });
            try {
                await client.connect();
                SrpcByteStream.createSender(client).destroy();
                await delay(50);
                const receivers: SrpcByteStream[] = [];
                for (let i = 0; i < count; i++) {
                    const download = await client.invoke('uDownload', { filename: `slow${i}` });
                    const receiver = SrpcByteStream.createReceiver(client, download.streamId);
                    receiver.on('error', () => {});
                    receivers.push(receiver);
                }
                await delay(1_500);
                // count x one window exceeds the 1 MiB cap, yet nothing misbehaves.
                assert.ok(
                    receivers.every(receiver => !receiver.destroyed),
                    'slow streams must not be aborted'
                );
                for (const receiver of receivers) {
                    const result = verifyPattern(await collectChunks(receiver));
                    assert.deepEqual(result, { bytes: MiB, intact: true });
                }
            } finally {
                await harness.close();
            }
        });

        it('applies the configured maxBufferedBytes to negotiated client byte streams', async () => {
            const harness = await createHarness();
            const total = 16 * MiB;
            harness.server.registerMessageHandler('uDownload', (stream, _data) => {
                const sender = SrpcByteStream.createSender(stream); // created before the client confirmed flow control
                sender.on('error', () => {});
                // Start after the client attached its (paused) receiver.
                setTimeout(() => void writePattern(sender, total).catch(() => {}), 300);
                return { streamId: sender.id, bytesTotal: total };
            });
            const client = harness.createClient('flow-client-cap', {}, secret, { maxBufferedBytes: 2 * MiB });
            try {
                await client.connect();
                const download = await client.invoke('uDownload', { filename: 'big' });
                const receiver = SrpcByteStream.createReceiver(client, download.streamId);
                receiver.on('error', () => {});
                assert.equal(client.byteStream.flowControl, true);
                await delay(1_500);
                assert.equal(receiver.destroyed, true, 'the paused receiver must be aborted once it exceeds maxBufferedBytes');
                assert.ok(receiver.readableLength <= 2 * MiB + 64 * 1024, `buffered ${receiver.readableLength} bytes`);
            } finally {
                await harness.close();
            }
        });

        it('encodes credit frames as four big-endian bytes', () => {
            assert.deepEqual([...encodeByteStreamCredit(0x01020304)], [1, 2, 3, 4]);
            assert.equal(decodeByteStreamCredit(encodeByteStreamCredit(65536)), 65536);
            assert.equal(decodeByteStreamCredit(new Uint8Array(3)), undefined);
            assert.equal(decodeByteStreamCredit(new Uint8Array()), undefined);
        });
    });

    it('accepts raw v3 WebSocket clients using canonical signed query auth', async () => {
        const harness = await createHarness();
        harness.server.registerMessageHandler('uEcho', (_stream, data) => ({
            message: `Echo: ${data.message}`
        }));

        try {
            const response = await invokeRawWebSocketEcho(harness.port, 'raw-client', 'Hello via raw WS');
            assert.deepEqual(response, { message: 'Echo: Hello via raw WS' });
        } finally {
            await harness.close();
        }
    });

    it('accepts legacy protocol-v2 clients end-to-end', async () => {
        const harness = await createHarness();
        harness.server.registerMessageHandler('uEcho', (_stream, data) => ({
            message: `Echo: ${data.message}`
        }));

        try {
            const response = await invokeRawWebSocketEcho(
                harness.port,
                'legacy-v2-echo-client',
                'Hello from the original v2 client',
                createLegacyV2WebSocketUrl(harness.port, 'legacy-v2-echo-client')
            );
            assert.deepEqual(response, { message: 'Echo: Hello from the original v2 client' });
        } finally {
            await harness.close();
        }
    });

    it('claims matched upgrades so later upgrade listeners do not touch SRPC sockets', async () => {
        const harness = await createHarness();
        let laterListenerCalls = 0;
        harness.httpServer.on('upgrade', () => {
            laterListenerCalls++;
        });

        const client = harness.createClient('client-upgrade-claim');

        try {
            await client.connect();
            assert.equal(laterListenerCalls, 0);
        } finally {
            await harness.close();
        }
    });

    it('rejects unmatched app-level WebSocket upgrades', async () => {
        const harness = await createHarness();

        try {
            await assertUnmatchedUpgradeRejected(harness.port);
        } finally {
            await harness.close();
        }
    });

    it('dedupes and unregisters explicit httpServer upgrade handlers', async () => {
        const httpServer = createServer();
        await listenHttpServer(httpServer);
        const before = httpServer.rawListeners('upgrade').length;

        const first = new SrpcServer<SrpcMeta, ClientMessage, ServerMessage>({
            logger: createLogger('SrpcExternalOne'),
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            wsPath: '/external-srpc',
            httpServer
        });
        const afterFirst = httpServer.rawListeners('upgrade').length;

        const second = new SrpcServer<SrpcMeta, ClientMessage, ServerMessage>({
            logger: createLogger('SrpcExternalTwo'),
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            wsPath: '/external-srpc',
            httpServer
        });

        try {
            assert.equal(httpServer.rawListeners('upgrade').length, afterFirst);
            second.close();
            assert.equal(httpServer.rawListeners('upgrade').length, afterFirst);
            first.close();
            assert.equal(httpServer.rawListeners('upgrade').length, before);
        } finally {
            first.close();
            second.close();
            await closeHttpServer(httpServer);
        }
    });

    it('does not reject upgrades claimed by other handlers', async () => {
        const httpServer = createServer();
        httpServer.on('upgrade', (request, socket) => {
            if (request.url?.startsWith('/other')) {
                setTimeout(() => {
                    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
                    setTimeout(() => socket.end(), 1100).unref();
                }, 20).unref();
            }
        });
        const srpcServer = new SrpcServer<SrpcMeta, ClientMessage, ServerMessage>({
            logger: createLogger('SrpcOtherUpgrade'),
            clientMessage: JsonMessage,
            serverMessage: JsonMessage,
            wsPath: '/srpc',
            httpServer
        });
        await listenHttpServer(httpServer);
        const port = (httpServer.address() as AddressInfo).port;
        const socket = new Socket();

        try {
            await new Promise<void>((resolve, reject) => {
                socket.once('error', reject);
                socket.connect(port, '127.0.0.1', resolve);
            });
            const response = new Promise<string>(resolve => {
                const chunks: Buffer[] = [];
                socket.on('data', data => chunks.push(Buffer.from(data)));
                socket.once('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
            });
            socket.write('GET /other HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');

            const text = await response;
            assert.match(text, /^HTTP\/1\.1 101/);
            assert.doesNotMatch(text, /400 Bad Request/);
        } finally {
            socket.destroy();
            srpcServer.close();
            await closeHttpServer(httpServer);
        }
    });

    it('bounds pending byte-stream receivers and propagates local receiver aborts', async () => {
        const destroys: Array<{ streamId: number; error?: unknown }> = [];
        const stream = createFakeByteStreamable(destroys);

        SrpcByteStream.writeReceiver(stream, 10, Buffer.alloc(2 * 1024 * 1024 + 1));
        const oversizedReceiver = SrpcByteStream.createReceiver(stream, 10);
        const oversizedError = await streamError(oversizedReceiver);

        assert.match(oversizedError.message, /exceeded max buffered bytes/);

        destroys.length = 0;
        const receiver = SrpcByteStream.createReceiver(stream, 12);
        receiver.on('error', () => {});
        receiver.destroy(new Error('stop upload'));
        await streamClosed(receiver);

        assert.equal(destroys.length, 1);
        assert.equal(destroys[0].streamId, 12);
        assert.match(String(destroys[0].error), /stop upload/);
    });

    it('fails write, finish, and destroy deterministically at the pending receiver ID cap', () => {
        for (const operation of ['write', 'finish', 'destroy'] as const) {
            const stream = createFakeByteStreamable([]);
            for (let index = 0; index < 1_024; index++) {
                SrpcByteStream.finishReceiver(stream, index * 2 + 1);
            }
            const overflowId = 2_049;
            assert.throws(() => {
                if (operation === 'write') SrpcByteStream.writeReceiver(stream, overflowId, Buffer.from('must-not-drop'));
                else if (operation === 'finish') SrpcByteStream.finishReceiver(stream, overflowId);
                else SrpcByteStream.destroySubstream(stream, overflowId);
            }, /Too many pending sRPC byte stream receivers/);
            assert.equal(getByteStreamInfo(stream).pendingReceivers.size, 1_024);
        }
    });

    it('fences a real server stream when an unknown byte-stream operation exceeds the receiver ID cap', () => {
        for (const operation of ['write', 'finish', 'destroy'] as const) {
            const parent = createFakeByteStreamable([]);
            let revoked = false;
            const stream = Object.assign(parent, {
                id: `overflow-${operation}`,
                clientId: 'overflow-client',
                lastPingAt: 1,
                isActivated: true,
                $queue: new Map(),
                resolveByteStream: () => {
                    if (revoked) throw new Error('SRPC stream generation is revoked');
                    return parent.byteStream;
                }
            }) as any;
            for (let index = 0; index < 1_024; index++) {
                SrpcByteStream.finishReceiver(stream, index * 2 + 1);
            }
            const overflowId = 2_049;
            const byteStreamOperation =
                operation === 'write'
                    ? { streamId: overflowId, write: { chunk: Buffer.from('must-not-drop') } }
                    : operation === 'finish'
                      ? { streamId: overflowId, finish: {} }
                      : { streamId: overflowId, destroy: {} };
            const server = Object.create(SrpcServer.prototype) as any;
            server.options = {
                clientMessage: {
                    decode: () => ({ byteStreamOperation })
                }
            };
            server.logger = { warn: () => {} };
            server.isStreamDispatchAvailable = () => !revoked;
            server.backpressuredByteStreams = new WeakMap();
            server.backpressuredByteStreamBytes = new WeakMap();
            server.closeStreamWithError = (_stream: unknown, cause: string, reason: string) => {
                assert.equal(cause, 'badArg');
                assert.equal(reason, 'Invalid message format');
                revoked = true;
                stream.lastPingAt = -1;
            };

            server.handleWsMessage(stream, Buffer.alloc(0));
            assert.equal(revoked, true);
            assert.throws(() => SrpcByteStream.createReceiver(stream, overflowId), /generation is revoked/);
        }
    });

    it('retains a clean pending remote destroy as distinct terminal state without echoing it', async () => {
        const destroys: Array<{ streamId: number; error?: unknown }> = [];
        const stream = createFakeByteStreamable(destroys);
        SrpcByteStream.writeReceiver(stream, 11, Buffer.from('discarded'));
        SrpcByteStream.destroySubstream(stream, 11);
        const pending = getByteStreamInfo(stream).pendingReceivers.get(11);
        assert.equal(pending.destroyed, true);
        assert.equal(pending.destroyedError, undefined);
        assert.equal(pending.chunks.length, 0);

        const receiver = SrpcByteStream.createReceiver(stream, 11);
        await streamClosed(receiver);
        assert.equal((receiver as any).remotelyDestroyed, true);
        assert.equal(destroys.length, 0);

        const emptyReason = createFakeByteStreamable([]);
        SrpcByteStream.destroySubstream(emptyReason, 13, '');
        const emptyReceiver = SrpcByteStream.createReceiver(emptyReason, 13);
        assert.equal((await streamError(emptyReceiver)).message, '');
    });

    it('allows attached receivers to absorb relay backpressure until their bounded buffer is full', async () => {
        const destroys: Array<{ streamId: number; error?: unknown }> = [];
        const stream = createFakeByteStreamable(destroys);
        const receiver = SrpcByteStream.createReceiver(stream, 14);
        const server = Object.create(SrpcServer.prototype) as SrpcServer;
        (server as any).backpressuredByteStreams = new WeakMap();
        (server as any).backpressuredByteStreamBytes = new WeakMap();

        const chunk = Buffer.alloc(receiver.readableHighWaterMark);
        for (let index = 0; index <= 512 && !receiver.destroyed; index++) {
            (server as any).handleByteSubstreamOperation(stream, {
                streamId: 14,
                write: { chunk }
            });
        }
        await streamClosed(receiver);

        assert.equal(receiver.destroyed, true);
        assert.equal(destroys.length, 1);
        assert.equal(destroys[0].streamId, 14);
    });

    it('bounds aggregate attached receiver bytes until buffered data is consumed', async () => {
        const destroys: Array<{ streamId: number; error?: unknown }> = [];
        const stream = createFakeByteStreamable(destroys);
        const server = Object.create(SrpcServer.prototype) as SrpcServer;
        (server as any).backpressuredByteStreams = new WeakMap();
        (server as any).backpressuredByteStreamBytes = new WeakMap();
        stream.byteStream.receiverBufferChanged = (streamId, bufferedBytes) =>
            (server as any).updateByteStreamBufferedBytes(stream, streamId, bufferedBytes);
        const first = SrpcByteStream.createReceiver(stream, 20);
        const second = SrpcByteStream.createReceiver(stream, 22);
        const rejected = SrpcByteStream.createReceiver(stream, 24);
        rejected.on('error', () => {});

        for (const streamId of [20, 22, 24]) {
            (server as any).handleByteSubstreamOperation(stream, {
                streamId,
                write: { chunk: Buffer.alloc(3 * 1024 * 1024) }
            });
        }
        await streamClosed(rejected);

        assert.equal(rejected.destroyed, true);
        assert.equal(
            destroys.some(entry => entry.streamId === 24),
            true
        );
        assert.equal(
            [...((server as any).backpressuredByteStreamBytes.get(stream) as Map<number, number>).values()].reduce(
                (total, bytes) => total + bytes,
                0
            ),
            6 * 1024 * 1024
        );

        (server as any).handleByteSubstreamOperation(stream, { streamId: 20, finish: {} });
        first.resume();
        await finished(first, { writable: false });
        assert.equal((server as any).backpressuredByteStreamBytes.get(stream)?.has(20) ?? false, false);

        const replacement = SrpcByteStream.createReceiver(stream, 26);
        replacement.on('error', () => {});
        (server as any).handleByteSubstreamOperation(stream, {
            streamId: 26,
            write: { chunk: Buffer.alloc(3 * 1024 * 1024) }
        });
        assert.equal(replacement.destroyed, false);

        second.destroy();
        replacement.destroy();
        await Promise.all([streamClosed(second), streamClosed(replacement)]);
    });

    it('keeps a server receiver open while it remains below the aggregate buffer limit', async () => {
        const destroys: Array<{ streamId: number; error?: unknown }> = [];
        const stream = createFakeByteStreamable(destroys);
        const server = Object.create(SrpcServer.prototype) as SrpcServer;
        (server as any).backpressuredByteStreams = new WeakMap();
        (server as any).backpressuredByteStreamBytes = new WeakMap();
        stream.byteStream.receiverBufferChanged = (streamId, bufferedBytes) =>
            (server as any).updateByteStreamBufferedBytes(stream, streamId, bufferedBytes);
        const receiver = SrpcByteStream.createReceiver(stream, 28);
        receiver.on('error', () => {});
        const chunkBytes = receiver.readableHighWaterMark * 2;
        const write = (bytes: number) =>
            (server as any).handleByteSubstreamOperation(stream, {
                streamId: 28,
                write: { chunk: Buffer.alloc(bytes) }
            });

        write(chunkBytes);
        assert.equal((server as any).backpressuredByteStreams.get(stream)?.has(28), true);
        assert.equal(receiver.read(receiver.readableHighWaterMark)?.length, receiver.readableHighWaterMark);
        assert.equal((server as any).backpressuredByteStreams.get(stream)?.has(28) ?? false, false);

        write(chunkBytes);
        assert.equal(receiver.destroyed, false);
        write(1);
        assert.equal(receiver.destroyed, false);
        receiver.destroy();
        await streamClosed(receiver);
    });

    it('keeps a client receiver open while it remains below the aggregate buffer limit', async () => {
        const parent = createFakeByteStreamable([]);
        parent.byteStream.remoteSenderIdParity = 0;
        const client = Object.create(SrpcClient.prototype) as any;
        client.generation = 7;
        client.clientOptions = { maxBufferedBytes: 8 * 1024 * 1024 };
        client.byteStreamPressureByGeneration = new Map();
        client.resolveByteStream = () => parent.byteStream;
        parent.byteStream.receiverBufferChanged = (streamId, bufferedBytes) => client.updateByteStreamBufferedBytes(7, streamId, bufferedBytes);
        const receiver = SrpcByteStream.createReceiver(client, 2);
        receiver.on('error', () => {});
        const chunkBytes = receiver.readableHighWaterMark * 2;
        const write = (bytes: number) =>
            client.handleByteStreamOperation(7, {
                streamId: 2,
                write: { chunk: Buffer.alloc(bytes) }
            });

        write(chunkBytes);
        assert.equal(receiver.destroyed, false);
        assert.equal(client.byteStreamPressureByGeneration.get(7).backpressured.has(2), true);
        assert.equal(receiver.read(receiver.readableHighWaterMark)?.length, receiver.readableHighWaterMark);
        assert.equal(client.byteStreamPressureByGeneration.get(7).backpressured.has(2), false);

        write(chunkBytes);
        assert.equal(receiver.destroyed, false);
        write(1);
        assert.equal(receiver.destroyed, false);
        assert.equal(client.byteStreamPressureByGeneration.get(7).backpressured.has(2), true);
        receiver.destroy();
        await streamClosed(receiver);
    });

    it('rejects mixed and malformed byte-stream operations', () => {
        const stream = createFakeByteStreamable([]);
        const server = Object.create(SrpcServer.prototype) as any;
        const client = Object.create(SrpcClient.prototype) as any;
        client.resolveByteStream = () => stream.byteStream;

        for (const operation of [
            { streamId: 1, write: { chunk: Buffer.alloc(0) }, finish: {} },
            { streamId: 1, write: {} },
            { streamId: 1, write: 0 },
            { streamId: 1, finish: [] },
            { streamId: 1, finish: false },
            { streamId: 1, destroy: '' },
            { streamId: 1, destroy: { error: 42 } }
        ]) {
            assert.equal(server.validRemoteByteStreamOperation(stream, operation), false);
            assert.equal(client.validRemoteByteStreamOperation(operation), false);
        }
    });

    it('preserves abort errors for attached byte-stream receivers', async () => {
        const stream = createFakeByteStreamable([]);
        const receiver = SrpcByteStream.createReceiver(stream, 16);
        const error = new Error('remote upload cancelled');
        const observed = streamError(receiver);

        SrpcByteStream.abortReceiver(stream, 16, error);

        assert.strictEqual(await observed, error);
    });

    it('enforces total pending byte-stream buffering limits', async () => {
        const stream = createFakeByteStreamable([]);

        SrpcByteStream.writeReceiver(stream, 100, Buffer.alloc(1024 * 1024));
        SrpcByteStream.writeReceiver(stream, 101, Buffer.alloc(1024 * 1024));
        SrpcByteStream.writeReceiver(stream, 102, Buffer.alloc(1));

        const overLimitReceiver = SrpcByteStream.createReceiver(stream, 102);
        const error = await streamError(overLimitReceiver);

        assert.match(error.message, /exceeded max buffered bytes/);
    });

    it('bounds retained remote destroy errors and accounts them as pending receiver bytes', async () => {
        const stream = createFakeByteStreamable([]);
        SrpcByteStream.destroySubstream(stream, 104, 'é'.repeat(1024 * 1024));
        const info = getByteStreamInfo(stream);

        assert.equal(info.pendingReceiverBytes > 0, true);
        assert.equal(info.pendingReceiverBytes <= 1024, true);

        const receiver = SrpcByteStream.createReceiver(stream, 104);
        const error = await streamError(receiver);
        assert.equal(Buffer.byteLength(error.message) <= 1024, true);
        assert.equal(info.pendingReceiverBytes, 0);
    });

    it('rejects writes after attached and pending receiver finishes without pushing after EOF', async () => {
        const attached = createFakeByteStreamable([]);
        const receiver = SrpcByteStream.createReceiver(attached, 106);
        const attachedError = streamError(receiver);
        SrpcByteStream.finishReceiver(attached, 106);
        assert.equal(SrpcByteStream.writeReceiver(attached, 106, Buffer.from('late')), false);
        assert.match((await attachedError).message, /received data after finish/);

        const pending = createFakeByteStreamable([]);
        SrpcByteStream.writeReceiver(pending, 108, Buffer.alloc(1024 * 1024));
        SrpcByteStream.finishReceiver(pending, 108);
        assert.equal(SrpcByteStream.writeReceiver(pending, 108, Buffer.from('late')), false);
        const pendingInfo = getByteStreamInfo(pending);
        assert.equal(pendingInfo.pendingReceiverChunkBytes, 0);
        assert.equal(pendingInfo.pendingReceiverBytes <= 1024, true);
        const pendingReceiver = SrpcByteStream.createReceiver(pending, 108);
        assert.match((await streamError(pendingReceiver)).message, /received data after finish/);
    });

    it('fails byte-stream writes when the parent stream is not writable', async () => {
        const stream = createFakeByteStreamable([]);
        stream.byteStream.write = () => false;
        const sender = SrpcByteStream.createSender(stream);
        sender.on('error', () => {});

        const error = await new Promise<Error>((resolve, reject) => {
            sender.write(Buffer.from('drop'), err => {
                if (err) resolve(err);
                else reject(new Error('write unexpectedly succeeded'));
            });
        });

        assert.match(error.message, /not writable/);
    });

    it('does not let delayed old-generation cleanup remove a reused stream ID', async () => {
        const parent = createFakeByteStreamable([]);
        const oldSender = SrpcByteStream.createSender(parent);
        assert.equal(oldSender.id, 1);

        SrpcByteStream.init(parent, { startId: 1, step: 2 });
        const currentSender = SrpcByteStream.createSender(parent);
        assert.equal(currentSender.id, oldSender.id);

        oldSender.destroy();
        await streamClosed(oldSender);

        assert.equal(SrpcByteStream.hasSender(parent, currentSender.id), true);
        currentSender.destroy();
        await streamClosed(currentSender);
    });

    it('waits for async parent byte-stream writes before acknowledging chunks', async () => {
        const stream = createFakeByteStreamable([]);
        const writeGate = deferred<void>();
        stream.byteStream.write = () => writeGate.promise;
        const sender = SrpcByteStream.createSender(stream);
        let callbackCalled = false;

        const writeDone = new Promise<void>((resolve, reject) => {
            sender.write(Buffer.from('delayed'), err => {
                callbackCalled = true;
                if (err) reject(err);
                else resolve();
            });
        });

        await delay(5);
        assert.equal(callbackCalled, false);

        writeGate.resolve();
        await writeDone;

        assert.equal(callbackCalled, true);
    });

    it('propagates async parent byte-stream write failures', async () => {
        const stream = createFakeByteStreamable([]);
        stream.byteStream.write = () => Promise.reject(new Error('send failed'));
        const sender = SrpcByteStream.createSender(stream);
        sender.on('error', () => {});

        const error = await new Promise<Error>((resolve, reject) => {
            sender.write(Buffer.from('drop'), err => {
                if (err) resolve(err);
                else reject(new Error('write unexpectedly succeeded'));
            });
        });

        assert.match(error.message, /send failed/);
    });

    it('releases sender registrations after a successful terminal finish and propagates false terminal writes', async () => {
        const parent = createFakeByteStreamable([]);
        const sender = SrpcByteStream.createSender(parent);
        const finishedSender = new Promise<void>(resolve => sender.once('finish', resolve));
        sender.end(Buffer.from('done'));
        await finishedSender;
        assert.equal(SrpcByteStream.hasSender(parent, sender.id), false);
        assert.equal(SrpcByteStream.hasTerminalSender(parent, sender.id), true);
        assert.throws(() => SrpcByteStream.createReceiver(parent, sender.id), /recently finished local sender/);

        const server = Object.create(SrpcServer.prototype) as any;
        server.backpressuredByteStreams = new WeakMap();
        server.backpressuredByteStreamBytes = new WeakMap();
        server.handleByteSubstreamOperation(parent, { streamId: sender.id, destroy: { error: 'late destroy' } });
        assert.equal(SrpcByteStream.hasTerminalSender(parent, sender.id), false);

        parent.byteStream.finish = () => false;
        const rejected = SrpcByteStream.createSender(parent);
        rejected.on('error', () => {});
        rejected.end();
        const error = await streamError(rejected);
        assert.match(error.message, /not writable/);
        assert.equal(SrpcByteStream.hasTerminalSender(parent, rejected.id), false);
    });

    it('validates direct receiver construction and custom sender allocator collisions', async () => {
        const direct = createFakeByteStreamable([]);
        direct.byteStream.remoteSenderIdParity = 1;
        assert.throws(() => SrpcByteStream.createReceiver(direct, 0), /Invalid stream ID/);
        assert.throws(() => SrpcByteStream.createReceiver(direct, undefined as any), /Invalid stream ID/);
        assert.throws(() => new SrpcByteStream(direct, -1), /Invalid stream ID/);
        assert.throws(() => new SrpcByteStream(direct, Number.MAX_SAFE_INTEGER), /Invalid stream ID/);
        assert.throws(() => new SrpcByteStream(direct, 2), /Invalid remote sender stream ID/);
        const receiver = new SrpcByteStream(direct, 1);
        assert.throws(() => new SrpcByteStream(direct, 1), /already exists/);

        const allocated = createFakeByteStreamable([]);
        const activeSender = SrpcByteStream.createSender(allocated);
        allocated.byteStream.allocateSenderId = () => activeSender.id;
        assert.throws(() => SrpcByteStream.createSender(allocated), /colliding/);

        const receiverCollision = SrpcByteStream.createReceiver(allocated, 3);
        allocated.byteStream.allocateSenderId = () => receiverCollision.id;
        assert.throws(() => SrpcByteStream.createSender(allocated), /colliding/);

        const wrongParity = createFakeByteStreamable([]);
        wrongParity.byteStream.remoteSenderIdParity = 1;
        wrongParity.byteStream.allocateSenderId = () => 1;
        assert.throws(() => SrpcByteStream.createSender(wrongParity), /colliding/);

        const terminalCollision = createFakeByteStreamable([]);
        const finishedSender = SrpcByteStream.createSender(terminalCollision);
        const finished = new Promise<void>(resolve => finishedSender.once('finish', resolve));
        finishedSender.end();
        await finished;
        terminalCollision.byteStream.allocateSenderId = () => finishedSender.id;
        assert.throws(() => SrpcByteStream.createSender(terminalCollision), /colliding/);

        receiver.destroy();
        activeSender.destroy();
        receiverCollision.destroy();
        await Promise.all([streamClosed(receiver), streamClosed(activeSender), streamClosed(receiverCollision)]);
    });

    it('enforces the terminal sender bound while an active sender transitions to finished', async () => {
        const parent = createFakeByteStreamable([]);
        const sender = SrpcByteStream.createSender(parent);
        const info = getByteStreamInfo(parent);
        const expiresAt = Date.now() + 60_000;
        for (let index = 0; index < 65_536; index++) info.terminalSenders.set(index + 100, expiresAt);
        const errorPromise = streamError(sender);
        const closedPromise = streamClosed(sender);

        sender.end();

        assert.match((await errorPromise).message, /Too many recently finished/);
        assert.equal(info.terminalSenders.size, 65_536);
        await closedPromise;
    });

    it('rejects an unspecified or unsupported protocol version by default', async () => {
        const harness = await createHarness();
        harness.server.registerMessageHandler('uEcho', (_stream, data) => ({ message: data.message }));
        try {
            const unspecified = new URL(createSignedRawWebSocketUrl(harness.port, 'unspecified-protocol'));
            unspecified.searchParams.delete('pv');
            await assertWebSocketRejected(unspecified.toString(), 400);

            const unsupported = new URL(createSignedRawWebSocketUrl(harness.port, 'unsupported-protocol'));
            unsupported.searchParams.set('pv', '5');
            await assertWebSocketRejected(unsupported.toString(), 400);

            const mismatchedSignature = new URL(createSignedRawWebSocketUrl(harness.port, 'v4-mismatched-signature'));
            mismatchedSignature.searchParams.set('pv', '4');
            await assertWebSocketRejected(mismatchedSignature.toString(), 403);
        } finally {
            await harness.close();
        }
    });

    it('uses the configured protocol version when a handshake omits pv', async () => {
        const harness = await createHarness({ defaultUnspecifiedProtocolVersion: 1 });
        const connected = deferred<SrpcStream<SrpcMeta>>();
        harness.server.setClientAuthorizer(() => true);
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        const url = `ws://127.0.0.1:${harness.port}/srpc-test?id=${randomUUID()}&cid=legacy-client&appv=1`;
        const client = new WebSocket(url);

        try {
            await waitForWebSocketOpen(client);
            const stream = await connected.promise;
            assert.equal(stream.protocolVersion, 1);
            await waitForCondition(() => stream.isActivated, 1_000, 'Legacy stream was not activated without a ping response');
        } finally {
            client.close();
            await harness.close();
        }
    });

    it('authenticates an unmarked protocol-v3 handshake using the configured protocol version', async () => {
        const harness = await createHarness({ defaultUnspecifiedProtocolVersion: 3 });
        const connected = deferred<SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        const url = new URL(createSignedRawWebSocketUrl(harness.port, 'unmarked-v3-client'));
        url.searchParams.delete('pv');
        const client = new WebSocket(url);

        try {
            await waitForWebSocketOpen(client);
            assert.equal((await connected.promise).protocolVersion, 3);
        } finally {
            client.close();
            await harness.close();
        }
    });

    it('selects the authentication format from the protocol version', async () => {
        const harness = await createHarness();
        const connected = new Map<string, SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => {
            connected.set(stream.clientId, stream);
        });
        const v3 = new URL(createSignedRawWebSocketUrl(harness.port, 'protocol-v3-auth-client'));
        const v2 = new URL(createLegacyV2WebSocketUrl(harness.port, 'protocol-v2-auth-client'));
        const v4 = new URL(createSignedRawWebSocketUrl(harness.port, 'protocol-v4-auth-client', Date.now(), undefined, false, '', 4));
        const v3Client = new WebSocket(v3);
        const v2Client = new WebSocket(v2);
        const v4Client = new WebSocket(v4);

        try {
            await Promise.all([waitForWebSocketOpen(v3Client), waitForWebSocketOpen(v2Client), waitForWebSocketOpen(v4Client)]);
            await waitForCondition(() => connected.size === 3, 1_000, 'Expected all legacy authentication handshakes to connect');
            assert.equal(connected.get('protocol-v3-auth-client')?.protocolVersion, 3);
            assert.equal(connected.get('protocol-v2-auth-client')?.protocolVersion, 2);
            assert.equal(connected.get('protocol-v4-auth-client')?.protocolVersion, 4);
        } finally {
            v3Client.close();
            v2Client.close();
            v4Client.close();
            await harness.close();
        }
    });

    it('accepts _v as a fallback and gives pv precedence', async () => {
        const harness = await createHarness();
        const connected = new Map<string, SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => {
            connected.set(stream.clientId, stream);
        });
        const legacyVersion = new URL(createSignedRawWebSocketUrl(harness.port, 'legacy-version-client'));
        legacyVersion.searchParams.delete('pv');
        legacyVersion.searchParams.set('_v', '3');
        const preferredVersion = new URL(createSignedRawWebSocketUrl(harness.port, 'preferred-version-client'));
        preferredVersion.searchParams.set('_v', '2');
        const legacyClient = new WebSocket(legacyVersion);
        const preferredClient = new WebSocket(preferredVersion);

        try {
            await Promise.all([waitForWebSocketOpen(legacyClient), waitForWebSocketOpen(preferredClient)]);
            await waitForCondition(() => connected.size === 2, 1_000, 'Expected both compatibility handshakes to connect');
            assert.equal(connected.get('legacy-version-client')?.protocolVersion, 3);
            assert.equal(connected.get('preferred-version-client')?.protocolVersion, 3);
        } finally {
            legacyClient.close();
            preferredClient.close();
            await harness.close();
        }
    });

    it('normalizes legacy m-- handshake metadata', async () => {
        const harness = await createHarness();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        const url = new URL(createSignedRawWebSocketUrl(harness.port, 'legacy-metadata-client'));
        url.searchParams.delete('testEnv');
        url.searchParams.set('m--testEnv', 'testapp-ws');
        const client = new WebSocket(url);

        try {
            await waitForWebSocketOpen(client);
            assert.deepEqual((await connected.promise).meta, { testEnv: 'testapp-ws' });
        } finally {
            client.close();
            await harness.close();
        }
    });

    it('accepts _supersede as a fallback', async () => {
        const harness = await createHarness();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        const url = new URL(createSignedRawWebSocketUrl(harness.port, 'legacy-supersede-client', Date.now(), undefined, true));
        url.searchParams.delete('supersede');
        url.searchParams.set('_supersede', '1');
        const client = new WebSocket(url);

        try {
            await waitForWebSocketOpen(client);
            assert.equal((await connected.promise).supersede, true);
        } finally {
            client.close();
            await harness.close();
        }
    });

    it('accepts legacy protocol-v2 authentication while new clients use protocol v5', async () => {
        const harness = await createHarness();
        const connected = new Map<string, SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => {
            connected.set(stream.clientId, stream);
        });
        const client = harness.createClient('v5-client');
        const legacyV2 = new WebSocket(createLegacyV2WebSocketUrl(harness.port, 'legacy-v2-client'));

        try {
            await Promise.all([client.connect(), waitForWebSocketOpen(legacyV2)]);
            await waitForCondition(() => connected.size === 2, 1_000, 'Expected both protocol versions to connect');
            assert.equal(connected.get('v5-client')?.protocolVersion, 5);
            assert.equal(connected.get('legacy-v2-client')?.protocolVersion, 2);
        } finally {
            legacyV2.close();
            await harness.close();
        }
    });

    it('replay protects legacy protocol-v2 credentials', async () => {
        const harness = await createHarness();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        const consumed: Array<[string, string]> = [];
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        harness.server.setAuthNonceConsumer((principal, token) => {
            consumed.push([principal, token]);
            return true;
        });
        const url = new URL(createLegacyV2WebSocketUrl(harness.port, 'legacy-replay-client'));
        const client = new WebSocket(url);

        try {
            await waitForWebSocketOpen(client);
            const stream = await connected.promise;
            assert.deepEqual([...(stream.capabilities ?? [])], []);
            assert.deepEqual(consumed, [['legacy-replay-client', url.searchParams.get('id')!]]);
            await assertWebSocketRejected(url.toString(), 403);
            assert.equal(consumed.length, 1);
        } finally {
            client.terminate();
            await harness.close();
        }
    });

    it('allows legacy protocol-v1 clients to replace a duplicate client ID', async () => {
        const harness = await createHarness({ defaultUnspecifiedProtocolVersion: 1 });
        const disconnected = deferred<SrpcDisconnectCause>();
        harness.server.setClientAuthorizer(() => true);
        harness.server.registerDisconnectHandler((_stream, cause) => disconnected.resolve(cause));
        const legacyUrl = (id: string, version?: 1) =>
            `ws://127.0.0.1:${harness.port}/srpc-test?id=${id}&cid=legacy-duplicate&appv=1${version === 1 ? '&pv=1' : ''}`;
        const first = new WebSocket(legacyUrl(randomUUID()));
        let second: WebSocket | undefined;

        try {
            await waitForWebSocketOpen(first);
            await waitForCondition(() => harness.server.streamsByClientId.has('legacy-duplicate'), 1_000, 'First legacy stream was not activated');
            second = new WebSocket(legacyUrl(randomUUID(), 1));
            await waitForWebSocketOpen(second);
            assert.equal(await disconnected.promise, 'supersede');
            assert.equal(harness.server.streamsByClientId.get('legacy-duplicate')?.protocolVersion, 1);
        } finally {
            first.terminate();
            second?.terminate();
            await harness.close();
        }
    });

    it('activates after sending the ordered initial ping without waiting for a pong', async () => {
        const harness = await createHarness();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        const receivedInitialPing = deferred<void>();
        harness.server.setClientAuthorizer(() => true);
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        const url = `ws://127.0.0.1:${harness.port}/srpc-test?id=${randomUUID()}&cid=no-initial-pong&appv=1&pv=2`;
        const client = new WebSocket(url);

        client.on('message', data => {
            const message = JsonMessage.decode(webSocketDataToBuffer(data)) as ServerMessage;
            if (message.pingPong) receivedInitialPing.resolve();
        });

        try {
            await waitForWebSocketOpen(client);
            const stream = await connected.promise;
            await receivedInitialPing.promise;
            await waitForCondition(() => stream.isActivated, 1_000, 'Stream was not activated without a ping response');
            assert.equal(stream.connected, true);
        } finally {
            client.close();
            await harness.close();
        }
    });

    it('rejects replayed v2 credentials and validates invocation timer bounds', async () => {
        const harness = await createHarness();
        const url = createSignedRawWebSocketUrl(harness.port, 'replay-client');
        try {
            const first = new WebSocket(url);
            await new Promise<void>((resolve, reject) => {
                first.once('open', resolve);
                first.once('error', reject);
            });
            first.close();
            await assertWebSocketRejected(url, 403);
            const client = harness.createClient('timer-client');
            assert.throws(() => client.invoke('uEcho', { message: 'x' }, 0), /safe positive integer/);
            assert.throws(() => client.invoke('uEcho', { message: 'x' }, 0x80000000), /safe positive integer/);
        } finally {
            await harness.close();
        }
    });

    it('bounds pending handshakes, active streams, client IDs, and client metadata', async () => {
        const harness = await createHarness({
            maxPendingHandshakes: 1,
            maxActiveStreams: 1,
            maxClientIdBytes: 16,
            maxClientMetadataBytes: 32
        });
        const entered = deferred<void>();
        const release = deferred<void>();
        let authorizationCalls = 0;
        harness.server.setClientAuthorizer(async () => {
            authorizationCalls++;
            if (authorizationCalls === 1) {
                entered.resolve();
                await release.promise;
            }
            return true;
        });
        const unsignedUrl = (clientId: string, metadata = '') =>
            `ws://127.0.0.1:${harness.port}/srpc-test?id=${randomUUID()}&cid=${encodeURIComponent(clientId)}&appv=1&pv=2${metadata}`;
        const first = new WebSocket(unsignedUrl('pending-client'));
        try {
            await entered.promise;
            await assertWebSocketRejected(unsignedUrl('second-client'), 503);
            release.resolve();
            await new Promise<void>((resolve, reject) => {
                first.once('open', resolve);
                first.once('error', reject);
            });
            await assertWebSocketRejected(unsignedUrl('active-limit'), 503);
        } finally {
            release.resolve();
            first.terminate();
            await harness.close();
        }

        const validationHarness = await createHarness({
            maxClientIdBytes: 8,
            maxClientMetadataBytes: 16
        });
        validationHarness.server.setClientAuthorizer(() => true);
        try {
            await assertWebSocketRejected(
                `ws://127.0.0.1:${validationHarness.port}/srpc-test?id=${randomUUID()}&cid=client-too-long&appv=1&pv=2`,
                400
            );
            await assertWebSocketRejected(
                `ws://127.0.0.1:${validationHarness.port}/srpc-test?id=${randomUUID()}&cid=short&appv=1&pv=2&large=${'x'.repeat(32)}`,
                400
            );
        } finally {
            await validationHarness.close();
        }
    });

    it('publishes a live stream only after connection handlers complete', async () => {
        const harness = await createHarness();
        const entered = deferred<SrpcStream<SrpcMeta>>();
        const release = deferred<void>();
        const client = harness.createClient('activation-order');
        harness.server.registerConnectionHandler(async stream => {
            assert.equal(stream.isActivated, false);
            assert.equal(await harness.server.resolveClient(stream.clientId), undefined);
            entered.resolve(stream);
            await release.promise;
        });

        try {
            const connecting = client.connect();
            const stream = await entered.promise;
            let connected = false;
            void connecting.then(() => {
                connected = true;
            });
            await delay(5);
            assert.equal(connected, false);
            release.resolve();
            await connecting;
            assert.equal(stream.isActivated, true);
            assert.equal(await harness.server.resolveClient(stream.clientId), stream);
        } finally {
            await harness.close();
        }
    });

    it('does not emit disconnect lifecycle callbacks for streams that never publish', async () => {
        const harness = await createHarness();
        const lifecycle: string[] = [];
        const observations: SrpcObservation[] = [];
        const unregister = registerSrpcObserver(entry => {
            if (entry.stream.clientId === 'never-published' && (entry.type === 'connection' || entry.type === 'disconnection')) {
                observations.push(entry);
            }
        });
        harness.server.registerConnectionHandler(() => {
            throw new Error('activation rejected');
        });
        harness.server.registerDisconnectHandler(stream => lifecycle.push(stream.clientId));
        const client = harness.createClient('never-published');

        try {
            await assert.rejects(client.connect(), /Connection failed/);
            await delay(20);
            assert.deepEqual(lifecycle, []);
            assert.deepEqual(observations, []);
        } finally {
            unregister();
            await harness.close();
        }
    });

    it('processes server requests during activation without publishing client connectivity', async () => {
        const harness = await createHarness();
        const invoked = deferred<{ response: { result: number; streamId?: number }; bytes: Buffer }>();
        const client = harness.createClient('activation-invoke');
        client.registerMessageHandler('dCompute', async data => {
            const sender = SrpcByteStream.createSender(client);
            const senderFinished = new Promise<void>((resolve, reject) => {
                sender.once('finish', resolve);
                sender.once('error', reject);
            });
            sender.end(Buffer.from('activation-stream'));
            await senderFinished;
            return {
                result: data.operation === 'square' ? data.number * data.number : data.number * 2,
                streamId: sender.id
            };
        });
        harness.server.registerConnectionHandler(async stream => {
            assert.equal(client.isConnected, false);
            assert.equal(stream.isActivated, false);
            const response = await harness.server.invoke(stream, 'dCompute', { number: 6, operation: 'square' }, 1_000);
            const receiver = SrpcByteStream.createReceiver(stream, response.streamId!);
            invoked.resolve({ response, bytes: await collectByteStream(receiver) });
        });

        try {
            const connecting = client.connect();
            assert.deepEqual(await invoked.promise, {
                response: { result: 36, streamId: 1 },
                bytes: Buffer.from('activation-stream')
            });
            assert.equal(client.isConnected, false);
            await connecting;
            assert.equal(client.isConnected, true);
        } finally {
            await harness.close();
        }
    });

    it('reports supersession when manual reconnect interrupts an in-flight request', async () => {
        const harness = await createHarness();
        const entered = deferred<void>();
        const release = deferred<void>();
        harness.server.registerMessageHandler('uSlow', async () => {
            entered.resolve();
            await release.promise;
            return { ok: true };
        });
        const client = harness.createClient('indeterminate-boundary');
        const serverEntered = deferred<void>();
        client.registerMessageHandler('dNotify', async () => {
            serverEntered.resolve();
            await release.promise;
            return { received: 1 };
        });
        const disconnectCauses: string[] = [];
        client.registerDisconnectHandler(cause => disconnectCauses.push(cause));

        try {
            await client.connect();
            const stream = harness.server.streamsByClientId.get('indeterminate-boundary')!;
            const serverRequest = harness.server.invoke(stream, 'dNotify', { message: 'pending' });
            const serverRejection = assert.rejects(serverRequest, error => {
                assert.ok(error instanceof SrpcStreamDisconnectedError);
                assert.equal(error.disconnectCause, 'supersede');
                return true;
            });
            await serverEntered.promise;
            const request = client.invoke('uSlow', { delayMs: 1 }, 5_000);
            await entered.promise;
            const reconnect = client.connect({ supersede: true });
            assert.deepEqual(disconnectCauses, ['supersede']);
            await assert.rejects(request, error => {
                assert.ok(error instanceof SrpcStreamDisconnectedError);
                assert.equal(error.disconnectCause, 'supersede');
                return true;
            });
            await Promise.all([reconnect, serverRejection]);
            assert.equal(client.isConnected, true);
            await delay(20);
            assert.deepEqual(disconnectCauses, ['supersede']);
        } finally {
            release.resolve();
            await harness.close();
        }
    });

    it('rejects sender creation from a delayed stale handler generation', async () => {
        const harness = await createHarness();
        const entered = deferred<void>();
        const release = deferred<void>();
        const staleError = deferred<Error>();
        const connected = deferred<SrpcStream<SrpcMeta>>();
        harness.server.registerConnectionHandler(stream => connected.resolve(stream));
        const client = harness.createClient('stale-handler', {}, secret, { enableReconnect: true });
        client.registerMessageHandler('dCompute', async () => {
            entered.resolve();
            await release.promise;
            try {
                SrpcByteStream.createSender(client);
            } catch (error) {
                staleError.resolve(error as Error);
            }
            return { result: 1 };
        });

        try {
            await client.connect();
            const stream = await connected.promise;
            void harness.server.invoke(stream, 'dCompute', { number: 1, operation: 'square' }, 5_000).catch(() => {});
            await entered.promise;
            stream.$ws.terminate();
            await waitForCondition(() => client.isConnected === false, 1_000, 'client did not enter reconnect state');
            await waitForCondition(() => client.isConnected === true, 3_000, 'client did not reconnect');
            release.resolve();
            assert.match((await staleError.promise).message, /stale handler generation/);
        } finally {
            release.resolve();
            await harness.close();
        }
    });

    it('validates byte-stream roles while allowing remote destroy of a local sender', async () => {
        const stream = createFakeByteStreamable([]);
        SrpcByteStream.init(stream, { startId: 2, step: 2 });
        stream.byteStream.remoteSenderIdParity = 1;
        const sender = SrpcByteStream.createSender(stream);
        assert.equal(sender.id, 2);
        assert.throws(() => SrpcByteStream.createReceiver(stream, 2), /Invalid remote sender stream ID/);

        const server = Object.create(SrpcServer.prototype) as any;
        assert.equal(server.validRemoteByteStreamOperation(stream, { streamId: sender.id, destroy: {} }), true);
        assert.equal(server.validRemoteByteStreamOperation(stream, { streamId: sender.id, write: { chunk: Buffer.alloc(0) } }), false);

        SrpcByteStream.init(stream, { startId: 4, step: 2 });
        const localSender = SrpcByteStream.createSender(stream);
        assert.equal(server.validRemoteByteStreamOperation(stream, { streamId: localSender.id, destroy: {} }), true);
        assert.equal(server.validRemoteByteStreamOperation(stream, { streamId: localSender.id, finish: {} }), false);
        assert.equal(server.validRemoteByteStreamOperation(stream, { streamId: 6, destroy: {} }), false);

        class ExternallyRoutedServer extends SrpcServer<SrpcMeta, ClientMessage, ServerMessage> {
            protected override hasExternalByteStreamSender(candidate: SrpcStream<SrpcMeta>, streamId: number): boolean {
                return candidate === (stream as unknown as SrpcStream<SrpcMeta>) && streamId === 6;
            }
        }
        const externallyRouted = Object.create(ExternallyRoutedServer.prototype) as any;
        assert.equal(externallyRouted.validRemoteByteStreamOperation(stream, { streamId: 6, destroy: {} }), true);
        assert.equal(externallyRouted.validRemoteByteStreamOperation(stream, { streamId: 8, destroy: {} }), false);
        assert.equal(externallyRouted.validRemoteByteStreamOperation(stream, { streamId: 6, finish: {} }), false);
        sender.destroy();
        localSender.destroy();
        await Promise.all([streamClosed(sender), streamClosed(localSender)]);
    });

    it('supports an explicit canonical-auth audience and code-unit metadata ordering', async () => {
        const harness = await createHarness();
        (harness.server as any).options.authAudience = 'srpc-workers';
        const accepted = harness.createClient('audience-ok', { ä: 'last', z: 'first' }, secret, { authAudience: 'srpc-workers' });
        const rejected = harness.createClient('audience-bad');
        try {
            await accepted.connect();
            await assert.rejects(rejected.connect(), /Connection failed|Unexpected server response|Failed authentication/);

            const signer = new SrpcClient<ClientMessage, ServerMessage>(
                createLogger('SrpcCanonicalAuth'),
                `ws://127.0.0.1:${harness.port}/srpc-test`,
                JsonMessage,
                JsonMessage,
                'canonical-order',
                { ä: 'last', z: 'first' },
                secret,
                { enableReconnect: false, authAudience: 'srpc-workers', byteStreamFlowControl: false }
            );
            (signer as any).streamId = randomUUID();
            const signedUrl = new URL((signer as any).generateWsUrl());
            assert.equal(signedUrl.searchParams.get('~p'), '5');
            assert.equal(signedUrl.searchParams.get('pv'), null);
            assert.equal(signedUrl.searchParams.get('~c'), 'sender-announcements');
            assert.equal(signedUrl.searchParams.get('ä'), 'last');
            const expectedCanonical = JSON.stringify({
                version: 5,
                path: '/srpc-test',
                audience: 'srpc-workers',
                appv: signedUrl.searchParams.get('~v'),
                ts: signedUrl.searchParams.get('~t'),
                nonce: signedUrl.searchParams.get('~i'),
                id: signedUrl.searchParams.get('~i'),
                cid: 'canonical-order',
                protocol: '5',
                supersede: '0',
                capabilities: 'sender-announcements',
                metadata: { z: 'first', ä: 'last' },
                appId: ''
            });
            assert.equal(signedUrl.searchParams.get('~s'), createHmac('sha256', secret).update(expectedCanonical).digest('hex'));
        } finally {
            await harness.close();
        }
    });

    it('bounds replay state fairly by principal and consults an atomic shared nonce consumer', async () => {
        const harness = await createHarness();
        const replayCache = (harness.server as any).authReplayNoncesByPrincipal as Map<string, Map<string, number>>;
        const nonce = randomUUID();
        const first = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'nonce-principal-a', Date.now(), nonce));
        const second = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'nonce-principal-b', Date.now(), nonce));
        let fairClient: WebSocket | undefined;
        let saturatedClient: WebSocket | undefined;
        try {
            await Promise.all([waitForWebSocketOpen(first), waitForWebSocketOpen(second)]);
            first.close();
            second.close();

            replayCache.clear();
            const expiresAt = Date.now() + 60_000;
            const noisyPrincipal = new Map<string, number>();
            for (let index = 0; index < 256; index++) noisyPrincipal.set(`nonce-${index}`, expiresAt);
            replayCache.set('noisy-principal', noisyPrincipal);
            await assertWebSocketRejected(createSignedRawWebSocketUrl(harness.port, 'noisy-principal'), 403);

            fairClient = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'fair-principal'));
            await waitForWebSocketOpen(fairClient);
            assert.equal(replayCache.get('noisy-principal')?.size, 256);
            assert.equal(replayCache.get('fair-principal')?.size, 1);

            replayCache.clear();
            for (let index = 0; index < 256; index++) {
                replayCache.set(`saturated-principal-${index}`, new Map([[`nonce-${index}`, expiresAt]]));
            }
            const acceptedByShared: string[] = [];
            harness.server.setAuthNonceConsumer(principal => {
                acceptedByShared.push(principal);
                return true;
            });
            saturatedClient = new WebSocket(createSignedRawWebSocketUrl(harness.port, 'principal-after-local-saturation'));
            await waitForWebSocketOpen(saturatedClient);
            assert.deepEqual(acceptedByShared, ['principal-after-local-saturation']);
            assert.equal(replayCache.size, 256);
            assert.equal(replayCache.has('principal-after-local-saturation'), true);

            const consumed: Array<[string, string, number]> = [];
            harness.server.setAuthNonceConsumer((principal, consumedNonce, consumedExpiresAt) => {
                consumed.push([principal, consumedNonce, consumedExpiresAt]);
                return false;
            });
            await assertWebSocketRejected(createSignedRawWebSocketUrl(harness.port, 'shared-replay'), 403);
            assert.equal(consumed.length, 1);
            assert.equal(consumed[0][0], 'shared-replay');
            assert.equal(typeof consumed[0][1], 'string');
            assert.equal(consumed[0][2] > Date.now(), true);
        } finally {
            first.terminate();
            second.terminate();
            fairClient?.terminate();
            saturatedClient?.terminate();
            await harness.close();
        }
    });
});

function createTrafficLoggingFixture(peer: 'server' | 'client', logTraffic: SrpcClientOptions['logTraffic']) {
    const entries: unknown[][] = [];
    const instance = Object.create(peer === 'server' ? SrpcServer.prototype : SrpcClient.prototype) as any;
    instance.logger = {
        info: (...messages: unknown[]) => entries.push(messages),
        warn() {},
        error() {},
        debug() {}
    };
    const stream = { id: 'stream-id', clientId: 'client-id' };
    instance.options = { logTraffic };
    instance.clientOptions = { logTraffic };
    instance.clientId = stream.clientId;
    const identifiers = peer === 'server' ? { streamId: stream.id, clientId: stream.clientId } : { clientId: stream.clientId };
    return {
        entries,
        identifiers,
        logTraffic(direction: 'inbound' | 'outbound', message: BaseMessage) {
            if (peer === 'server') instance.logTraffic(stream, direction, message);
            else instance.logTraffic(direction, message);
        }
    };
}

async function createMtlsHarness(t: TestContext, rejectUnauthorized = true) {
    const fixtures = join(process.cwd(), 'tests', 'fixtures');
    const cert = readFileSync(join(fixtures, 'srpc-mtls.crt'));
    const credentials = { cert, key: readFileSync(join(fixtures, 'http-tls.key')), ca: cert };
    const https = createHttpsServer({ ...credentials, requestCert: true, rejectUnauthorized });
    const server = new SrpcServer<SrpcMeta, ClientMessage, ServerMessage>({
        logger: createLogger('SrpcMtlsTest'),
        clientMessage: JsonMessage,
        serverMessage: JsonMessage,
        wsPath: '/srpc-test',
        httpServer: https,
        getTlsClientId: socket => {
            const cn = socket.getPeerCertificate()?.subject?.CN;
            if (typeof cn === 'string') return cn;
        }
    });
    t.after(async () => {
        server.close();
        await new Promise<void>((resolve, reject) => https.close(error => (error ? reject(error) : resolve())));
    });

    const listening = once(https, 'listening');
    https.listen(0, '127.0.0.1');
    await listening;
    const { port } = https.address() as AddressInfo;
    return { server, https, url: `wss://localhost:${port}/srpc-test`, credentials };
}

async function createHarness(serverOptions: Partial<ISrpcServerOptions<ClientMessage, ServerMessage>> = {}) {
    process.env.APP_ENV = 'test';
    const app = createApp({
        config: SrpcTestConfig,
        enableHealthcheck: false,
        frameworkConfig: { port: 0 }
    });
    const server = new SrpcServer<SrpcMeta, ClientMessage, ServerMessage>({
        logger: createLogger('SrpcTest'),
        clientMessage: JsonMessage,
        serverMessage: JsonMessage,
        wsPath: '/srpc-test',
        ...serverOptions
    });
    server.setClientKeyFetcher(clientId => (clientId ? secret : false));

    const httpServer = await app.http.listen(0, '127.0.0.1');
    const port = (httpServer.address() as AddressInfo).port;
    const clients: SrpcClient<ClientMessage, ServerMessage>[] = [];

    return {
        app,
        server,
        httpServer,
        port,
        createClient(
            clientId: string,
            meta: SrpcMeta = {},
            clientSecret = secret,
            clientOptions?: SrpcClientOptions,
            codecs = { clientMessage: JsonMessage, serverMessage: JsonMessage }
        ) {
            const client = new SrpcClient<ClientMessage, ServerMessage>({
                logger: createLogger(`SrpcClient:${clientId}`),
                uri: `ws://127.0.0.1:${port}/srpc-test`,
                ...codecs,
                clientId,
                clientMeta: meta,
                clientSecret,
                enableReconnect: false,
                ...clientOptions
            });
            clients.push(client);
            return client;
        },
        async close() {
            for (const client of clients) client.disconnect();
            server.close();
            await app.stop();
        }
    };
}

// Supply proto3 scalar defaults while leaving the PingPong payload untouched.
function withEnvelopeDefaults<T extends BaseMessage>(codec: SrpcMessageFns<T>): SrpcMessageFns<T> {
    return {
        encode: message => codec.encode({ ...message, requestId: message.requestId ?? '', reply: message.reply ?? false }),
        decode: input => codec.decode(input)
    };
}

function createPingPongClient() {
    const client = new SrpcClient<ClientMessage, ServerMessage>(
        createLogger('SrpcPingPongClient'),
        'ws://127.0.0.1/srpc',
        JsonMessage,
        JsonMessage,
        'ping-pong-client',
        {},
        secret,
        { enableReconnect: false }
    ) as any;
    const sent: ClientMessage[] = [];
    const closes: Array<[number, string]> = [];
    const ws = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: (data: Buffer) => sent.push(JsonMessage.decode(data)),
        close: (code: number, reason: string) => closes.push([code, reason]),
        on() {}
    };
    let connections = 0;
    let timeoutClears = 0;
    client.ws = ws;
    client.generation = 1;
    client.registerConnectionHandler(() => connections++);
    return {
        client,
        sent,
        closes,
        connectionCount: () => connections,
        timeoutClearCount: () => timeoutClears,
        async receive(message: ServerMessage, initial = false) {
            const data = encodeRawSrpcMessage(message);
            if (initial) client.handleInitialHandshake(ws, 1, data, () => timeoutClears++);
            else await client.handleMessage(ws, 1, data);
        }
    };
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function listenHttpServer(server: ReturnType<typeof createServer>): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
}

function closeHttpServer(server: ReturnType<typeof createServer>): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close(error => {
            if (error) reject(error);
            else resolve();
        });
    });
}

async function collectChunks(stream: SrpcByteStream): Promise<Buffer[]> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    return chunks;
}

async function collectByteStream(stream: SrpcByteStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks);
}

function invokeRawWebSocketEcho(
    port: number,
    clientId: string,
    message: string,
    url = createSignedRawWebSocketUrl(port, clientId)
): Promise<NonNullable<ServerMessage['uEchoResponse']>> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        const requestId = randomUUID();
        const pongBuffer = encodeRawSrpcMessage<ClientMessage>({ pingPong: {} });
        const requestBuffer = encodeRawSrpcMessage<ClientMessage>({
            requestId,
            uEchoRequest: { message }
        });
        let requestSent = false;
        let finished = false;

        const timeout = setTimeout(() => finish(new Error('Raw WebSocket SRPC test timed out')), 1000);

        const finish = (error?: Error, response?: NonNullable<ServerMessage['uEchoResponse']>) => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            ws.removeAllListeners();
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000);
            if (error) reject(error);
            else resolve(response!);
        };

        ws.once('error', error => finish(error instanceof Error ? error : new Error(String(error))));
        ws.once('close', code => {
            if (!finished) finish(new Error(`WebSocket closed before SRPC response (code: ${code})`));
        });
        ws.on('message', data => {
            const decoded = JsonMessage.decode(webSocketDataToBuffer(data)) as ServerMessage;

            if (decoded.pingPong) {
                ws.send(pongBuffer);
                if (!requestSent) {
                    requestSent = true;
                    ws.send(requestBuffer);
                }
                return;
            }

            if (decoded.reply && decoded.requestId === requestId && decoded.uEchoResponse) {
                finish(undefined, decoded.uEchoResponse);
            }
        });
    });
}

function createSignedRawWebSocketUrl(
    port: number,
    clientId: string,
    timestamp = Date.now(),
    nonceOverride?: string,
    supersede = false,
    capabilities = '',
    protocolVersion: 3 | 4 = 3
): string {
    const appv = '0.0.0';
    const ts = String(timestamp);
    const id = randomUUID();
    const nonce = nonceOverride ?? randomUUID();
    const metadata = { testEnv: 'testapp-ws' };
    const path = '/srpc-test';
    const signature = createHmac('sha256', secret)
        .update(
            JSON.stringify({
                version: 2,
                path,
                audience: path,
                appv,
                ts,
                nonce,
                id,
                cid: clientId,
                protocol: String(protocolVersion),
                supersede: supersede ? '1' : '0',
                capabilities,
                metadata
            })
        )
        .digest('hex');
    const params = new URLSearchParams({
        appv,
        ts,
        id,
        cid: clientId,
        signature,
        testEnv: 'testapp-ws',
        nonce,
        aud: path,
        pv: String(protocolVersion),
        ...(capabilities ? { cap: capabilities } : {}),
        ...(supersede ? { supersede: '1' } : {})
    });
    return `ws://127.0.0.1:${port}/srpc-test?${params.toString()}`;
}

function createLegacyV2WebSocketUrl(port: number, clientId: string, timestamp = Date.now()): string {
    const appv = '0.0.0';
    const ts = String(timestamp);
    const id = randomUUID();
    const signature = createHmac('sha256', secret).update(`1\n${appv}\n${ts}\n${id}\n${clientId}\n`).digest('hex');
    const params = new URLSearchParams({ appv, ts, id, cid: clientId, signature, _v: '2' });
    return `ws://127.0.0.1:${port}/srpc-test?${params.toString()}`;
}

function createSignedCompactWebSocketUrl(port: number, nonce: string): string {
    const path = '/srpc-test';
    const appv = '0.0.0';
    const ts = String(Date.now());
    const id = randomUUID();
    const cid = 'raw-compact-client';
    const appId = 'raw-compact-app';
    const signed = JSON.stringify({
        version: 5,
        path,
        audience: path,
        appv,
        ts,
        nonce,
        id,
        cid,
        protocol: '5',
        supersede: '0',
        capabilities: '',
        metadata: {},
        appId
    });
    const signature = createHmac('sha256', secret).update(signed).digest('hex');
    const query = new URLSearchParams({
        '~p': '5',
        '~a': appId,
        '~v': appv,
        '~t': ts,
        '~i': id,
        '~o': nonce,
        '~n': cid,
        '~d': path,
        '~s': signature
    });
    return `ws://127.0.0.1:${port}${path}?${query}`;
}

function waitForWebSocketOpen(ws: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
}

function assertWebSocketRejected(url: string, expectedStatus: number, options?: WebSocket.ClientOptions): Promise<void> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, options);
        const timeout = setTimeout(() => {
            ws.terminate();
            reject(new Error('WebSocket rejection timed out'));
        }, 1_000);

        ws.once('unexpected-response', (_request, response) => {
            clearTimeout(timeout);
            response.resume();
            if (response.statusCode === expectedStatus) resolve();
            else reject(new Error(`Expected WebSocket status ${expectedStatus}, received ${response.statusCode}`));
        });
        ws.once('open', () => {
            clearTimeout(timeout);
            ws.close();
            reject(new Error('WebSocket unexpectedly connected'));
        });
        ws.once('error', () => {
            // `unexpected-response` carries the HTTP status for authentication failures.
        });
    });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
            timeout.unref?.();
        })
    ]);
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(message);
        await delay(5);
    }
}

function encodeRawSrpcMessage<T>(message: T): Buffer {
    const encoded = JsonMessage.encode(message);
    const bytes = 'finish' in encoded ? encoded.finish() : encoded;
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
}

function webSocketDataToBuffer(data: WebSocket.RawData): Buffer {
    if (Buffer.isBuffer(data)) return data;
    if (Array.isArray(data)) return Buffer.concat(data);
    return Buffer.from(data);
}

function assertUnmatchedUpgradeRejected(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const req = httpRequest({
            hostname: '127.0.0.1',
            port,
            path: '/missing-srpc',
            headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': Buffer.from(randomUUID()).toString('base64')
            }
        });
        const timeout = setTimeout(() => {
            req.destroy();
            reject(new Error('Unmatched upgrade test timed out'));
        }, 3000);

        req.on('upgrade', () => {
            clearTimeout(timeout);
            reject(new Error('Upgrade should not have succeeded for unmatched path'));
        });
        req.on('response', res => {
            clearTimeout(timeout);
            res.resume();
            if (res.statusCode === 400) resolve();
            else reject(new Error(`Expected unmatched upgrade status 400 but got ${res.statusCode}`));
        });
        req.on('error', () => {
            clearTimeout(timeout);
            resolve();
        });
        req.end();
    });
}

function createFakeByteStreamable(destroys: Array<{ streamId: number; error?: unknown }>): IByteStreamable {
    const disconnectHandlers = new Set<() => void>();
    return {
        byteStream: {
            parentStreamId: 'fake-parent',
            write: () => true,
            finish: () => {},
            destroy: (streamId: number, error?: unknown) => {
                destroys.push({ streamId, error });
            },
            attachDisconnectHandler: (handler: () => void) => {
                disconnectHandlers.add(handler);
            },
            detachDisconnectHandler: (handler: () => void) => {
                disconnectHandlers.delete(handler);
            },
            getBufferedAmount: () => 0
        }
    };
}

function getByteStreamInfo(stream: IByteStreamable): any {
    const symbol = Object.getOwnPropertySymbols(stream.byteStream).find(candidate => candidate.description === 'ByteStreamInfo');
    assert.ok(symbol);
    return (stream.byteStream as any)[symbol];
}

function streamError(stream: SrpcByteStream): Promise<Error> {
    return new Promise(resolve => {
        stream.once('error', error => resolve(error));
    });
}

function streamClosed(stream: SrpcByteStream): Promise<void> {
    return new Promise(resolve => {
        stream.once('close', resolve);
    });
}

function bytesReplacer(_key: string, value: unknown): unknown {
    if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
    if (isBufferJson(value)) return { $bytes: Buffer.from(value.data).toString('base64') };
    return value;
}

function bytesReviver(_key: string, value: unknown): unknown {
    if (value && typeof value === 'object' && '$bytes' in value && typeof value.$bytes === 'string') {
        return Buffer.from(value.$bytes, 'base64');
    }
    return value;
}

function isBufferJson(value: unknown): value is { type: 'Buffer'; data: number[] } {
    return (
        !!value && typeof value === 'object' && (value as { type?: unknown }).type === 'Buffer' && Array.isArray((value as { data?: unknown }).data)
    );
}
