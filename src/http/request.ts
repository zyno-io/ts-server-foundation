import type { Socket } from 'node:net';
import { addAbortSignal, PassThrough, Readable, Transform, pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';

import { HttpBadRequestError, HttpPayloadTooLargeError, HttpUnsupportedMediaTypeError } from './errors';
import { defaultFormBodyLimits, type FormBodyLimits } from './form-body';
import { getHeaderValue } from './headers';
import { assertRequestActive, getRequestSignal, setRequestDeadline } from './request-lifecycle';
import { getRequestTemporaryWorkspace, type UploadedFiles } from './uploads';
import type { TemporaryWorkspace, TemporaryWorkspaceOptions } from '../helpers/io/temporary-files';

export type KnownHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';
export type HttpMethod = KnownHttpMethod | (string & {});
export type HttpHeaderInput = Record<string, string | string[] | number | boolean | undefined>;
export type HttpRequestHeaders = Record<string, string> & ((headers: HttpHeaderInput) => HttpRequest);

export interface MultipartRequestPart {
    name: string;
    value?: string | number | boolean;
    file?: Buffer | string;
    fileName?: string;
    contentType?: string;
}

export interface HttpRequestBodyLimits extends FormBodyLimits {
    maxBodyBytes: number;
    maxCompressedBodyBytes: number;
}

export interface HttpRequestBodyCapture {
    body: Buffer;
    totalBytes: number;
}

export const defaultHttpRequestBodyLimits: HttpRequestBodyLimits = {
    maxBodyBytes: 100 * 1024 * 1024,
    maxCompressedBodyBytes: 25 * 1024 * 1024,
    ...defaultFormBodyLimits
};

export class HttpRequest extends Readable {
    readonly store: Record<string | symbol, unknown> = {};
    context: Record<string, string> = {};
    readonly query: Record<string, string | string[]> = {};
    readonly path: string;
    readonly headers: HttpRequestHeaders;
    body?: Buffer;
    parsedBody?: unknown;
    uploadedFiles: UploadedFiles = Object.create(null);
    pathParams: Record<string, string> = {};
    remoteAddress = '127.0.0.1';
    socket: Pick<Socket, 'remoteAddress'> = { remoteAddress: this.remoteAddress };
    trustProxyHeaders = false;
    bodyLimits: HttpRequestBodyLimits = { ...defaultHttpRequestBodyLimits };
    private bodyRead?: Promise<Buffer>;
    private streamAttached = false;
    private streamEnded = false;
    private cachedBodyPushed = false;
    private bodyGuardBypass = false;
    private attachedStream?: Readable;
    private cachedBodyDecoded = false;
    private bodyCaptureLimit?: number;
    private bodyCaptureChunks: Buffer[] = [];
    private bodyCaptureBytes = 0;
    private bodyCaptureTotalBytes = 0;

    constructor(
        readonly method: HttpMethod,
        readonly url: string,
        headers: HttpHeaderInput = {},
        body?: Buffer | string | object,
        private readonly bodyStream?: Readable
    ) {
        super();
        this.headers = createHeaderStore(headers, this);
        const parsed = new URL(url, 'http://localhost');
        this.path = parsed.pathname;
        for (const [key, value] of parsed.searchParams.entries()) {
            const current = this.query[key];
            if (current === undefined) {
                this.query[key] = value;
            } else if (Array.isArray(current)) {
                current.push(value);
            } else {
                this.query[key] = [current, value];
            }
        }

        if (Buffer.isBuffer(body)) this.body = body;
        else if (typeof body === 'string') this.body = Buffer.from(body);
        else if (body !== undefined) {
            this.parsedBody = body;
            this.body = Buffer.from(JSON.stringify(body));
            this.headers['content-type'] ??= 'application/json';
        }
    }

    static GET(url: string, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('GET', url, headers);
    }

    static POST(url: string, body?: Buffer | string | object, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('POST', url, headers, body);
    }

    static PUT(url: string, body?: Buffer | string | object, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('PUT', url, headers, body);
    }

    static PATCH(url: string, body?: Buffer | string | object, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('PATCH', url, headers, body);
    }

    static DELETE(url: string, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('DELETE', url, headers);
    }

    static OPTIONS(url: string, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('OPTIONS', url, headers);
    }

    static HEAD(url: string, headers?: HttpHeaderInput): HttpRequest {
        return new HttpRequest('HEAD', url, headers);
    }

    /** Stable cancellation signal for this request's disconnect/deadline, including response work. */
    get signal(): AbortSignal {
        return getRequestSignal(this);
    }

    /** Set a deadline in milliseconds from now. An existing earlier deadline is preserved. */
    setDeadline(timeoutMs: number): void {
        setRequestDeadline(this, timeoutMs);
    }

    /** Lazily share the multipart workspace; the router disposes it after awaited request work settles. */
    async workspace(options: TemporaryWorkspaceOptions = {}): Promise<TemporaryWorkspace> {
        assertRequestActive(this);
        const workspace = await getRequestTemporaryWorkspace(this);
        if (options.replayable) await workspace.setReplayable();
        assertRequestActive(this);
        return workspace;
    }

    build(): this {
        return this;
    }

    header(name: string, value: string | number | boolean): this {
        this.headers[name.toLowerCase()] = String(value);
        return this;
    }

    json(body: object): this {
        this.parsedBody = body;
        this.body = Buffer.from(JSON.stringify(body));
        this.headers['content-type'] = 'application/json';
        return this;
    }

    multiPart(parts: MultipartRequestPart[]): this {
        const boundary = `----tsf-${Math.random().toString(16).slice(2)}`;
        const chunks: Buffer[] = [];
        for (const part of parts) {
            chunks.push(Buffer.from(`--${boundary}\r\n`));
            if (part.file !== undefined) {
                chunks.push(
                    Buffer.from(
                        `Content-Disposition: form-data; name="${escapeMultipartName(part.name)}"; filename="${escapeMultipartName(part.fileName ?? 'upload')}"\r\n` +
                            `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n`
                    )
                );
                chunks.push(Buffer.isBuffer(part.file) ? part.file : Buffer.from(part.file));
                chunks.push(Buffer.from('\r\n'));
                continue;
            }

            chunks.push(Buffer.from(`Content-Disposition: form-data; name="${escapeMultipartName(part.name)}"\r\n\r\n${part.value ?? ''}\r\n`));
        }
        chunks.push(Buffer.from(`--${boundary}--\r\n`));
        this.body = Buffer.concat(chunks);
        this.parsedBody = undefined;
        this.headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
        return this;
    }

    getRemoteAddress(): string {
        if (!this.trustProxyHeaders) return this.remoteAddress;
        const realIp = getHeaderValue(this.headers, 'x-real-ip');
        if (typeof realIp === 'string') return realIp;
        const forwarded = getHeaderValue(this.headers, 'x-forwarded-for');
        if (typeof forwarded === 'string') return forwarded.split(',')[0]?.trim() || this.remoteAddress;
        return this.remoteAddress;
    }

    /**
     * Builds a WHATWG `Request` for handing this request to a fetch-style handler, such as an SDK
     * transport. The body is read through the guarded reader, so it is decoded and size-limited;
     * `content-encoding`, `content-length`, and hop-by-hop headers are dropped to match. The URL
     * origin comes from the `host` header, or `x-forwarded-proto`/`x-forwarded-host` when proxy
     * headers are trusted. The request's cancellation signal is forwarded.
     */
    async toWebRequest(): Promise<Request> {
        let url: URL;
        try {
            // Only the path and query come from the request target: resolving it against the origin
            // would let a target such as `//other.host/x` replace the host.
            const { pathname, search } = new URL(this.url, 'http://localhost');
            url = new URL(this.getWebOrigin());
            // The host header must be a bare authority; anything else could alter the path or carry credentials.
            if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('Invalid host');
            url.pathname = pathname;
            url.search = search;
            url.hash = '';
        } catch {
            throw new HttpBadRequestError('Invalid request URL');
        }

        // Routes that bypass the body guard (HttpRequestStream) forward the raw, still-encoded body.
        const raw = this.bodyGuardBypass;
        const headers = new Headers();
        for (const [name, value] of Object.entries(this.headers)) {
            if (webRequestHopByHopHeaders.has(name)) continue;
            if (!raw && name === 'content-encoding') continue;
            headers.set(name, value);
        }

        if (this.method === 'GET' || this.method === 'HEAD') return new Request(url, { method: this.method, headers, signal: this.signal });
        if (this.body === undefined && this.streamAttached && !this.bodyRead) {
            // e.g. a multipart body already parsed into uploaded files by the router.
            throw new HttpUnsupportedMediaTypeError('This request body cannot be forwarded');
        }
        if (raw && this.body === undefined && this.bodyStream) {
            return new Request(url, {
                method: this.method,
                headers,
                body: Readable.toWeb(this.createBodyReadStream()) as unknown as ReadableStream<Uint8Array>,
                duplex: 'half',
                signal: this.signal
            } as RequestInit);
        }
        const body = await this.readBodyBuffer();
        return new Request(url, {
            method: this.method,
            headers,
            body: body.length ? body : undefined,
            signal: this.signal
        });
    }

    async readBodyText(): Promise<string> {
        const body = await this.readBodyBuffer();
        return body.toString();
    }

    async readBody(): Promise<Buffer> {
        return this.readBodyBuffer();
    }

    async readBodyBuffer(): Promise<Buffer> {
        if (this.body) {
            if (this.bodyGuardBypass || this.cachedBodyDecoded) return this.body;
            if (this.bodyRead) return this.bodyRead;
            this.bodyRead = readStreamBody(
                createGuardedRequestBodyStream(Readable.from([this.body]), this.headers, this.bodyLimits),
                this.signal
            ).then(body => {
                this.body = body;
                this.cachedBodyDecoded = true;
                return body;
            });
            return this.bodyRead;
        }
        if (!this.bodyStream) return Buffer.alloc(0);
        if (this.bodyRead) return this.bodyRead;
        if (this.streamAttached) throw new Error('Request body stream is already being consumed');
        this.bodyRead = readStreamBody(this.createBodyReadStream(), this.signal).then(body => {
            this.body = body;
            this.cachedBodyDecoded = true;
            return body;
        });
        return this.bodyRead;
    }

    get stream(): Readable {
        if (this.body && !this.bodyGuardBypass && !this.cachedBodyDecoded)
            return createGuardedRequestBodyStream(Readable.from([this.body]), this.headers, this.bodyLimits);
        if (this.bodyStream && !this.body) return this.createBodyReadStream();
        return Readable.from(this.body ? [this.body] : []);
    }

    setBodyLimits(limits: Partial<HttpRequestBodyLimits>): void {
        this.bodyLimits = { ...this.bodyLimits, ...limits };
    }

    enableBodyGuardBypass(): void {
        this.bodyGuardBypass = true;
    }

    enableBodyCapture(maxBytes: number): void {
        if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;
        this.bodyCaptureLimit = Math.max(this.bodyCaptureLimit ?? 0, Math.floor(maxBytes));
    }

    getBodyCapture(): HttpRequestBodyCapture | undefined {
        if (this.bodyCaptureLimit === undefined) return undefined;
        if (this.body !== undefined) {
            return {
                body: this.body.subarray(0, this.bodyCaptureLimit),
                totalBytes: this.body.length
            };
        }
        if (this.bodyCaptureTotalBytes === 0) return undefined;
        return {
            body: Buffer.concat(this.bodyCaptureChunks, this.bodyCaptureBytes),
            totalBytes: this.bodyCaptureTotalBytes
        };
    }

    override _read(): void {
        if (this.streamEnded) return;
        if (this.body !== undefined && !this.bodyGuardBypass && !this.cachedBodyDecoded) {
            this.attachReadable(createGuardedRequestBodyStream(Readable.from([this.body]), this.headers, this.bodyLimits));
            return;
        }
        if (this.body !== undefined) {
            if (!this.cachedBodyPushed) {
                this.cachedBodyPushed = true;
                if (this.body.length) this.push(this.body);
                this.streamEnded = true;
                this.push(null);
            }
            return;
        }

        if (!this.bodyStream) {
            this.streamEnded = true;
            this.push(null);
            return;
        }

        if (this.attachedStream) {
            this.attachedStream.resume();
            return;
        }

        this.attachReadable(this.createBodyReadStream());
    }

    private getWebOrigin(): string {
        const forwardedProto = this.trustProxyHeaders ? firstForwardedValue(this.headers['x-forwarded-proto']) : undefined;
        const forwardedHost = this.trustProxyHeaders ? firstForwardedValue(this.headers['x-forwarded-host']) : undefined;
        const encrypted = 'encrypted' in this.socket && this.socket.encrypted === true;
        const protocol = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : encrypted ? 'https' : 'http';
        return `${protocol}://${forwardedHost ?? this.headers.host ?? 'localhost'}`;
    }

    private attachReadable(stream: Readable): void {
        if (this.attachedStream) {
            this.attachedStream.resume();
            return;
        }
        this.attachedStream = stream;
        stream.on('data', chunk => {
            if (!this.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) {
                stream.pause();
            }
        });
        stream.once('end', () => {
            this.streamEnded = true;
            this.push(null);
        });
        stream.once('error', error => this.destroy(error));
        stream.resume();
    }

    private createBodyReadStream(): Readable {
        if (this.streamAttached) throw new Error('Request body stream is already being consumed');
        this.streamAttached = true;
        if (!this.bodyStream) return Readable.from([]);
        const stream = this.bodyGuardBypass ? this.bodyStream : createGuardedRequestBodyStream(this.bodyStream, this.headers, this.bodyLimits);
        const captureLimit = this.bodyCaptureLimit;
        if (captureLimit === undefined) return stream;
        return pipelineToReadable(
            [
                stream,
                new BodyCaptureTransform(chunk => {
                    this.bodyCaptureTotalBytes += chunk.length;
                    const remaining = captureLimit - this.bodyCaptureBytes;
                    if (remaining <= 0) return;
                    const captured = Buffer.from(chunk.subarray(0, remaining));
                    this.bodyCaptureChunks.push(captured);
                    this.bodyCaptureBytes += captured.length;
                })
            ],
            'identity'
        );
    }
}

export class HttpRequestStream extends HttpRequest {}

// Hop-by-hop headers, plus content-length, which the forwarded body determines.
const webRequestHopByHopHeaders = new Set([
    'connection',
    'content-length',
    'keep-alive',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade'
]);

function firstForwardedValue(value: string | undefined): string | undefined {
    return value?.split(',')[0]?.trim().toLowerCase() || undefined;
}

function createHeaderStore(headers: HttpHeaderInput, request: HttpRequest): HttpRequestHeaders {
    // Header names are attacker-controlled, so they must never touch a function's own properties
    // (`name`, `length`, `caller`, `arguments`) or an object prototype (`__proto__`, `constructor`).
    // Values live on a null-prototype object; the callable proxy only exposes them.
    const values: Record<string, string> = Object.create(null);
    const assign = (input: HttpHeaderInput) => {
        for (const [name, value] of Object.entries(normalizeHeaders(input))) defineHeader(values, name, value);
    };
    const target = ((nextHeaders: HttpHeaderInput) => {
        assign(nextHeaders);
        return request;
    }) as HttpRequestHeaders;
    const store = new Proxy(target, {
        get: (_target, name) => (typeof name === 'string' ? values[name] : undefined),
        set: (_target, name, value) => {
            if (typeof name !== 'string') return false;
            defineHeader(values, name, String(value));
            return true;
        },
        has: (_target, name) => typeof name === 'string' && name in values,
        deleteProperty: (_target, name) => typeof name === 'string' && delete values[name],
        ownKeys: () => Reflect.ownKeys(values),
        getOwnPropertyDescriptor: (_target, name) =>
            typeof name === 'string' && name in values ? { value: values[name], writable: true, enumerable: true, configurable: true } : undefined,
        defineProperty: (_target, name, descriptor) => {
            if (typeof name !== 'string' || !('value' in descriptor)) return false;
            defineHeader(values, name, String(descriptor.value));
            return true;
        },
        getPrototypeOf: () => null
    });
    assign(headers);
    return store;
}

function defineHeader(values: Record<string, string>, name: string, value: string): void {
    Object.defineProperty(values, name, { value, writable: true, enumerable: true, configurable: true });
}

function normalizeHeaders(headers: HttpHeaderInput): Record<string, string> {
    const normalized: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        defineHeader(normalized, name.toLowerCase(), Array.isArray(value) ? (value[0] ?? '') : String(value));
    }
    return normalized;
}

function createGuardedRequestBodyStream(stream: Readable, headers: Record<string, string>, limits: HttpRequestBodyLimits): Readable {
    const encoding = getContentEncoding(headers);
    if (encoding === 'identity') {
        throwIfContentLengthExceeds(headers, limits.maxBodyBytes, 'Request body is too large');
        return pipelineToReadable([stream, new ByteLimitTransform(limits.maxBodyBytes, 'Request body is too large')], encoding);
    }

    if (encoding === 'gzip' || encoding === 'x-gzip') {
        throwIfContentLengthExceeds(headers, limits.maxCompressedBodyBytes, 'Compressed request body is too large');
        return pipelineToReadable(
            [
                stream,
                new ByteLimitTransform(limits.maxCompressedBodyBytes, 'Compressed request body is too large'),
                createGunzip(),
                new ByteLimitTransform(limits.maxBodyBytes, 'Request body is too large')
            ],
            encoding
        );
    }

    throw new HttpUnsupportedMediaTypeError(`Unsupported request content encoding: ${encoding}`);
}

function pipelineToReadable(streams: Readable[], encoding: string): Readable {
    const output = new PassThrough();
    const fail = (error: Error) => {
        if (!output.destroyed) output.destroy(normalizeBodyStreamError(error, encoding));
    };
    // Register before pipeline() so the normalized HTTP error reaches readers
    // before pipeline propagates the lower-level zlib/stream error to output.
    for (const stream of streams) stream.once('error', fail);
    (pipeline as (...args: unknown[]) => void)(...streams, output, (error?: Error | null) => {
        if (error) fail(error);
    });
    return output;
}

function normalizeBodyStreamError(error: Error, encoding: string): Error {
    if (error instanceof HttpPayloadTooLargeError || error instanceof HttpUnsupportedMediaTypeError || error instanceof HttpBadRequestError)
        return error;
    if (encoding !== 'identity') return new HttpBadRequestError('Failed to decode request body');
    return error;
}

function getContentEncoding(headers: Record<string, string>): string {
    const encoding = getHeaderValue(headers, 'content-encoding')?.trim().toLowerCase();
    return encoding || 'identity';
}

function throwIfContentLengthExceeds(headers: Record<string, string>, maxBytes: number, message: string): void {
    const value = getHeaderValue(headers, 'content-length');
    if (value === undefined) return;
    const size = Number.parseInt(value, 10);
    if (Number.isFinite(size) && size > maxBytes) throw new HttpPayloadTooLargeError(message);
}

class ByteLimitTransform extends Transform {
    private size = 0;

    constructor(
        private readonly maxBytes: number,
        private readonly message: string
    ) {
        super();
    }

    override _transform(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void): void {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        this.size += buffer.length;
        if (this.size > this.maxBytes) {
            callback(new HttpPayloadTooLargeError(this.message));
            return;
        }
        callback(null, buffer);
    }
}

class BodyCaptureTransform extends Transform {
    constructor(private readonly capture: (chunk: Buffer) => void) {
        super();
    }

    override _transform(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void): void {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        this.capture(buffer);
        callback(null, buffer);
    }
}

function escapeMultipartName(value: string): string {
    return value.replace(/["\r\n]/g, '_');
}

function readStreamBody(stream: Readable, signal: AbortSignal): Promise<Buffer> {
    addAbortSignal(signal, stream);
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        stream.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
    });
}
