import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import { createApp, http, HttpRequest } from '../src';
import { findAmbiguousRequestPath } from '../src/http/request-path';

@http.controller()
class PathController {
    @http.GET('/admin')
    admin() {
        return { route: 'admin' };
    }

    @http.GET('/public/info')
    info() {
        return { route: 'info' };
    }

    @http.GET('/files/:name')
    file(name: string) {
        return { route: 'file', name };
    }

    @http.GET('/slash/')
    slash() {
        return { route: 'slash' };
    }
}

async function rawRequest(port: number, target: string): Promise<{ status: number; body: string }> {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]), body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n') };
}

const rejected = [
    '/public/..\\admin',
    '/public\\..\\admin',
    '/public/%5cadmin',
    '/public/%5Cadmin',
    '/public/../admin',
    '/public/./info',
    '/public/%2e%2e/admin',
    '/public/%2E./admin',
    '/public/.%2e/admin',
    '/public/%2e/info',
    '/public/info/..',
    '/public/info/.',
    '//evil.example/admin',
    '/public/in\tfo',
    'http://localhost/public/../admin',
    '/public/../admin?ok=1'
];

const accepted: Array<[string, string]> = [
    ['/admin', 'admin'],
    ['/admin?x=1&y=..%5c', 'admin'],
    ['/admin#fragment', 'admin'],
    ['/public/info', 'info'],
    ['/files/a%20b', 'file'],
    ['/files/a b', 'file'],
    ['/files/%E2%9C%93', 'file'],
    ['/files/%e2%9c%93', 'file'],
    ['/files/✓', 'file'],
    ['/files/a%2Fb', 'file'],
    ['/files/a..b', 'file'],
    ['/files/.hidden', 'file'],
    ['/files/%41bc', 'file'],
    ['/slash/', 'slash'],
    ['/files/h%C3%A9llo', 'file'],
    ['/files/héllo', 'file'],
    ['http://localhost/admin', 'admin']
];

describe('strict request paths', () => {
    it('detects ambiguous paths in the helper', () => {
        for (const target of rejected) {
            const path = new URL(target, 'http://localhost').pathname;
            assert.ok(findAmbiguousRequestPath(target, path), `expected ${JSON.stringify(target)} to be rejected`);
        }
        for (const [target] of accepted) {
            const path = new URL(target, 'http://localhost').pathname;
            assert.equal(findAmbiguousRequestPath(target, path), undefined, `expected ${JSON.stringify(target)} to be accepted`);
        }
        assert.equal(findAmbiguousRequestPath('*', '/*'), undefined);
    });

    it('rejects ambiguous paths with 400 and keeps legitimate paths working in memory', async () => {
        const app = createApp({ controllers: [PathController] });
        for (const target of rejected) {
            const response = await app.request(HttpRequest.GET(target));
            assert.equal(response.statusCode, 400, target);
            assert.match(response.json.error, /not allowed|normalized/);
        }
        for (const [target, route] of accepted) {
            const response = await app.request(HttpRequest.GET(target));
            assert.equal(response.statusCode, 200, target);
            assert.equal(response.json.route, route);
        }
        assert.equal((await app.request(HttpRequest.GET('/files/a%20b'))).json.name, 'a b');
    });

    it('rejects ambiguous paths before CORS preflight handling', async () => {
        const app = createApp({ controllers: [PathController] });
        const response = await app.request(HttpRequest.OPTIONS('/public/..\\admin', { origin: 'http://example.com' }));
        assert.equal(response.statusCode, 400);
    });

    it('rejects ambiguous raw request targets on a real server', async () => {
        const app = createApp({ controllers: [PathController] });
        const server = await app.http.listen(0, '127.0.0.1');
        const { port } = server.address() as AddressInfo;
        try {
            for (const target of rejected.filter(t => !/[\t]/.test(t))) {
                const response = await rawRequest(port, target.replace('http://localhost', ''));
                assert.equal(response.status, 400, target);
            }
            const ok = await rawRequest(port, '/public/info');
            assert.equal(ok.status, 200);
            assert.equal(JSON.parse(ok.body.replace(/^[0-9a-f]+\r\n/i, '').replace(/\r\n0\r\n\r\n$/, '')).route, 'info');
            assert.equal((await rawRequest(port, '/files/a%20b?q=1')).status, 200);
            assert.equal((await rawRequest(port, '/files/h%C3%A9llo')).status, 200);
            assert.equal((await rawRequest(port, '/slash/')).status, 200);
        } finally {
            await app.stop();
        }
    });

    it('can be disabled with HTTP_STRICT_REQUEST_PATH=false', async () => {
        const app = createApp({ controllers: [PathController], defaultConfig: { HTTP_STRICT_REQUEST_PATH: false } });
        const response = await app.request(HttpRequest.GET('/public/..\\admin'));
        assert.equal(response.statusCode, 200);
        assert.equal(response.json.route, 'admin');
    });
});
