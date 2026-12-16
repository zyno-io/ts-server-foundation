# HTTP

`ts-server-foundation` provides a small HTTP router and response layer for controller-based APIs.

## Controllers

Register controllers through `createApp({ controllers: [...] })` and decorate them with the exported `http` helper.

```typescript
import { HttpBody, http } from '@zyno-io/ts-server-foundation';

interface CreateUserBody {
    name: string;
}

@http.controller('/users')
class UserController {
    @http.GET('/:id')
    async getUser(id: number) {
        return { id };
    }

    @http.POST()
    async createUser(body: HttpBody<CreateUserBody>) {
        return { id: 1, ...body };
    }
}
```

Supported route decorators are `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, and `HEAD`.

Controller and method paths are joined with one `/`; leading, repeated, and final slashes in declarations are normalized. A request may include one trailing slash and still match. `:name` segments match one encoded URL segment, are decoded before injection, and return HTTP `400` when percent encoding is malformed.

Methods match exactly. A `GET` route does not implicitly handle `HEAD`; declare `@http.HEAD()` when the endpoint supports it. Matching also follows declaration and registration order rather than preferring literal paths over parameters, so place `/fixed` before `/:id` when both can match the same request. Controllers exported by imported modules join the same route table and retain module-local DI resolution. If no exact route matches, the router runs `onRouteNotFound` and then returns the normalized `404` response unless a listener has completed the response.

When the app listens outside `APP_ENV=test`, startup output includes the registered HTTP route count, routes grouped by controller, the bound URL, and a final started line. This makes silent server starts easier to diagnose. A configured fallback controller is intentionally not included in that route count because it runs only after normal route matching fails.

### Route Aliases

`@http.alias(path, data?)` serves a handler at one more absolute path, for every route declared on it. The alias keeps the route's method, parameters, body, middleware and response. Its path is not joined with the controller path, and path parameters bind by name, so use the route's parameter names. Repeat the decorator for several aliases.

```ts
@http.controller('/receipts')
class ReceiptController {
    @http.alias('/public/sales/tabs/:tabId/receipt', { deprecated: true })
    @http.GET('/:tabId')
    getReceipt(tabId: HttpPath<string>) {
        return { tabId };
    }
}
```

Aliases take part in route matching and conflict detection like any route, so an alias that collides with another route fails at registration with the usual `Ambiguous HTTP route` error. They are never part of the generated OpenAPI document, and they do not change the canonical operation's `operationId`. An alias route's plan carries `alias: { canonicalPath, data }`, so workflow listeners and OpenAPI contributors can tell it apart from the canonical route; `data` is passed through untouched. `getRouteAliasMetadata(controllerClass, propertyKey)` lists the aliases declared on a handler.

## HTTP Runtime

HTTP server operations live on `app.http`, not directly on `App`:

```typescript
const app = createApp({ controllers: [UserController] });

const server = await app.http.listen(0, '127.0.0.1');
const address = server.address();
const port = typeof address === 'object' && address ? address.port : undefined;

const removeObserver = app.http.registerObserver(entry => {
    console.log(entry.request.method, entry.request.url, entry.response.statusCode, entry.durationMs);
});

const removeUpgrade = app.http.registerUpgradeHandler((request, socket, head) => {
    // Claim and handle WebSocket or other HTTP upgrade requests.
});

await app.stop();
removeObserver();
removeUpgrade();
```

`app.http.listen()` starts the app if needed, runs the server bootstrap lifecycle events after the socket binds, installs signal handlers, and starts DevConsole when enabled. If binding or a post-bind bootstrap hook fails, it closes any socket that was opened and rolls back app startup when that listen call initiated it. Application entrypoints should usually call `app.run()` and pass `server:start` on the command line; direct `app.http.listen()` is mainly for tests, demos, embedded servers, and custom process managers.

`app.http.getPort()` resolves an explicit or configured listen port before binding. When `listen(0)` asks the operating system for an ephemeral port, read the actual port from `server.address()` as shown above.

## Strict Request Paths

Routing matches the path normalized by the WHATWG URL parser, which treats `\` as `/` and resolves `.` and `..` segments. A reverse proxy in front of the app usually matches the raw path instead, so `/public/..\admin` can pass a `/public` prefix rule and be routed to `/admin`. By default the runtime answers `400` to any request whose raw request-target path:

- contains `\` or an encoded backslash (`%5c`),
- contains a `.` or `..` segment, including `%2e` spellings, or
- differs from its normalized path in any way other than percent-encoding case and escaped unreserved characters (for example a leading `//`, or tab/newline characters the URL parser would strip).

Encoded spaces, non-ASCII characters, encoded slashes (`%2f`), trailing slashes, and query strings keep working. The check runs for every request, including CORS preflights and static files, and applies to `app.request()` as well as network requests.

Opt out with `HTTP_STRICT_REQUEST_PATH=false` (or `defaultConfig: { HTTP_STRICT_REQUEST_PATH: false }`) only if the app is never behind a path-matching proxy and must accept such paths.

## TLS

Set both `HTTP_TLS_CERT_PATH` and `HTTP_TLS_KEY_PATH` to serve HTTPS directly. The certificate file may include its intermediate certificate chain. The server reads both PEM files before binding and refuses to start when either path is missing or the certificate and key do not form a valid secure context.

```bash
HTTP_TLS_CERT_PATH=/run/secrets/service.crt
HTTP_TLS_KEY_PATH=/run/secrets/service.key
```

The runtime watches both paths, including replacement-based secret rotations, and reloads the HTTPS secure context after a change. New TLS connections use the replacement certificate; connections already established continue with their existing TLS session. If a rotation briefly exposes an invalid or mismatched pair, the active certificate remains in use and the runtime logs the reload failure until a later file change supplies a valid pair.

The server keeps an idle HTTP connection open for 65 seconds by default. Override this with `HTTP_KEEP_ALIVE_TIMEOUT_MS` when necessary. When a reverse proxy pools upstream connections, configure its idle timeout below the application timeout so the proxy retires a connection before Node does. This avoids a race where the proxy selects a connection while the application is closing it, which can surface as a `502` before the request reaches the application.

`app.http.request(request, response?)` sends an in-memory `HttpRequest` through the same router/CORS/static-file flow without creating a Node server.

Observers run once after every in-memory or Node request, including CORS, static-file, `404`, and error results. The observation contains `request`, `response`, `startedAt`, `durationMs`, and the processing `error` when one was recorded. An observer exception is isolated from request handling, and the function returned by `registerObserver()` unregisters it.

## Request Order

The request pipeline is:

```text
Strict request-path validation
  -> CORS preflight short circuit
  -> prepare CORS response headers
  -> static GET handling when no registered route matches
  -> onRouteNotFound workflow and GET/HEAD fallback controller when no route or static file handled the request
  -> onRoute workflow
  -> multipart guard, or raw-stream bypass
  -> controller middleware, then route middleware
  -> onController workflow
  -> controller construction and left-to-right parameter resolution
  -> route handler and response-result handling
  -> onResponse workflow
  -> upload cleanup, even when onResponse fails
  -> final CORS application and response observation
```

An ended response short-circuits later router stages. Multipart guarding happens before middleware so an undeclared or unsafe file cannot be hidden by middleware. `onResponse` runs for successful and failed router requests; upload cleanup runs in its own `finally` after that workflow.

## Request Logging

Node HTTP requests are logged at the server boundary and configured with `HTTP_REQUEST_LOGGING_MODE`:

| Mode     | Behavior                                                  |
| -------- | --------------------------------------------------------- |
| `e2e`    | Logs request start and finish.                            |
| `finish` | Logs only request finish.                                 |
| `errors` | Logs only request processing errors and aborted requests. |
| `none`   | Disables normal request logs.                             |

Test mode defaults to `errors` so service/application logs remain visible without routine HTTP `Request` and `Response` records. Request logs include method, URL, status code, duration, remote address on start, and the allowlisted request context fields. `LoggerHttpContextProps` contains `reqId` and `traceId` by default; add application-specific context field names explicitly when they are safe to log. `/healthz`, `/readyz`, and `/livez` request logging is disabled by default; set `HEALTHZ_ENABLE_REQUEST_LOGGING=true` to include them. `/metrics` is always skipped.

```ts
import { LoggerHttpContextProps, setHttpContextResolver } from '@zyno-io/ts-server-foundation';

setHttpContextResolver(request => ({
    reqId: request.headers['x-request-id'],
    tenantId: request.headers['x-tenant-id'],
    sessionToken: request.headers['x-session-token']
}));

LoggerHttpContextProps.push('tenantId');
```

In this example, logs include `reqId` and `tenantId`; `sessionToken` remains available through `request.context` but is not logged.

You can also register an HTTP field with `LoggerContextProps.push('http.tenantId')`. Both request logs and application logs within a request emit the field under `http.tenantId`. TSF reads `request.context.tenantId` first and falls back to `request.context['http.tenantId']` if the relative key is absent.

Exclude additional request paths through app options. Strings match exact pathnames (regardless of query strings), while regular expressions support path patterns:

```ts
createApp({
    requestLogging: {
        excludePaths: ['/poll', /^\/internal\//]
    }
});
```

Query redaction is opt-in and applies to TSF request log URLs. Set `redactQueryKeys: true` to use `DEFAULT_REDACTED_QUERY_KEYS`, or pass a list to replace the defaults. Unset, `false`, or `[]` leaves URLs unchanged. Configure incoming telemetry spans separately.

```ts
createApp({
    requestLogging: {
        redactQueryKeys: [...DEFAULT_REDACTED_QUERY_KEYS, 'mrn']
    }
});
```

Matching ignores case and `_`, `-`, and `.` separators and checks each segment of bracketed keys. When enabled, URL fragments are replaced with `#REDACTED` and undecodable queries fail closed to `?REDACTED`. The default names include common search, contact and credential fields; inspect the exported list and add application-specific names.

`HttpLogPayloadMiddleware` logs the raw body and URL and is intended only for carefully selected diagnostics. `RedactedPayloadLogMiddleware` logs the pathname and applies a caller-supplied `PayloadRedactionPolicy` to JSON and form bodies. Without a policy, or if parsing or redaction fails, it redacts the whole body; unavailable bodies do not interrupt the request. `redactPayload` and `redactRequestBodyForLog` accept the same policy for other log sites. A policy chooses protected fields and any safe subtree leaves; review it against the actual payload schema before logging.

```ts
const policy: PayloadRedactionPolicy = {
    classifyKey: key => (key === 'secret' ? [] : undefined)
};

const middleware = new RedactedPayloadLogMiddleware(logger, policy);
```

`classifyKey` receives lowercase keys with `_` and `-` removed, including each segment of bracketed form keys. Return `[]` to redact every leaf under a field, a list of safe leaf names to retain those values, or `undefined` to leave the field to normal traversal. An optional `classifyObject` handles schema-specific objects in arrays.

### Client Address And Trusted Proxies

`request.remoteAddress` is the transport socket address. `request.getRemoteAddress()` returns that address unless `USE_REAL_IP_HEADER=true`; when proxy headers are trusted it prefers `x-real-ip`, then the first `x-forwarded-for` entry.

```typescript
@http.GET('/whoami')
whoAmI(request: HttpRequest) {
    return { address: request.getRemoteAddress() };
}
```

Enable `USE_REAL_IP_HEADER` only when every path to the application passes through a trusted proxy that removes untrusted forwarding headers. DevConsole and `/metrics` deliberately use the socket address for their local/private access checks and do not trust these headers.

## Parameter Injection

Parameters are explicit by default. The router only auto-infers a parameter when its name matches a URL path parameter.

| Parameter type                            | Source                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `HttpRequest`                             | Current request metadata and guarded body readers.                                       |
| `HttpRequestStream`                       | Raw request stream escape hatch. Bypasses body parsing and guards.                       |
| `HttpResponse`                            | Current response object for imperative writes.                                           |
| `HttpBody<T>`                             | Parsed JSON, URL-encoded, or multipart body; one per route.                              |
| `HttpQueries<T>`                          | Full query object.                                                                       |
| `HttpQuery<T>`                            | Query value matching the parameter name.                                                 |
| `HttpQuery<T, { name: 'key' }>`           | Query value from an explicit key.                                                        |
| `HttpPath<T>`                             | Path value matching the parameter name.                                                  |
| `HttpPath<T, { name: 'id' }>`             | Path value from an explicit key.                                                         |
| `HttpHeader<T>`                           | Header value matching the parameter name.                                                |
| `HttpHeader<T, { name: 'x-request-id' }>` | Header value from an explicit header name.                                               |
| `FileUpload`                              | Required multipart file matching the parameter name, or the only declared uploaded file. |

Any unannotated non-path parameter fails at startup with an error that asks for an explicit HTTP annotation.
Routes may declare at most one `HttpBody<T>` parameter. Registering a route with multiple body parameters fails at startup instead of assigning one request body to multiple controller arguments.
An omitted optional `query?: HttpQueries<T>` parameter is injected as `undefined`. Once any query value is supplied, the resulting object is deserialized and validated as `T`, including its required properties.

`HttpRequest` normalizes constructed header names to lowercase; Node already supplies lowercased incoming names. An inferred `HttpHeader` lookup checks the parameter name, its lowercase and kebab-case forms, then the `x-`-prefixed kebab form, so `requestId: HttpHeader<string>` can read `x-request-id`. Use `{ name: '...' }` when the wire name should be explicit.

Repeated query keys are stored in order as `string[]`. `HttpQueries<T>` receives that complete shape, while a scalar `HttpQuery<T>` selects the last value for its key.

```typescript
import { HttpBody, HttpHeader, HttpQueries, HttpQuery, HttpRequestStream, http } from '@zyno-io/ts-server-foundation';

interface ListUsersQuery {
    search?: string;
    limit?: number;
}

@http.controller('/users')
class UserController {
    @http.GET()
    async list(query: HttpQueries<ListUsersQuery>) {
        return [];
    }

    @http.GET('/by-email')
    async byEmail(email: HttpQuery<string>) {
        return { email };
    }

    @http.POST()
    async create(body: HttpBody<CreateUserBody>, requestId: HttpHeader<string, { name: 'x-request-id' }>) {
        return { requestId, body };
    }

    @http.POST('/stream')
    async streamUpload(request: HttpRequestStream) {
        for await (const chunk of request) {
            // Stream directly without body parsing.
        }
    }
}
```

### Input Deserialization And Validation

Controller-facing values from `HttpBody<T>`, `HttpQueries<T>`, `HttpQuery<T>`, `HttpPath<T>`, `HttpHeader<T>`, and inferred path parameters are automatically reflected-deserialized and then validated before the controller is invoked.

```text
request bytes or URL strings
  -> JSON/form/multipart parsing when needed
  -> HTTP normalization
  -> reflected deserialization
  -> reflected validation
  -> final HTTP shape check
  -> controller argument
```

Deserialization includes primitive coercion, nested DTO projection, reflected class construction, `Date` construction, and registered transforms such as trimmed strings and phone normalization. Validation then enforces required and nullable properties, shapes, literals, enums, string and numeric constraints, and custom validators. A nonnumeric string coerces to `NaN`, which is rejected as an invalid `number`. Any failure becomes an HTTP `400` and the controller is not called.

An absent optional parameter bypasses deserialization and validation and is injected as `undefined`. This includes an optional standalone `FileUpload`. A missing required standalone upload produces HTTP `400`. A missing structured `HttpBody<T>` is treated as `{}`, which permits an all-optional body but still reports missing required properties. Undeclared DTO properties are generally dropped during deserialization rather than reported as errors.

`HttpRequest`, `HttpRequestStream`, `HttpResponse`, `ParsedJwt`, direct `FileUpload` parameters, and custom parameter-resolver results do not pass through this reflected pipeline. File uploads instead use the multipart declaration, size, and MIME guards. A file declared as a property inside `HttpBody<T>` is included in that body's reflected traversal after multipart parsing.

Route middleware and the `onController` workflow run before controller parameters are resolved. If either ends the response, parameter deserialization and validation do not run. Multipart parsing and upload guards may run earlier so unsafe file parts are rejected before controller dispatch.

### Custom Parameter Resolvers

Use `http.resolveParameter()` for a controller-specific class parameter. A resolver can be a function, an object with `resolve()`, or a resolver class. Register resolver classes as providers when they need DI.

```typescript
import { createApp, http, type RouteParameterResolverContext } from '@zyno-io/ts-server-foundation';

class ResolvedTenant {
    constructor(readonly id: string) {}
}

class ResolvedTenantResolver {
    resolve(context: RouteParameterResolverContext) {
        return new ResolvedTenant(String(context.parameters.tenantId));
    }
}

@http.resolveParameter(ResolvedTenant, ResolvedTenantResolver)
@http.controller('/tenants/:tenantId')
class TenantController {
    @http.GET()
    get(tenantId: string, tenant: ResolvedTenant) {
        return { tenantId, resolvedId: tenant.id };
    }
}

const app = createApp({
    controllers: [TenantController],
    providers: [ResolvedTenantResolver]
});
```

`RouteParameterResolverContext` includes the request, response, route, parameter name and reflection metadata, query object, and parameters already resolved to the left of the custom parameter. For an app-wide resolver, pass `httpResolvers: { ResolvedTenant: ResolvedTenantResolver }` to `createApp()`.

### Request-Scoped Values

`HttpRequest.store` is available for state that should live for one request. The exported cache helpers support string, symbol, and object keys; `getOrCacheValue()` is useful when middleware, parameter resolvers, and controllers may all need the same asynchronous lookup.

```typescript
import { getOrCacheValue, type HttpRequest } from '@zyno-io/ts-server-foundation';

const CurrentAccountKey = Symbol('current-account');

function getCurrentAccount(request: HttpRequest) {
    return getOrCacheValue(request, CurrentAccountKey, () => loadAccount(request));
}
```

The full helper set is `getCachedValue`, `setCachedValue`, `hasCachedValue`, `clearCachedValue`, and `getOrCacheValue`. Values disappear with the request; this store is not a cross-request cache.

## Bodies And Streams

JSON and URL-encoded body parsing happen when a route resolves `HttpBody<T>`. Multipart requests with body bytes are guarded eagerly; file parts are rejected unless the route explicitly declares matching `FileUpload` fields. Bodyless routes without parsed body parameters do not parse multipart input merely because the request carries a multipart `Content-Type`, including bodyless external-auth subrequests whose method was overridden to `POST`.

`HttpRequest.readBodyBuffer()` and `HttpRequest.readBodyText()` decode supported request content encodings, enforce request size limits, and cache the consumed body on `request.body`. They are safe to call more than once; later calls resolve from the cached buffer. For an incoming Node request, `request.body` remains unset until a guarded read consumes it. In-memory requests constructed with a buffer, string, object, or `.multiPart()` set `request.body` immediately.

Guarded reads accept an absent encoding or `identity`, plus `gzip` and `x-gzip`. Gzip is decoded before JSON or multipart parsing. Unsupported encodings return HTTP `415`; corrupt compressed data returns HTTP `400`.

Compressed bytes are limited by `HTTP_MAX_REQUEST_COMPRESSED_BODY_BYTES` and decoded or identity bytes by `HTTP_MAX_REQUEST_BODY_BYTES`. A numeric `content-length` above the applicable limit is rejected before streaming, while the byte transforms still enforce the real size when the header is missing, invalid, or too small.

### Form-Encoded Objects

`application/x-www-form-urlencoded` bodies and multipart text fields share one bracket-based object notation:

```text
contact[firstName]=Ada
contact[address][city]=London
tags[]=math
tags[]=programming
participants[0][name]=Ada
participants[1][name]=Grace
```

`[property]` traverses an object, canonical non-negative indexes such as `[0]` traverse an array, and terminal `[]` appends an array value. Arrays of objects use explicit indexes; append notation is terminal. Repeating the exact same leaf name, such as `tag=one&tag=two`, also produces an ordered array. Dots are literal characters in property names rather than traversal syntax.

The root is always an object. Indexed arrays must be contiguous from zero when parsing finishes, and one array cannot mix append and indexed notation. Scalar/container conflicts, object/array conflicts, malformed brackets, non-canonical indexes, and the property names `__proto__`, `prototype`, and `constructor` return HTTP `400`. Form objects are materialized with null prototypes.

Form structure is bounded independently of body bytes by `HTTP_MAX_FORM_FIELDS`, `HTTP_MAX_FORM_FIELD_NAME_LENGTH`, `HTTP_MAX_FORM_DEPTH`, and `HTTP_MAX_FORM_ARRAY_INDEX`. Exceeding one of those limits returns HTTP `413`. `request.setBodyLimits()` can lower the same limits for an individual request before its non-multipart body is resolved.

`HttpRequestStream` deliberately bypasses content decoding, both byte limits, `content-length` rejection, JSON/form/multipart parsing, and upload guards. Routes combining it with `HttpBody<T>` or `FileUpload` fail registration.

In-memory object builders are a convenience boundary, not a wire-parser simulation: `HttpRequest.POST(url, object)` and `.json(object)` prepopulate `parsedBody`, so an `HttpBody<T>` route skips byte decoding and JSON parsing. Use a string or buffer with headers, or a real Node request, when testing encodings, malformed JSON, and byte limits. Both transports otherwise share CORS, static routing, route matching, parameter deserialization, middleware, handler, and observer behavior.

## Multipart Uploads

Multipart parsing uses `busboy` and writes uploaded files into temporary directories. The router cleans those temporary upload directories after the request finishes. File parts whose field name is not declared by a `FileUpload` parameter or `FileUpload` body property are rejected before being written.

```typescript
import { FileUpload, HttpBody, http } from '@zyno-io/ts-server-foundation';

interface UploadPayload {
    title: string;
}

@http.controller('/files')
class FileController {
    @http.POST()
    async upload(payload: HttpBody<UploadPayload>, file: FileUpload<{ maxSize: '40MB'; allowedTypes: ['image/jpeg', 'image/png'] }>) {
        return {
            title: payload.title,
            originalName: file.originalName,
            type: file.type,
            size: file.size
        };
    }
}
```

Multipart field `_payload` is parsed as JSON and structurally merged into the body object. Other text fields use the bracket notation above. Disjoint object properties may merge, while duplicate values and incompatible structures return HTTP `400`. Multiple values for the same text field are represented as arrays.

File parts remain top-level only: their names cannot use bracket notation. A `FileUpload` property nested inside another DTO property, or inside an array, fails route registration.

Multipart parsing runs before middleware for routes that declare `HttpBody<T>` or `FileUpload`, and remains guarded on routes without parsed parameters whenever request body bytes are present so undeclared file uploads are rejected. Bodyless routes that inject only `HttpRequest`, or use only custom parameter resolvers, do not parse multipart input eagerly. Use `HttpRequestStream` when the controller must consume the raw multipart bytes without parsing or temporary upload files. Temporary upload directories are automatically removed after request handling completes, including error responses.

## Responses

Plain returned values are JSON serialized. `undefined` ends the response; `EmptyResponse` return annotations produce status `204`.

A `content-type` the handler already set on the injected `HttpResponse` is never overwritten. If that type is not JSON (`application/json` or `+json`) and the handler returns a string, `Buffer`, or `Uint8Array`, the value is written as the body unchanged. Every other returned value is still JSON serialized, under the handler's header. Without a preset header, the router sets `application/json`. Prefer `rawResponse(...)` for new code; the preset-header path exists so a handler that sets its own type is not silently re-encoded.

Responses intentionally do not pass through reflected validation, DTO projection, or a reflected serialization registry. TypeScript return types provide the application contract; at runtime the router sends the value produced by the controller through ordinary `JSON.stringify`. `ApiResponse<T, Status>` affects response metadata and status handling, not runtime value validation.

Use response result helpers for explicit writes:

```typescript
import { emptyResponse, jsonResponse, rawResponse, redirectResponse } from '@zyno-io/ts-server-foundation';

return jsonResponse({ ok: true }, 201);
return redirectResponse('/new-path', 302);
return emptyResponse(204);
return rawResponse(Buffer.from('data'), { contentType: 'application/octet-stream' });
```

### Fetch-Style Handlers

Libraries built on WHATWG `Request`/`Response` (SDK transports, auth libraries, webhook verifiers) can be mounted on a route with `request.toWebRequest()` and `webResponse()`:

```typescript
import { HttpRequest, http, webResponse } from '@zyno-io/ts-server-foundation';

@http.controller('/rpc')
class RpcController {
    @http.POST()
    async handle(request: HttpRequest) {
        const response = await handler.fetch(await request.toWebRequest());
        return webResponse(response);
    }
}
```

`toWebRequest()` reads the body through the guarded reader, so it is decoded and size-limited, and drops `content-encoding`, `content-length`, and hop-by-hop headers to match. On `HttpRequestStream` routes the body bypasses the guard: it is forwarded as a raw stream with its `content-encoding` intact. Only the path and query come from the request target; the origin comes from the `host` header, or from `x-forwarded-proto`/`x-forwarded-host` when `USE_REAL_IP_HEADER` trusts proxy headers. The request's cancellation `signal` is forwarded. A body the router has already consumed, such as a multipart body parsed into uploads, cannot be forwarded and returns `415`.

`webResponse()` copies the status and headers, including repeated `set-cookie`, and streams the body with backpressure. The router awaits the stream, so request cleanup runs after the body finishes. Status and headers are applied with the first body chunk, so a body that fails before then becomes an ordinary `500`; `text/event-stream` responses commit their headers immediately. A failure after the first chunk aborts the connection and is logged as a `500`. A client disconnect cancels the source stream and ends the middleware chain.

The package also exports `OkResponse`, `RedirectResponse`, `EmptyResponse`, and `AnyResponse` return-type helpers. OpenAPI-specific response typing is documented in [OpenAPI](./openapi.md).

For imperative responses, `setHeader()` and `getHeader()` are case-insensitive, `headers` exposes comma-joined values, and `rawHeaders` preserves array values. `writeHead()` accepts an object or header tuples and sets the status before data is written. Call `response.write()`/`response.end()` to stream raw output; after a Node response commits, `headersSent` becomes true and later header changes are ignored. The in-memory response buffers writes and does not model header commitment, so `headersSent` remains false there. A handler that starts a Node stream owns ending it.

The router does not serialize another result after a response has ended or Node headers have been sent. Explicit `HEAD` routes run normally but both Node and in-memory transports suppress their response body while retaining status and headers.

## Errors

Throw `HttpError` or one of the exported helpers for intentional HTTP errors. Unhandled routing, middleware, parameter, and controller errors are returned as status `500` with a normalized JSON body.

`onResponse` is the final workflow and runs after router error normalization. If it throws, an in-memory `app.http.request()` rejects after upload cleanup. At the Node boundary, an uncommitted response becomes a generic `500`; a response whose headers were already committed is ended without appending another error body. Final-response listeners should observe and clean up, not throw as a response-control mechanism.

```typescript
import { HttpBadRequestError, HttpNotFoundError } from '@zyno-io/ts-server-foundation';

throw new HttpBadRequestError('Invalid request');
throw new HttpNotFoundError('User not found');
```

Error responses use this shape:

```json
{ "error": "User not found" }
```

## CORS

Pass `cors` to `createApp()` to apply CORS headers to normal responses, error responses, and preflight requests.

```typescript
const app = createApp({
    controllers: [UserController],
    cors: () => ({
        hosts: ['https://app.example.com'],
        credentials: true
    })
});
```

`HttpCorsOptions` supports `hosts`, `paths`, `methods`, `credentials`, `allowHeaders`, and `exposeHeaders`.

## Middleware

Middleware functions and classes can be attached at controller or route level. Use a function for stateless logic or a closure with fixed
configuration. Use a class when the middleware needs dependency injection or an explicit DI scope.

```typescript
import { HttpBadRequestError, HttpMiddleware, HttpMiddlewareFunction, HttpRequest, HttpResponse, http } from '@zyno-io/ts-server-foundation';

const requireHeader: HttpMiddlewareFunction = request => {
    if (!request.headers['x-request-id']) throw new HttpBadRequestError('Missing request id');
};

class RequireHeaderMiddleware implements HttpMiddleware {
    async handle(request: HttpRequest, _response: HttpResponse) {
        if (!request.headers['x-request-id']) throw new HttpBadRequestError('Missing request id');
    }
}

class AuditMiddleware implements HttpMiddleware {
    async handle(request: HttpRequest) {
        request.context.audited = 'true';
    }
}

@(http.controller('/admin').middleware(RequireHeaderMiddleware))
class AdminController {
    @http.middleware(AuditMiddleware)
    @(http.GET().use(requireHeader))
    async index() {
        return { ok: true };
    }
}
```

Use `http.middleware(...)` as a class or method decorator, or chain `.middleware(...)`/`.use(...)` from `http.controller()` and a route decorator. A middleware function receives the same `HttpRequest` and `HttpResponse` arguments as `HttpMiddleware.handle()`. Middleware continues automatically when it returns; there is no `next` callback. Controller middleware always runs before route middleware. Within each group, middleware runs in the stored decorator/list order; when mixing standalone and chained decorators, remember that TypeScript applies stacked decorators from bottom to top.

Returning a response result such as `jsonResponse(...)` writes and ends the response, short-circuiting the remaining middleware, controller workflow, parameter resolution, and handler. Middleware may also end the supplied `HttpResponse` directly.

Middleware functions are invoked directly, so the registered function and its closure are shared by every request and every router using that decorated controller. An unregistered zero-argument middleware class is instantiated once per router. Registered middleware is resolved through DI and follows its provider scope: singleton by default, once per request for `scope: 'request'`, or once per resolution for `scope: 'transient'`. Register middleware with `scope: 'request'` when it injects request-scoped providers or `HttpRequest`; it then shares the controller's request context. Once a middleware class is registered, DI failures are reported rather than falling back to direct construction.

Singleton middleware must not store request-specific state on the function closure or class instance. Store request-local state on `HttpRequest.store`, or register a class with `scope: 'request'` when instance state is required.

## Static Files

Pass `staticFiles` to `createApp()` to serve files after route matching. Static files are only considered for `GET` requests that do not match a registered route.

```typescript
const app = createApp({
    controllers: [ApiController],
    staticFiles: {
        directory: 'static',
        spaFallback: 'index.html'
    }
});
```

`staticFiles: true` uses the default `static/` directory. `directory` defaults to `static`, `index` to `index.html`, and `spaFallback` to the selected index. A custom fallback is served when no concrete file exists. Static handling is GET-only and never shadows a registered route; unsafe decoded paths return `400`.

Set `spaFallback: false` to serve only concrete files and leave a missing path to the normal router `404` flow.

`headers` adds response headers to static files, as a fixed object or a function of `{ path, file, contentType, fallback }` that returns headers or `undefined`. `content-type` and `content-length` are always set by TSF. Static files are served before routing, so route middleware and workflows can't add headers to them; use this instead, for example to stop the SPA being framed:

```typescript
staticFiles: {
    headers: ({ contentType }) =>
        contentType.startsWith('text/html') ? { 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' } : undefined;
}
```

## Fallback Controllers And SSR

An app can register one request-scoped fallback controller for frontend SSR or another default HTML response. It receives every unmatched `GET` or `HEAD` request, including nested paths, without declaring a route for each frontend page:

```typescript
import { HttpRequest, HttpResponse, createApp, http, rawResponse } from '@zyno-io/ts-server-foundation';

@http.fallback()
class WebController {
    constructor(private readonly renderer: WebRenderer) {}

    async handle(request: HttpRequest, _response: HttpResponse) {
        const page = await this.renderer.render(request.url);
        return rawResponse(page.html, {
            statusCode: page.status,
            contentType: 'text/html; charset=utf-8',
            headers: page.headers
        });
    }
}

const app = createApp({
    controllers: [ApiController],
    fallbackController: WebController,
    staticFiles: { directory: 'dist/client' }
});
```

Concrete controller routes always win. If `staticFiles` is configured, real files such as Vite assets are served before the fallback controller. The controller is then responsible for routing `/`, `/products/a`, and other frontend URLs through its React or Vue SSR bundle. It can return a `404` response when the frontend router has no matching page. `HEAD` runs the same handler, while the runtime suppresses the response body.

`fallbackController` implicitly disables static `index.html` and SPA-fallback handling so Vite's browser entrypoint cannot bypass SSR. Supplying `staticFiles.spaFallback` together with `fallbackController` fails startup because both would answer the same unmatched request. Existing `onRouteNotFound` workflow listeners run first and can end the response before the fallback controller runs.

The framework does not depend on React, Vue, or Vite. Build the browser bundle into `dist/client`, load the framework-specific SSR bundle from the fallback controller, and hydrate it with the matching browser entrypoint. Render data should be intentionally public and safely serialized before it is embedded into the HTML.

## Request Cancellation And Temporary Workspaces

Controllers can use `request.signal` for disconnect cancellation and `request.setDeadline(timeoutMs)`
for an explicit deadline. `await request.workspace({ replayable: true })` lazily shares the multipart
workspace. The router releases it after awaited controller and response workflow work; callbacks are
not required. See [Temporary Workspaces](./temporary-files.md) for replayability, stream/process
ownership, deadlines, and cleanup guarantees.
