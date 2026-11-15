/**
 * Strict request-target path validation.
 *
 * Routing matches `request.path`, which is derived with the WHATWG URL parser. That parser treats `\` as `/`
 * and resolves dot segments, whereas reverse proxies (nginx, ingress controllers) typically match the raw
 * path. Any disagreement between the two lets a request pass a path-prefix rule meant for one route and reach
 * another. Rejecting every request whose normalized path differs from the raw path closes that gap.
 */

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const SAFE_LITERAL = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/%]$/;
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** Returns the raw path component of a request target (no query/fragment, no absolute-form origin). */
export function getRawRequestPath(url: string): string {
    let target = url;
    const fragment = target.indexOf('#');
    if (fragment !== -1) target = target.slice(0, fragment);
    const query = target.indexOf('?');
    if (query !== -1) target = target.slice(0, query);
    const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/.exec(target);
    if (absolute) target = target.slice(absolute[0].length) || '/';
    return target;
}

/**
 * Canonical form used to compare two spellings of a path: escapes of unreserved characters are decoded,
 * every remaining escape is upper-cased, and any character outside the URL-safe set is percent-encoded.
 */
function canonicalizePath(path: string): string {
    let result = '';
    for (let i = 0; i < path.length; i++) {
        const char = path[i];
        if (char === '%' && /^[0-9A-Fa-f]{2}$/.test(path.slice(i + 1, i + 3))) {
            const decoded = String.fromCharCode(parseInt(path.slice(i + 1, i + 3), 16));
            result += UNRESERVED.test(decoded) ? decoded : `%${path.slice(i + 1, i + 3).toUpperCase()}`;
            i += 2;
            continue;
        }
        if (SAFE_LITERAL.test(char)) {
            result += char;
            continue;
        }
        const codePoint = path.codePointAt(i)!;
        const text = String.fromCodePoint(codePoint);
        if (codePoint > 0xffff) i++;
        for (const byte of Buffer.from(text, 'utf8')) result += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
    return result;
}

/**
 * Returns a human-readable reason when the request target is ambiguous between the raw and normalized
 * path, or `undefined` when it is safe to route.
 */
export function findAmbiguousRequestPath(url: string, normalizedPath: string): string | undefined {
    const raw = getRawRequestPath(url);
    if (raw === '*') return undefined;
    if (raw.includes('\\') || /%5c/i.test(raw)) return 'Backslashes are not allowed in the request path';
    if (raw.split('/').some(segment => DOT_SEGMENT.test(segment))) return 'Dot segments are not allowed in the request path';
    if (canonicalizePath(raw) !== canonicalizePath(normalizedPath)) return 'Request path is not in normalized form';
    return undefined;
}
