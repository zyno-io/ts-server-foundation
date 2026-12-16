import { Duplex } from 'node:stream';

import { encodeSrpcMessage, type BaseMessage, type SrpcMessageFns } from './types';

const ByteStreamInfo = Symbol('ByteStreamInfo');

interface IByteStreamInfo {
    receivers: Map<number, SrpcByteStream>;
    senders: Map<number, SrpcByteStream>;
    nextId: number;
    step: number;
    pendingReceivers?: Map<number, IPendingReceiver>;
    pendingReceiverBytes: number;
    pendingReceiverChunkBytes: number;
    terminalSenders: Map<number, number>;
    transport?: IByteStream;
    closedReceivers?: Map<number, IClosedReceiver>;
}

/** Bounded tombstone for a receiver that is gone, so late frames are dropped and late attachers learn the outcome. */
interface IClosedReceiver {
    expiresAt: number;
    /** Set when the stream failed; a receiver attached afterwards is destroyed with this outcome. */
    failed?: { error?: Error };
}

interface IPendingReceiver {
    chunks: Buffer[];
    bytes: number;
    errorBytes: number;
    finished: boolean;
    destroyed: boolean;
    destroyedError?: Error;
    /** The remote sender was already told to stop, so it must not be told again. */
    peerNotified?: boolean;
    timeout?: ReturnType<typeof setTimeout>;
}

export interface IByteStream {
    [ByteStreamInfo]?: IByteStreamInfo;
    write(streamId: number, data: unknown): boolean | void | Promise<boolean | void>;
    finish(streamId: number): boolean | void | Promise<boolean | void>;
    destroy(streamId: number, err?: unknown): boolean | void | Promise<boolean | void>;
    attachDisconnectHandler(handler: () => void): void;
    detachDisconnectHandler(handler: () => void): void;
    getBufferedAmount(): number;
    parentStreamId: string;
    allocateSenderId?(): number;
    attachReceiver?(streamId: number): void | Promise<void>;
    announceSender?(streamId: number): void;
    receiverBufferChanged?(streamId: number, bufferedBytes: number): void;
    /** Emits transport-owned byte-stream diagnostics when enabled by the owner. */
    logDebug?(message: string, data?: Record<string, unknown>): void;
    /** Parity owned by senders on the remote endpoint. */
    remoteSenderIdParity?: 0 | 1;
    /**
     * True when both peers negotiated credit-based flow control. Senders then stop at their window until
     * the receiver returns credits through `sendCredit`, so a slow reader only slows its own stream.
     */
    flowControl?: boolean;
    /**
     * Whether receivers on this transport destroy a stream whose sender exceeds its window. Defaults to true.
     * A client cannot know whether a server-created stream started before the server enabled flow control, so
     * it relies on its aggregate buffer cap instead.
     */
    enforceFlowControlWindow?: boolean;
    /** Returns `bytes` of window to the remote sender of `streamId`. Required when `flowControl` is set. */
    sendCredit?(streamId: number, bytes: number): boolean | void | Promise<boolean | void>;
}

/** Capability advertised by clients and servers that implement byte-stream flow control. */
export const ByteStreamFlowControlCapability = 'byte-stream-flow-control';

/**
 * Sent once by a client (as a `write` frame on stream ID 0) after it saw the server confirm the capability.
 * The server enables flow control for the connection only on receipt, so both sides always agree.
 */
export const ByteStreamFlowControlConfirmation = new Uint8Array([0x46, 0x43, 0x01, 0x00]);

export function isByteStreamFlowControlConfirmation(streamId: unknown, chunk: Uint8Array): boolean {
    return (
        streamId === 0 &&
        chunk.byteLength === ByteStreamFlowControlConfirmation.byteLength &&
        ByteStreamFlowControlConfirmation.every((byte, index) => chunk[index] === byte)
    );
}

export function byteStreamFlowControlConfirmation<T extends BaseMessage>(): T {
    return { byteStreamOperation: { streamId: 0, write: { chunk: new Uint8Array(ByteStreamFlowControlConfirmation) } } } as T;
}

export function supportsByteStreamFlowControl<T extends BaseMessage>(codec: SrpcMessageFns<T>): boolean {
    try {
        const encoded = encodeSrpcMessage(codec, byteStreamFlowControlConfirmation<T>());
        const op = codec.decode(encoded).byteStreamOperation;
        return !!op && op.write?.chunk instanceof Uint8Array && isByteStreamFlowControlConfirmation(op.streamId, op.write.chunk);
    } catch {
        return false;
    }
}

/** Response header on the WebSocket upgrade through which a server confirms the capabilities it will honor. */
export const SrpcCapabilitiesHeader = 'x-srpc-capabilities';

/** Initial per-stream window in bytes. Both peers use this fixed value, so it is part of the protocol. */
export const ByteStreamFlowControlWindowBytes = 256 * 1024;
const FLOW_CONTROL_GRANT_THRESHOLD = ByteStreamFlowControlWindowBytes / 4;
const FLOW_CONTROL_MAX_FRAME_BYTES = 64 * 1024;
const FLOW_CONTROL_MAX_READ_BYTES = 16 * 1024 * 1024;

/** Encodes a credit grant as the payload of a byte-stream `write` frame sent by the receiver. */
export function encodeByteStreamCredit(bytes: number): Uint8Array {
    const frame = Buffer.alloc(4);
    frame.writeUInt32BE(Math.min(Math.max(0, Math.floor(bytes)), 0xffffffff));
    return frame;
}

export function decodeByteStreamCredit(chunk: Uint8Array): number | undefined {
    return chunk.byteLength === 4 ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).readUInt32BE(0) : undefined;
}

export interface IByteStreamable {
    byteStream: IByteStream;
    /** Resolve a context-pinned transport, or reject a stale async context. */
    resolveByteStream?(): IByteStream;
}

export function byteStreamDestroyReason(error: unknown): string | undefined {
    if (error === undefined) return undefined;
    return error instanceof Error ? error.message : String(error);
}

const PENDING_RECEIVER_MAX_BYTES = 2 * 1024 * 1024;
const PENDING_RECEIVER_MAX_CHUNK_TOTAL_BYTES = 2 * 1024 * 1024;
const PENDING_RECEIVER_MAX_COUNT = 1024;
const PENDING_RECEIVER_TTL_MS = 5000;
const MaxByteStreamId = 0x7fffffff;
const PENDING_DESTROY_ERROR_MAX_BYTES = 1024;
const PENDING_RECEIVER_MAX_TOTAL_BYTES = PENDING_RECEIVER_MAX_CHUNK_TOTAL_BYTES + PENDING_RECEIVER_MAX_COUNT * PENDING_DESTROY_ERROR_MAX_BYTES;
const TERMINAL_SENDER_TTL_MS = 60_000;
const TERMINAL_SENDER_MAX_COUNT = 65_536;
const CLOSED_RECEIVER_TTL_MS = 60_000;
const CLOSED_RECEIVER_MAX_COUNT = 65_536;

export class SrpcByteStream extends Duplex {
    private readonly _id: number;
    /** The transport generation this substream was created against. */
    private readonly transport: IByteStream;
    private readonly isSender: boolean;
    private cleaned = false;
    private remotelyDestroyed = false;
    private remoteFinished = false;
    private localFinished = false;
    private readonly flowControlled: boolean;
    // Sender side: bytes the remote receiver still allows, and the write waiting for more.
    private credits = 0;
    private flowWrite?: { chunk: Buffer; offset: number; callback: (error?: Error | null) => void };
    private flowSending = false;
    // Receiver side: cumulative bytes received from, and returned to, the remote sender.
    private receivedBytes = 0;
    private grantedBytes = 0;
    // Receiver side: failing is scheduled (or constructing), so later chunks are ignored and errors can reach late listeners.
    private failing = false;
    private constructing = false;

    get id(): number {
        return this._id;
    }

    constructor(stream: IByteStreamable, id = 0) {
        super();
        this.transport = stream.resolveByteStream?.() ?? stream.byteStream;
        this.flowControlled = this.transport.flowControl === true && typeof this.transport.sendCredit === 'function';
        if (this.flowControlled) this.credits = ByteStreamFlowControlWindowBytes;
        SrpcByteStream.ensureTransportInfo(this.transport);
        this.transport.attachDisconnectHandler(this.handleDisconnect);

        const info = this.transport[ByteStreamInfo]!;
        if (id === 0) {
            if (this.transport.allocateSenderId) {
                try {
                    this._id = this.transport.allocateSenderId();
                } catch (error) {
                    this.transport.detachDisconnectHandler(this.handleDisconnect);
                    throw error;
                }
            } else {
                this._id = info.nextId;
                info.nextId += info.step;
            }
            if (!Number.isSafeInteger(this._id) || this._id <= 0 || this._id > MaxByteStreamId) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error('sRPC byte stream ID space exhausted');
            }
            pruneTerminalSenders(info);
            if (info.terminalSenders.size >= TERMINAL_SENDER_MAX_COUNT) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error('Too many recently finished sRPC byte streams');
            }
            if (
                info.senders.has(this._id) ||
                info.receivers.has(this._id) ||
                info.pendingReceivers?.has(this._id) ||
                info.terminalSenders.has(this._id) ||
                (this.transport.remoteSenderIdParity != null && this._id % 2 === this.transport.remoteSenderIdParity)
            ) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error(`Invalid or colliding sRPC byte stream sender ID ${this._id}`);
            }
            this.isSender = true;
            info.senders.set(this._id, this);
            logByteStream(this.transport, this._id, true, 'SRPC byte-stream sender created');
            try {
                this.transport.announceSender?.(this._id);
            } catch (error) {
                info.senders.delete(this._id);
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw error;
            }
        } else {
            if (!Number.isSafeInteger(id) || id <= 0 || id > MaxByteStreamId) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error('Invalid stream ID');
            }
            pruneTerminalSenders(info);
            if (this.transport.remoteSenderIdParity != null && id % 2 !== this.transport.remoteSenderIdParity) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error('Invalid remote sender stream ID');
            }
            if (info.senders.has(id)) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error(`Stream ${id} collides with a local sender`);
            }
            if (info.terminalSenders.has(id)) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error(`Stream ${id} collides with a recently finished local sender`);
            }
            if (info.receivers.has(id)) {
                this.transport.detachDisconnectHandler(this.handleDisconnect);
                throw new Error(`Stream ${id} already exists`);
            }
            this._id = id;
            this.isSender = false;
            info.receivers.set(this._id, this);
            logByteStream(this.transport, this._id, false, 'SRPC byte-stream receiver created');
            this.constructing = true;
            this.flushPendingReceiver(info);
            this.constructing = false;
            this.on('end', () => this.cleanup());
            const closed = takeFailedClosedReceiver(info, this._id);
            if (closed && !this.destroyed && !this.failing) {
                // The upload already failed and expired while no handler was attached; surface that now.
                this.remotelyDestroyed = true;
                this.failStream(closed.error, true);
                return;
            }
            if (this.transport.attachReceiver) {
                Promise.resolve(this.transport.attachReceiver(this._id)).catch(error => {
                    this.destroy(error instanceof Error ? error : new Error(String(error)));
                });
            }
        }
    }

    static init(stream: IByteStreamable, options: { startId: number; step: number }) {
        const existing = stream.byteStream[ByteStreamInfo];
        if (existing) clearPendingReceivers(existing);
        stream.byteStream[ByteStreamInfo] = {
            receivers: new Map(),
            senders: new Map(),
            nextId: options.startId,
            step: options.step,
            pendingReceiverBytes: 0,
            pendingReceiverChunkBytes: 0,
            terminalSenders: new Map(),
            transport: stream.byteStream
        };
    }

    static createReceiver(stream: IByteStreamable, id: number): SrpcByteStream {
        if (!Number.isSafeInteger(id) || id <= 0 || id > MaxByteStreamId) throw new Error('Invalid stream ID');
        return new SrpcByteStream(stream, id);
    }

    static createSender(stream: IByteStreamable): SrpcByteStream {
        return new SrpcByteStream(stream);
    }

    static reserveSenderIds(stream: IByteStreamable, count: number): number[] {
        if (!Number.isSafeInteger(count) || count < 1 || count > 65_536) {
            throw new Error('Invalid sRPC byte stream ID reservation count');
        }
        const info = SrpcByteStream.ensureInfo(stream);
        const ids: number[] = [];
        for (let i = 0; i < count; i++) {
            pruneTerminalSenders(info);
            while (
                info.senders.has(info.nextId) ||
                info.receivers.has(info.nextId) ||
                info.pendingReceivers?.has(info.nextId) ||
                info.terminalSenders.has(info.nextId) ||
                (stream.byteStream.remoteSenderIdParity != null && info.nextId % 2 === stream.byteStream.remoteSenderIdParity)
            ) {
                info.nextId += info.step;
            }
            if (!Number.isSafeInteger(info.nextId) || info.nextId <= 0 || info.nextId > MaxByteStreamId) {
                throw new Error('sRPC byte stream ID space exhausted');
            }
            ids.push(info.nextId);
            info.nextId += info.step;
        }
        return ids;
    }

    static hasReceiver(stream: IByteStreamable, id: number): boolean {
        return SrpcByteStream.ensureInfo(stream).receivers.has(id);
    }

    static hasSender(stream: IByteStreamable, id: number): boolean {
        return SrpcByteStream.ensureInfo(stream).senders.has(id);
    }

    static hasTerminalSender(stream: IByteStreamable, id: number): boolean {
        const info = SrpcByteStream.ensureInfo(stream);
        pruneTerminalSenders(info);
        return (info.terminalSenders.get(id) ?? 0) > Date.now();
    }

    static consumeTerminalSender(stream: IByteStreamable, id: number): boolean {
        const info = SrpcByteStream.ensureInfo(stream);
        if (!SrpcByteStream.hasTerminalSender(stream, id)) return false;
        info.terminalSenders.delete(id);
        return true;
    }

    /** Bytes the receivers of a transport may legitimately hold: what their senders were given credit for, at least one window each. */
    static getReceiveAllowanceBytes(stream: IByteStreamable): number {
        let total = 0;
        for (const receiver of SrpcByteStream.ensureInfo(stream).receivers.values()) {
            if (receiver.flowControlled) {
                // Bytes a sender pushed beyond the credit it was given are not legitimate, so they never raise the allowance.
                const excess = Math.max(0, receiver.receivedBytes - ByteStreamFlowControlWindowBytes - receiver.grantedBytes);
                total += Math.max(ByteStreamFlowControlWindowBytes, receiver.readableLength - excess);
            }
        }
        return total;
    }

    static getReceiverBufferedBytes(stream: IByteStreamable, id: number): number {
        return SrpcByteStream.ensureInfo(stream).receivers.get(id)?.readableLength ?? 0;
    }

    static writeReceiver(stream: IByteStreamable, id: number, data: unknown): boolean {
        const info = SrpcByteStream.ensureInfo(stream);
        const receiver = info.receivers.get(id);
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array);
        if (receiver) {
            if (receiver.remoteFinished) {
                logByteStream(stream.byteStream, id, false, 'Received data after an SRPC byte-stream finish');
                SrpcByteStream.abortReceiver(stream, id, new Error(`SRPC byte stream ${id} received data after finish`));
                return false;
            }
            const accepted = receiver.accept(chunk);
            receiver.notifyReceiverBufferChanged();
            return accepted;
        }

        if (isClosedReceiver(info, id)) return true;
        const pending = requirePendingReceiver(info, id);
        if (pending.destroyed) return false;
        if (pending.finished) {
            logByteStream(stream.byteStream, id, false, 'Received pending SRPC byte-stream data after finish');
            retainPendingError(info, pending, new Error(`SRPC byte stream ${id} received data after finish`));
            return false;
        }

        if (
            pending.bytes + chunk.length > PENDING_RECEIVER_MAX_BYTES ||
            info.pendingReceiverChunkBytes + chunk.length > PENDING_RECEIVER_MAX_CHUNK_TOTAL_BYTES ||
            info.pendingReceiverBytes + chunk.length > PENDING_RECEIVER_MAX_TOTAL_BYTES
        ) {
            logByteStream(stream.byteStream, id, false, 'Pending SRPC byte-stream receiver exceeded its buffer limit');
            const overflow = new Error('Pending receiver exceeded max buffered bytes');
            retainPendingError(info, pending, overflow);
            pending.chunks = [];
            // A flow-controlled sender waits for credit that will never come; tell it the stream is dead.
            releaseStalledSender(info, id, overflow, pending);
            return false;
        }

        pending.chunks.push(chunk);
        pending.bytes += chunk.length;
        info.pendingReceiverChunkBytes += chunk.length;
        info.pendingReceiverBytes += chunk.length;
        return true;
    }

    static abortReceiver(stream: IByteStreamable, id: number, error?: unknown): void {
        const info = SrpcByteStream.ensureInfo(stream);
        const receiver = info.receivers.get(id);
        if (receiver) {
            try {
                receiver.destroy(toError(error));
            } catch {}
            return;
        }
        // No receiver is attached: tell the peer at most once, and remember the failure for a late handler.
        if (isClosedReceiver(info, id)) return;
        const pending = getPendingReceiver(info, id);
        if (pending) {
            if (pending.peerNotified) return;
            pending.peerNotified = true;
            retainPendingDestroy(info, pending, toError(error));
        }
        try {
            void Promise.resolve(stream.byteStream.destroy(id, error)).catch(() => {});
        } catch {}
    }

    static finishReceiver(stream: IByteStreamable, id: number): void {
        const info = SrpcByteStream.ensureInfo(stream);
        const receiver = info.receivers.get(id);
        if (receiver) {
            receiver.remoteFinished = true;
            receiver.push(null);
            receiver.notifyReceiverBufferChanged();
            return;
        }

        if (isClosedReceiver(info, id)) return;
        const pending = requirePendingReceiver(info, id);
        if (pending.destroyed) return;
        pending.finished = true;
    }

    static destroySubstream(stream: IByteStreamable, id: number, err?: string): void {
        logByteStream(stream.byteStream, id, false, 'Received SRPC byte-stream destroy signal');
        const info = SrpcByteStream.ensureInfo(stream);
        const error = err !== undefined ? new Error(truncateUtf8(err, PENDING_DESTROY_ERROR_MAX_BYTES)) : undefined;
        const receiver = info.receivers.get(id);
        if (receiver) {
            receiver.remotelyDestroyed = true;
            try {
                receiver.destroy(error);
            } catch {}
            return;
        }

        const sender = info.senders.get(id);
        if (sender) {
            sender.remotelyDestroyed = true;
            try {
                sender.destroy(error);
            } catch {}
            return;
        }

        if (isClosedReceiver(info, id)) return;
        const pending = requirePendingReceiver(info, id);
        retainPendingDestroy(info, pending, error);
    }

    /** Applies a credit frame from the remote receiver. Unknown or finished streams are ignored. */
    static grantSender(stream: IByteStreamable, id: number, bytes: number): void {
        const sender = SrpcByteStream.ensureInfo(stream).senders.get(id);
        if (!sender?.flowControlled || bytes <= 0) return;
        sender.credits = Math.min(sender.credits + bytes, Number.MAX_SAFE_INTEGER);
        void sender.pumpFlowWrite();
    }

    /** Sends the pending `_write` chunk in window-sized frames, pausing whenever the receiver's window is exhausted. */
    private async pumpFlowWrite(): Promise<void> {
        if (this.flowSending) return;
        this.flowSending = true;
        try {
            for (let pending = this.flowWrite; pending; pending = this.flowWrite) {
                if (this.destroyed) {
                    this.flowWrite = undefined;
                    pending.callback(new Error(`SRPC byte stream ${this._id} was destroyed`));
                    return;
                }
                if (pending.offset >= pending.chunk.length) {
                    this.flowWrite = undefined;
                    pending.callback();
                    continue;
                }
                if (this.credits <= 0) return;
                const size = Math.min(this.credits, pending.chunk.length - pending.offset, FLOW_CONTROL_MAX_FRAME_BYTES);
                const frame = pending.chunk.subarray(pending.offset, pending.offset + size);
                this.credits -= size;
                pending.offset += size;
                const result = await Promise.resolve(this.transport.write(this._id, frame));
                if (this.flowWrite !== pending) return;
                if (result === false) {
                    this.flowWrite = undefined;
                    pending.callback(new Error(`SRPC byte stream ${this._id} is not writable`));
                    return;
                }
            }
        } catch (error) {
            const pending = this.flowWrite;
            this.flowWrite = undefined;
            pending?.callback(error instanceof Error ? error : new Error(String(error)));
        } finally {
            this.flowSending = false;
            // A grant that arrived while the final frame was in flight must not be lost.
            if (this.flowWrite && this.credits > 0 && !this.destroyed) void this.pumpFlowWrite();
        }
    }

    /** Pushes a received chunk, enforcing the flow-control window for negotiated transports. */
    private accept(chunk: Buffer): boolean {
        if (this.failing) return false;
        if (this.flowControlled && chunk.length > 0) {
            this.receivedBytes += chunk.length;
            if (this.transport.enforceFlowControlWindow !== false && this.receivedBytes - this.grantedBytes > ByteStreamFlowControlWindowBytes) {
                logByteStream(this.transport, this._id, false, 'SRPC byte-stream sender exceeded its flow-control window');
                this.failStream(new Error(`SRPC byte stream ${this._id} exceeded its flow-control window`));
                return false;
            }
        }
        return this.push(chunk);
    }

    /**
     * Destroys this stream with `error`. While the constructor is still running (or when `deferred`), the destroy runs
     * on the next tick so the caller can attach an 'error' listener synchronously after creating the receiver.
     */
    private failStream(error: Error | undefined, deferred = this.constructing): void {
        if (this.failing || this.destroyed) return;
        if (!deferred) {
            this.destroy(error);
            return;
        }
        this.failing = true;
        process.nextTick(() => this.destroy(error));
    }

    /**
     * `read(n)` returns null until n bytes are buffered, which can never happen when n exceeds the window the
     * sender is allowed to fill. Grant the shortfall up front (bounded) so such readers cannot deadlock.
     */
    private grantForLargeRead(size?: number): void {
        if (!this.flowControlled || this.isSender || this.cleaned || this.remoteFinished || this.destroyed) return;
        if (size === undefined || !Number.isFinite(size) || size <= this.readableLength) return;
        const wanted = size - this.readableLength;
        const remainingCredit = ByteStreamFlowControlWindowBytes - (this.receivedBytes - this.grantedBytes);
        const extra = wanted - remainingCredit;
        if (extra <= 0) return;
        this.grantedBytes += extra;
        try {
            void Promise.resolve(this.transport.sendCredit!(this._id, extra)).catch(() => {});
        } catch {
            // The transport owns disconnect handling if it can no longer send credits.
        }
    }

    /** Returns window to the sender for bytes that have left this receiver's buffer. */
    private grantCredits(): void {
        if (!this.flowControlled || this.isSender || this.cleaned || this.remoteFinished || this.destroyed) return;
        const delivered = this.receivedBytes - this.readableLength;
        const grant = delivered - this.grantedBytes;
        if (grant < FLOW_CONTROL_GRANT_THRESHOLD) return;
        this.grantedBytes += grant;
        try {
            void Promise.resolve(this.transport.sendCredit!(this._id, grant)).catch(() => {});
        } catch {
            // A failed credit send must not escape from a readable stream's read path.
        }
    }

    _read(): void {}

    override read(size?: number): any {
        if (this.flowControlled && !this.isSender && !this.remoteFinished && size !== undefined && size > FLOW_CONTROL_MAX_READ_BYTES) {
            this.failStream(new RangeError(`SRPC byte stream reads are limited to ${FLOW_CONTROL_MAX_READ_BYTES} bytes`));
            return null;
        }
        this.grantForLargeRead(size);
        const chunk = super.read(size);
        this.notifyReceiverBufferChanged();
        return chunk;
    }

    _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        if (this.flowControlled && this.isSender) {
            this.flowWrite = { chunk, offset: 0, callback };
            void this.pumpFlowWrite();
            return;
        }
        try {
            Promise.resolve(this.transport.write(this._id, chunk)).then(
                result => {
                    if (result === false) callback(new Error(`SRPC byte stream ${this._id} is not writable`));
                    else callback();
                },
                error => callback(error instanceof Error ? error : new Error(String(error)))
            );
        } catch (error) {
            callback(error instanceof Error ? error : new Error(String(error)));
        }
    }

    _final(callback: (error?: Error | null) => void): void {
        try {
            const info = this.transport[ByteStreamInfo]!;
            if (this.isSender && !reserveTerminalSender(info, this._id)) {
                callback(new Error('Too many recently finished sRPC byte streams'));
                return;
            }
            this.localFinished = true;
            logByteStream(this.transport, this._id, this.isSender, 'SRPC byte-stream finished');
            Promise.resolve(this.transport.finish(this._id)).then(
                result => {
                    if (result === false) {
                        info.terminalSenders.delete(this._id);
                        callback(new Error(`SRPC byte stream ${this._id} is not writable`));
                        return;
                    }
                    // A normal writable finish is terminal for a sender. Do not rely
                    // on Node's optional auto-destroy to release the generation map.
                    this.cleanup();
                    callback();
                },
                error => {
                    info.terminalSenders.delete(this._id);
                    callback(error instanceof Error ? error : new Error(String(error)));
                }
            );
        } catch (error) {
            this.transport[ByteStreamInfo]?.terminalSenders.delete(this._id);
            callback(error instanceof Error ? error : new Error(String(error)));
        }
    }

    _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        const abandoned = this.flowWrite;
        this.flowWrite = undefined;
        abandoned?.callback(error ?? new Error(`SRPC byte stream ${this._id} was destroyed`));
        const normalSenderFinish = this.isSender && this.localFinished && !error;
        if (!normalSenderFinish) {
            logByteStream(this.transport, this._id, this.isSender, 'SRPC byte-stream destroyed', error ? { error: error.message } : undefined);
        }
        if (!this.remotelyDestroyed && !normalSenderFinish && (this.isSender || !this.remoteFinished)) {
            // A receiver destroy already in flight must be ignored, not treated as an invalid ID (a finish records its own entry).
            if (this.isSender && !this.localFinished) reserveTerminalSender(this.transport[ByteStreamInfo]!, this._id);
            try {
                Promise.resolve(this.transport.destroy(this._id, error ?? undefined)).then(
                    result => {
                        this.cleanup();
                        this.settleDestroy(callback, result === false ? new Error(`SRPC byte stream ${this._id} is not writable`) : error);
                    },
                    destroyError => {
                        this.cleanup();
                        this.settleDestroy(callback, destroyError instanceof Error ? destroyError : new Error(String(destroyError)));
                    }
                );
                return;
            } catch (destroyError) {
                this.cleanup();
                this.settleDestroy(callback, destroyError instanceof Error ? destroyError : new Error(String(destroyError)));
                return;
            }
        }
        this.cleanup();
        this.settleDestroy(callback, error);
    }

    /**
     * Completes `_destroy`. A destroy reason only becomes an 'error' event when someone listens: an unhandled 'error'
     * would crash the process for a consumer that only uses `on('data')`. The reason stays available as `errored`.
     */
    private settleDestroy(callback: (error?: Error | null) => void, error: Error | null | undefined): void {
        callback(error && this.listenerCount('error') > 0 ? error : null);
    }

    private flushPendingReceiver(info: IByteStreamInfo): void {
        const pending = info.pendingReceivers?.get(this._id);
        if (!pending) return;
        deletePendingReceiver(info, this._id, pending);
        if (pending.destroyed) {
            this.remotelyDestroyed = true;
            this.failStream(pending.destroyedError, true);
            return;
        }
        for (const chunk of pending.chunks) this.accept(chunk);
        this.notifyReceiverBufferChanged();
        if (pending.finished) {
            this.remoteFinished = true;
            this.push(null);
        }
    }

    private readonly handleDisconnect = () => {
        logByteStream(this.transport, this._id, this.isSender, 'SRPC transport disconnected during byte-stream activity');
        this.remotelyDestroyed = true;
        this.destroy();
    };

    private cleanup(): void {
        if (this.cleaned) return;
        this.cleaned = true;
        const info = this.transport[ByteStreamInfo];
        const ownsCurrentEntry = this.isSender ? info?.senders.get(this._id) === this : info?.receivers.get(this._id) === this;
        if (!this.isSender && ownsCurrentEntry) {
            try {
                this.transport.receiverBufferChanged?.(this._id, 0);
            } catch {}
        }
        if (ownsCurrentEntry) {
            if (this.isSender) {
                info?.senders.delete(this._id);
            } else {
                info?.receivers.delete(this._id);
                if (info) recordClosedReceiver(info, this._id);
            }
        }
        this.transport.detachDisconnectHandler(this.handleDisconnect);
    }

    private notifyReceiverBufferChanged(): void {
        if (this.isSender || this.cleaned) return;
        this.grantCredits();
        try {
            this.transport.receiverBufferChanged?.(this._id, this.readableLength);
        } catch {}
    }

    private static ensureInfo(stream: IByteStreamable): IByteStreamInfo {
        return SrpcByteStream.ensureTransportInfo(stream.byteStream);
    }

    private static ensureTransportInfo(transport: IByteStream): IByteStreamInfo {
        transport[ByteStreamInfo] ??= {
            receivers: new Map(),
            senders: new Map(),
            nextId: 1,
            step: 1,
            pendingReceiverBytes: 0,
            pendingReceiverChunkBytes: 0,
            terminalSenders: new Map(),
            transport
        };
        return transport[ByteStreamInfo]!;
    }
}

function releaseStalledSender(info: IByteStreamInfo, id: number, error: Error, pending?: IPendingReceiver): void {
    const transport = info.transport;
    if (!transport?.flowControl) return;
    if (pending) pending.peerNotified = true;
    try {
        void Promise.resolve(transport.destroy(id, error)).catch(() => {});
    } catch {
        // Preserve the pending receiver's failure even if the transport has already closed.
    }
}

function recordClosedReceiver(info: IByteStreamInfo, id: number, failed?: { error?: Error }): void {
    const closed = (info.closedReceivers ??= new Map());
    const now = Date.now();
    closed.delete(id);
    // Entries are inserted with a constant TTL, so expiry order is insertion order.
    for (const [key, record] of closed) {
        if (record.expiresAt <= now || closed.size >= CLOSED_RECEIVER_MAX_COUNT) closed.delete(key);
        else break;
    }
    closed.set(id, { expiresAt: now + CLOSED_RECEIVER_TTL_MS, failed });
}

function isClosedReceiver(info: IByteStreamInfo, id: number): boolean {
    const record = info.closedReceivers?.get(id);
    if (!record) return false;
    if (record.expiresAt > Date.now()) return true;
    info.closedReceivers!.delete(id);
    return false;
}

function takeFailedClosedReceiver(info: IByteStreamInfo, id: number): { error?: Error } | undefined {
    if (!isClosedReceiver(info, id)) return undefined;
    const record = info.closedReceivers!.get(id)!;
    if (!record.failed) return undefined;
    info.closedReceivers!.delete(id);
    return record.failed;
}

function getPendingReceiver(info: IByteStreamInfo, id: number): IPendingReceiver | undefined {
    info.pendingReceivers ??= new Map();
    const existing = info.pendingReceivers.get(id);
    if (existing) return existing;
    if (info.pendingReceivers.size >= PENDING_RECEIVER_MAX_COUNT) return undefined;

    const pending: IPendingReceiver = { chunks: [], bytes: 0, errorBytes: 0, finished: false, destroyed: false };
    pending.timeout = setTimeout(() => {
        if (pending.destroyed) {
            recordClosedReceiver(info, id, { error: pending.destroyedError });
        } else if (pending.finished) {
            // A complete upload nobody attached in time was discarded; a late handler must fail rather than wait forever.
            recordClosedReceiver(info, id, { error: new Error('Pending receiver expired before a receiver was attached') });
        } else if (!pending.finished && pending.bytes > 0 && info.transport?.flowControl) {
            const error = new Error('Pending receiver expired before a receiver was attached');
            releaseStalledSender(info, id, error);
            recordClosedReceiver(info, id, { error });
        }
        deletePendingReceiver(info, id, pending);
    }, PENDING_RECEIVER_TTL_MS);
    pending.timeout.unref?.();
    info.pendingReceivers.set(id, pending);
    return pending;
}

function requirePendingReceiver(info: IByteStreamInfo, id: number): IPendingReceiver {
    const pending = getPendingReceiver(info, id);
    if (!pending) throw new Error(`Too many pending sRPC byte stream receivers while processing stream ${id}`);
    return pending;
}

function toError(error: unknown): Error | undefined {
    if (error === undefined) return undefined;
    return error instanceof Error ? error : new Error(String(error));
}

function releasePendingReceiverBytes(info: IByteStreamInfo, pending: IPendingReceiver): void {
    if (pending.bytes <= 0 && pending.errorBytes <= 0) return;
    info.pendingReceiverBytes = Math.max(0, info.pendingReceiverBytes - pending.bytes - pending.errorBytes);
    info.pendingReceiverChunkBytes = Math.max(0, info.pendingReceiverChunkBytes - pending.bytes);
    pending.bytes = 0;
    pending.errorBytes = 0;
}

function retainPendingError(info: IByteStreamInfo, pending: IPendingReceiver, error: Error): void {
    retainPendingDestroy(info, pending, error);
}

function retainPendingDestroy(info: IByteStreamInfo, pending: IPendingReceiver, error?: Error): void {
    releasePendingReceiverBytes(info, pending);
    pending.chunks = [];
    pending.destroyed = true;
    pending.destroyedError = undefined;
    if (!error) return;
    const availableBytes = Math.max(0, Math.min(PENDING_DESTROY_ERROR_MAX_BYTES, PENDING_RECEIVER_MAX_TOTAL_BYTES - info.pendingReceiverBytes));
    const message = truncateUtf8(error.message, availableBytes);
    pending.destroyedError = new Error(message);
    pending.errorBytes = Buffer.byteLength(message);
    info.pendingReceiverBytes += pending.errorBytes;
}

function truncateUtf8(value: string, maxBytes: number): string {
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(value) <= maxBytes) return value;
    let truncated = Buffer.from(value).subarray(0, maxBytes).toString('utf8');
    while (Buffer.byteLength(truncated) > maxBytes) truncated = truncated.slice(0, -1);
    return truncated;
}

function logByteStream(transport: IByteStream, substreamId: number, isSender: boolean, message: string, extra?: Record<string, unknown>): void {
    transport.logDebug?.(message, {
        streamId: transport.parentStreamId,
        byteStreamId: substreamId,
        isSender,
        ...extra
    });
}

function reserveTerminalSender(info: IByteStreamInfo, id: number): boolean {
    pruneTerminalSenders(info);
    if (!info.terminalSenders.has(id) && info.terminalSenders.size >= TERMINAL_SENDER_MAX_COUNT) return false;
    info.terminalSenders.set(id, Date.now() + TERMINAL_SENDER_TTL_MS);
    return true;
}

function pruneTerminalSenders(info: IByteStreamInfo, now = Date.now()): void {
    for (const [id, expiresAt] of info.terminalSenders) {
        if (expiresAt <= now) info.terminalSenders.delete(id);
    }
}

function deletePendingReceiver(info: IByteStreamInfo, id: number, pending: IPendingReceiver): void {
    releasePendingReceiverBytes(info, pending);
    if (pending.timeout) clearTimeout(pending.timeout);
    info.pendingReceivers?.delete(id);
}

function clearPendingReceivers(info: IByteStreamInfo): void {
    for (const [id, pending] of info.pendingReceivers ?? []) deletePendingReceiver(info, id, pending);
}
