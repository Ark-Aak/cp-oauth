import { defineEventHandler, getRequestURL, setHeader, setResponseHeaders } from 'h3';

const AUTH_PAGES: Record<string, true> = {
    '/login': true,
    '/register': true,
    '/forgot-password': true,
    '/reset-password': true,
    '/email-verified': true,
    '/oauth/authorize': true
};
const PRIVATE_API_PREFIXES = [
    '/api/auth/',
    '/api/account/',
    '/api/admin/',
    '/api/oauth/',
    '/api/cap/'
];

export default defineEventHandler(event => {
    const path = getRequestURL(event).pathname;
    const normalizedPath = path.length > 1 ? path.replace(/\/+$/, '') : path;
    setResponseHeaders(event, {
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
    });

    const sensitivePage =
        Object.hasOwn(AUTH_PAGES, normalizedPath) ||
        normalizedPath.startsWith('/oauth/thirdparty/') ||
        normalizedPath === '/admin' ||
        normalizedPath.startsWith('/admin/') ||
        normalizedPath === '/profile' ||
        normalizedPath === '/developer';
    if (sensitivePage) {
        setHeader(event, 'content-security-policy', "frame-ancestors 'none'");
    }

    if (sensitivePage || PRIVATE_API_PREFIXES.some(prefix => normalizedPath.startsWith(prefix))) {
        setHeader(event, 'cache-control', 'no-store');
    }
});
