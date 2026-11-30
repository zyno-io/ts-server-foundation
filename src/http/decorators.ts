import type { ReflectionParameter } from '../reflection';

import type { ClassType } from '../types';
import type { HttpResponse } from './response';
import type { HttpRequest } from './request';
import type { HttpMethod } from './request';
import type { HttpMiddlewareInput } from './middleware';

export interface ControllerMetadata {
    path: string;
    middlewares: HttpMiddlewareInput[];
}

export interface FallbackControllerMetadata {
    middlewares: HttpMiddlewareInput[];
}

export interface HttpFallbackController {
    handle(request: HttpRequest, response: HttpResponse): unknown | Promise<unknown>;
}

export interface RouteMetadata {
    method: HttpMethod;
    path: string;
    propertyKey: string | symbol;
    middlewares: HttpMiddlewareInput[];
}

/** An extra absolute path that serves a route's handler. See `http.alias()`. */
export interface RouteAliasMetadata {
    /** Absolute path, not joined with the controller path. Uses the same `:param` syntax as route paths. */
    path: string;
    /** Opaque data for application code that reads `HttpRoutePlan.alias`. */
    data?: unknown;
}

export interface RouteParameterResolverContext {
    token?: ClassType | string | symbol | unknown;
    route?: unknown;
    request: HttpRequest;
    response: HttpResponse;
    name: string;
    value: unknown;
    query: HttpRequest['query'];
    parameters: Record<string, unknown>;
    type: ReflectionParameter;
}

export type RouteParameterResolverFunction<T = unknown> = (context: RouteParameterResolverContext) => T | Promise<T>;

export interface RouteParameterResolver<T = unknown> {
    resolve(context: RouteParameterResolverContext): T | Promise<T>;
}

export type RouteParameterResolverObject<T = unknown> = RouteParameterResolver<T>;

export type RouteParameterResolverInput<T = unknown> =
    | RouteParameterResolverFunction<T>
    | RouteParameterResolver<T>
    | ClassType<RouteParameterResolver<T>>;

export interface RouteParameterResolverMetadata {
    type: ClassType;
    resolver: RouteParameterResolverInput;
}

export type RouteParameterResolverRegistry = Record<string, RouteParameterResolverInput>;

const controllerMetadata = new WeakMap<ClassType, ControllerMetadata>();
const fallbackControllerMetadata = new WeakMap<ClassType, FallbackControllerMetadata>();
const routeMetadata = new WeakMap<object, RouteMetadata[]>();
const controllerMiddlewareMetadata = new WeakMap<ClassType, HttpMiddlewareInput[]>();
const routeMiddlewareMetadata = new WeakMap<object, Map<string | symbol, HttpMiddlewareInput[]>>();
const routeAliasMetadata = new WeakMap<object, Map<string | symbol, RouteAliasMetadata[]>>();
const routeParameterResolverMetadata = new WeakMap<ClassType, RouteParameterResolverMetadata[]>();

type ControllerDecorator = ClassDecorator & {
    middleware: (..._middlewares: HttpMiddlewareInput[]) => ClassDecorator;
};

type FallbackControllerDecorator = ClassDecorator & {
    middleware: (..._middlewares: HttpMiddlewareInput[]) => ClassDecorator;
};

type RouteDecorator = MethodDecorator & {
    use: (..._middlewares: HttpMiddlewareInput[]) => MethodDecorator;
    middleware: (..._middlewares: HttpMiddlewareInput[]) => MethodDecorator;
};

function controller(path = ''): ControllerDecorator {
    const middlewares: HttpMiddlewareInput[] = [];
    const decorator = ((target: Function) => {
        const Controller = target as ClassType;
        controllerMetadata.set(Controller, {
            path,
            middlewares: [...(controllerMiddlewareMetadata.get(Controller) ?? []), ...middlewares]
        });
    }) as ControllerDecorator;

    decorator.middleware = (...items: HttpMiddlewareInput[]) => {
        middlewares.push(...items);
        return decorator;
    };
    return decorator;
}

function fallback(): FallbackControllerDecorator {
    const middlewares: HttpMiddlewareInput[] = [];
    const decorator = ((target: Function) => {
        const Controller = target as ClassType;
        fallbackControllerMetadata.set(Controller, {
            middlewares: [...(controllerMiddlewareMetadata.get(Controller) ?? []), ...middlewares]
        });
    }) as FallbackControllerDecorator;

    decorator.middleware = (...items: HttpMiddlewareInput[]) => {
        middlewares.push(...items);
        return decorator;
    };
    return decorator;
}

function route(method: HttpMethod, path = ''): RouteDecorator {
    const middlewares: HttpMiddlewareInput[] = [];
    const decorator = ((_target: object, propertyKey: string | symbol) => {
        const routes = routeMetadata.get(_target) ?? [];
        routes.push({
            method,
            path,
            propertyKey,
            middlewares: [...getRouteMiddlewares(_target, propertyKey), ...middlewares]
        });
        routeMetadata.set(_target, routes);
    }) as unknown as RouteDecorator;

    decorator.use = (...items: HttpMiddlewareInput[]) => {
        middlewares.push(...items);
        return decorator;
    };
    decorator.middleware = decorator.use;
    return decorator;
}

function middleware(...items: HttpMiddlewareInput[]): ClassDecorator & MethodDecorator {
    return ((target: Function | object, propertyKey?: string | symbol) => {
        if (propertyKey === undefined) {
            const Controller = target as ClassType;
            const existing = controllerMiddlewareMetadata.get(Controller) ?? [];
            controllerMiddlewareMetadata.set(Controller, [...existing, ...items]);
            const metadata = controllerMetadata.get(Controller);
            if (metadata) metadata.middlewares.push(...items);
            const fallbackMetadata = fallbackControllerMetadata.get(Controller);
            if (fallbackMetadata) fallbackMetadata.middlewares.push(...items);
            return;
        }

        const existing = getRouteMiddlewares(target, propertyKey);
        setRouteMiddlewares(target, propertyKey, [...existing, ...items]);
        for (const route of routeMetadata.get(target) ?? []) {
            if (route.propertyKey === propertyKey) route.middlewares.push(...items);
        }
    }) as ClassDecorator & MethodDecorator;
}

/**
 * Serves the decorated handler at one more absolute path, for every route declared on it. The alias keeps the
 * route's method, parameters, body, middlewares and response; only the path differs, and it is not joined with the
 * controller path. Path parameters bind by name, so the alias must use the route's parameter names.
 *
 * Aliases never appear in the generated OpenAPI document. `HttpRoutePlan.alias` marks an alias route so listeners
 * and contributors can tell it from the canonical route; `data` is passed through untouched. May be repeated.
 */
function alias(path: string, data?: unknown): MethodDecorator {
    if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('A route alias path must be an absolute path starting with /');
    return ((target: object, propertyKey: string | symbol) => {
        const map = routeAliasMetadata.get(target) ?? new Map<string | symbol, RouteAliasMetadata[]>();
        map.set(propertyKey, [...(map.get(propertyKey) ?? []), { path, ...(data === undefined ? {} : { data }) }]);
        routeAliasMetadata.set(target, map);
    }) as MethodDecorator;
}

function resolveParameter(type: ClassType, resolver: RouteParameterResolverInput): ClassDecorator {
    return target => {
        const Controller = target as unknown as ClassType;
        const existing = routeParameterResolverMetadata.get(Controller) ?? [];
        routeParameterResolverMetadata.set(Controller, [...existing, { type, resolver }]);
    };
}

export const http = {
    controller,
    fallback,
    middleware,
    alias,
    resolveParameter,
    GET: (path?: string) => route('GET', path),
    POST: (path?: string) => route('POST', path),
    PUT: (path?: string) => route('PUT', path),
    PATCH: (path?: string) => route('PATCH', path),
    DELETE: (path?: string) => route('DELETE', path),
    OPTIONS: (path?: string) => route('OPTIONS', path),
    HEAD: (path?: string) => route('HEAD', path)
};

export function getControllerMetadata(controllerClass: ClassType): ControllerMetadata | undefined {
    return controllerMetadata.get(controllerClass);
}

export function getFallbackControllerMetadata(controllerClass: ClassType): FallbackControllerMetadata | undefined {
    return fallbackControllerMetadata.get(controllerClass);
}

export function getRouteMetadata(controllerClass: ClassType): RouteMetadata[] {
    return routeMetadata.get(controllerClass.prototype) ?? [];
}

export function getRouteAliasMetadata(controllerClass: ClassType, propertyKey: string | symbol): RouteAliasMetadata[] {
    return routeAliasMetadata.get(controllerClass.prototype)?.get(propertyKey) ?? [];
}

export function getRouteParameterResolverMetadata(controllerClass: ClassType): RouteParameterResolverMetadata[] {
    return routeParameterResolverMetadata.get(controllerClass) ?? [];
}

function getRouteMiddlewares(target: object, propertyKey: string | symbol): HttpMiddlewareInput[] {
    return routeMiddlewareMetadata.get(target)?.get(propertyKey) ?? [];
}

function setRouteMiddlewares(target: object, propertyKey: string | symbol, middlewares: HttpMiddlewareInput[]): void {
    const map = routeMiddlewareMetadata.get(target) ?? new Map<string | symbol, HttpMiddlewareInput[]>();
    map.set(propertyKey, middlewares);
    routeMiddlewareMetadata.set(target, map);
}
