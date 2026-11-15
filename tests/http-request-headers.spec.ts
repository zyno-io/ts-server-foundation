import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import { createApp, http, HttpRequest } from '../src';

@http.controller()
class HeaderController {
    @http.GET('/healthz-like')
    health() {
        return { ok: true };
    }

    @http.GET('/echo')
    echo(request: HttpRequest) {
        return { keys: Object.keys(request.headers), proto: Object.getPrototypeOf(request.headers) };
    }
}

const hostile = [
    'name',
    'length',
    'caller',
    'arguments',
    'prototype',
    'apply',
    'call',
    'bind',
    'constructor',
    'tostring',
    'hasownproperty',
    'valueof',
    '__proto__'
];

describe('request header store', () => {
    it('stores and reads hostile header names', () => {
        for (const name of hostile) {
            const request = HttpRequest.GET('/x', { [name]: 'value' });
            assert.equal(request.headers[name], 'value', name);
            assert.ok(Object.keys(request.headers).includes(name), name);
            request.headers[name] = 'changed';
            assert.equal(request.headers[name], 'changed', name);
            request.header(name, 'viaHeader');
            assert.equal(request.headers[name], 'viaHeader', name);
            request.headers({ [name]: 'viaCall' });
            assert.equal(request.headers[name], 'viaCall', name);
            assert.equal(name in request.headers, true);
            delete request.headers[name];
            assert.equal(request.headers[name], undefined, name);
        }
    });

    it('does not leak prototype or function members for absent headers', () => {
        const request = HttpRequest.GET('/x', { 'x-a': '1' });
        for (const name of hostile) assert.equal(request.headers[name], undefined, name);
        assert.deepEqual(Object.keys(request.headers), ['x-a']);
        assert.equal(({} as Record<string, unknown>).polluted, undefined);
    });

    it('keeps the callable and spread APIs', () => {
        const request = HttpRequest.GET('/x', { 'X-Mixed': 'A' });
        assert.equal(request.headers({ Other: 'b' }), request);
        assert.deepEqual({ ...request.headers }, { 'x-mixed': 'A', other: 'b' });
        assert.deepEqual(Object.entries(request.headers), [
            ['x-mixed', 'A'],
            ['other', 'b']
        ]);
    });

    it('routes in-memory requests carrying hostile headers', async () => {
        const app = createApp({ controllers: [HeaderController] });
        for (const name of hostile) {
            const response = await app.request(HttpRequest.GET('/healthz-like', { [name]: 'x' }));
            assert.equal(response.statusCode, 200, name);
            const health = await app.request(HttpRequest.GET('/healthz', { [name]: 'x' }));
            assert.equal(health.statusCode, 200, name);
        }
    });

    it('serves real requests carrying hostile headers', async () => {
        const app = createApp({ controllers: [HeaderController] });
        const server = await app.http.listen(0, '127.0.0.1');
        const { port } = server.address() as AddressInfo;
        try {
            for (const name of hostile) {
                for (const path of ['/healthz-like', '/healthz']) {
                    const socket = connect(port, '127.0.0.1');
                    await once(socket, 'connect');
                    socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${name}: x\r\n\r\n`);
                    const chunks: Buffer[] = [];
                    for await (const chunk of socket) chunks.push(chunk as Buffer);
                    assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1\.1 200/, `${name} ${path}`);
                }
            }
        } finally {
            await app.stop();
        }
    });
});
