import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { consola } from 'consola';
import { SocksProxyAgent } from 'socks-proxy-agent';

const logger = consola.withTag('luogu:fetch');

export const LUOGU_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/98.0.4758.102 Safari/537.36 CPOAuth/1.0';
export const LUOGU_ALLOWED_HOSTS: Record<string, true> = {
    'luogu.com': true,
    'www.luogu.com': true,
    'luogu.com.cn': true,
    'www.luogu.com.cn': true
};

const ALLOWED_PROXY_PROTOCOLS = new Set(['socks5h:', 'socks5:', 'socks4a:', 'socks4:']);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const NEWNYM_LOCK_KEY = 'cp-oauth:v2:luogu:tor:newnym:lock';
const NEWNYM_LOCK_TTL_MS = 30_000;
const CONTROL_TIMEOUT_MS = 10_000;

let cachedProxyUrl = '';
let cachedAgent: SocksProxyAgent | null = null;

interface RawSocksResponse {
    statusCode: number;
    headers: IncomingHttpHeaders;
    body: string;
}

function readRuntimeString(key: string, envKey: string): string {
    try {
        if (typeof useRuntimeConfig === 'function') {
            const config = useRuntimeConfig() as Record<string, unknown>;
            const value = config[key];
            if (typeof value === 'string' && value.trim()) {
                return value.trim();
            }
        }
    } catch {
        // Ignore missing Nuxt runtime context in standalone unit tests.
    }
    return (process.env[envKey] || '').trim();
}

function getLuoguProxyUrl(): string {
    return readRuntimeString('luoguProxyUrl', 'NUXT_LUOGU_PROXY_URL');
}

function getTorControlConfig() {
    const host =
        readRuntimeString('luoguTorControlHost', 'NUXT_LUOGU_TOR_CONTROL_HOST') || '127.0.0.1';
    const rawPort =
        readRuntimeString('luoguTorControlPort', 'NUXT_LUOGU_TOR_CONTROL_PORT') || '9051';
    const port = Number.parseInt(rawPort, 10);
    const password = readRuntimeString(
        'luoguTorControlPassword',
        'NUXT_LUOGU_TOR_CONTROL_PASSWORD'
    );
    const rawCooldown =
        readRuntimeString('luoguTorNewnymCooldownMs', 'NUXT_LUOGU_TOR_NEWNYM_COOLDOWN_MS') ||
        '5000';
    const parsedCooldown = Number.parseInt(rawCooldown, 10);
    const cooldownMs =
        Number.isFinite(parsedCooldown) && parsedCooldown >= 0 ? parsedCooldown : 5000;
    return { host, port, password, cooldownMs };
}

function getSocksAgent(proxyUrl: string): SocksProxyAgent {
    let parsed: URL;
    try {
        parsed = new URL(proxyUrl);
    } catch {
        throw new Error('Invalid Luogu SOCKS proxy URL');
    }
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
        throw new Error(`Unsupported Luogu proxy protocol: ${parsed.protocol}`);
    }
    if (cachedProxyUrl !== proxyUrl || !cachedAgent) {
        cachedAgent = new SocksProxyAgent(proxyUrl);
        cachedProxyUrl = proxyUrl;
    }
    return cachedAgent;
}

function createStatusError(message: string, statusCode: number): Error & { statusCode: number } {
    const error = new Error(message) as Error & { statusCode: number };
    error.statusCode = statusCode;
    return error;
}

function sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
    const cookies: Record<string, string> = {};
    if (!header) return cookies;
    for (const part of header.split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        cookies[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1);
    }
    return cookies;
}

export function mergeSetCookieToHeaders(
    setCookie: string | string[] | undefined,
    headers: Record<string, string>
): void {
    if (!setCookie) return;
    const entries = Array.isArray(setCookie) ? setCookie : [setCookie];
    if (entries.length === 0) return;
    const existing = parseCookieHeader(headers.cookie ?? headers.Cookie);
    for (const entry of entries) {
        const pair = entry.split(';', 1)[0]?.trim();
        if (!pair) continue;
        const eqIdx = pair.indexOf('=');
        if (eqIdx <= 0) continue;
        existing[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1);
    }
    delete headers.Cookie;
    headers.cookie = Object.entries(existing)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
}

function extractLuoguErrorMeta(raw: unknown): {
    errorCode?: number;
    errorMessage?: string;
    errorType?: string;
} {
    let parsed: unknown = raw;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return {};
        }
    }
    if (!parsed || typeof parsed !== 'object') return {};
    const payload = (parsed as Record<string, unknown>).data;
    if (!payload || typeof payload !== 'object') return {};
    const record = payload as Record<string, unknown>;
    const meta: { errorCode?: number; errorMessage?: string; errorType?: string } = {};
    if (typeof record.errorCode === 'number' && Number.isFinite(record.errorCode)) {
        meta.errorCode = record.errorCode;
    }
    if (typeof record.errorMessage === 'string' && record.errorMessage.trim()) {
        meta.errorMessage = record.errorMessage.trim();
    }
    if (typeof record.errorType === 'string' && record.errorType.trim()) {
        meta.errorType = record.errorType.trim();
    }
    return meta;
}

export function isLuoguApplication403(raw: unknown): boolean {
    let parsed: unknown = raw;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return false;
        }
    }
    if (!parsed || typeof parsed !== 'object') return false;
    const record = parsed as Record<string, unknown>;
    if (record.template === 'error') return true;
    const meta = extractLuoguErrorMeta(parsed);
    return (
        meta.errorCode !== undefined ||
        meta.errorMessage !== undefined ||
        meta.errorType !== undefined
    );
}

export function isTorRetryableResponse(statusCode: number, rawBody: unknown): boolean {
    return statusCode === 429 || (statusCode === 403 && !isLuoguApplication403(rawBody));
}

export function isRetriableRequestError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const code = 'code' in error ? String(error.code) : '';
    const message = 'message' in error ? String(error.message) : '';
    return (
        code === 'ECONNABORTED' ||
        code === 'ETIMEDOUT' ||
        code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        message.includes('timeout')
    );
}

function escapeControlPassword(password: string): string {
    if (/\r|\n/.test(password)) {
        throw new Error('Tor control password must not contain line breaks');
    }
    return password.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function connectControlPort(host: string, port: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host, port });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('Tor control connection timeout'));
        }, CONTROL_TIMEOUT_MS);
        socket.once('connect', () => {
            clearTimeout(timer);
            resolve(socket);
        });
        socket.once('error', error => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function sendControlCommand(socket: net.Socket, command: string): Promise<string> {
    return new Promise((resolve, reject) => {
        let buffer = '';
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error(`Tor control command timeout: ${command.split(' ')[0]}`));
        }, CONTROL_TIMEOUT_MS);
        const cleanup = () => {
            clearTimeout(timer);
            socket.off('data', onData);
            socket.off('error', onError);
        };
        const onError = (error: Error) => {
            cleanup();
            reject(error);
        };
        const onData = (chunk: Buffer | string) => {
            buffer += chunk.toString();
            const lines = buffer.split(/\r?\n/).filter(Boolean);
            const lastLine = lines[lines.length - 1];
            if (!lastLine || !/^\d{3} /.test(lastLine)) return;
            cleanup();
            if (lastLine.startsWith('2')) {
                resolve(buffer);
            } else {
                reject(new Error(`Tor control command failed: ${lastLine}`));
            }
        };
        socket.on('data', onData);
        socket.on('error', onError);
        socket.write(`${command}\r\n`);
    });
}

async function acquireNewnymLock(): Promise<string | null | undefined> {
    try {
        const { getRedis } = await import('./redis');
        const redis = getRedis();
        const token = randomUUID();
        const result = await redis.set(NEWNYM_LOCK_KEY, token, 'PX', NEWNYM_LOCK_TTL_MS, 'NX');
        return result === 'OK' ? token : null;
    } catch {
        // Standalone tests or transient Redis issues should not block best-effort rotation.
        return undefined;
    }
}

async function releaseNewnymLock(token: string): Promise<void> {
    try {
        const { getRedis } = await import('./redis');
        const redis = getRedis();
        await redis.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            NEWNYM_LOCK_KEY,
            token
        );
    } catch {
        // Lock expires automatically via PX TTL.
    }
}

async function rotateTorExitIp(): Promise<void> {
    const { host, port, password, cooldownMs } = getTorControlConfig();
    if (!password || !Number.isInteger(port) || port <= 0 || port > 65535) {
        return;
    }
    const lockToken = await acquireNewnymLock();
    if (lockToken === null) {
        await sleep(cooldownMs);
        return;
    }
    try {
        const socket = await connectControlPort(host, port);
        try {
            await sendControlCommand(socket, `AUTHENTICATE "${escapeControlPassword(password)}"`);
            await sendControlCommand(socket, 'SIGNAL NEWNYM');
            await sendControlCommand(socket, 'QUIT');
        } finally {
            socket.end();
        }
        await sleep(cooldownMs);
    } catch (error) {
        logger.warn({ error }, 'Failed to rotate Tor exit IP');
    } finally {
        if (lockToken) await releaseNewnymLock(lockToken);
    }
}

function requestRawViaSocks(
    urlString: string,
    proxyUrl: string,
    headers: Record<string, string>,
    timeoutMs: number
): Promise<RawSocksResponse> {
    let parsed: URL;
    try {
        parsed = new URL(urlString);
    } catch {
        return Promise.reject(new Error('Invalid Luogu request URL'));
    }
    if (parsed.protocol !== 'https:' || !Object.hasOwn(LUOGU_ALLOWED_HOSTS, parsed.hostname)) {
        return Promise.reject(new Error('Disallowed Luogu request URL'));
    }

    let agent: SocksProxyAgent;
    try {
        agent = getSocksAgent(proxyUrl);
    } catch (error) {
        return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
        const req = https.request(
            parsed,
            {
                method: 'GET',
                agent,
                headers: {
                    ...headers,
                    'accept-encoding': 'identity'
                },
                timeout: timeoutMs
            },
            res => {
                const statusCode = res.statusCode ?? 0;
                const chunks: Buffer[] = [];
                let totalBytes = 0;

                res.on('data', (chunk: Buffer | string) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    totalBytes += buf.length;
                    if (totalBytes > MAX_RESPONSE_BYTES) {
                        req.destroy(new Error('Luogu response exceeded maximum allowed size'));
                        return;
                    }
                    chunks.push(buf);
                });

                res.on('end', () => {
                    resolve({
                        statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8')
                    });
                });

                res.on('error', reject);
            }
        );

        req.on('timeout', () => {
            req.destroy(new Error('Luogu request timed out'));
        });
        req.on('error', reject);
        req.end();
    });
}

async function requestLuoguOnceViaSocks(
    url: string,
    proxyUrl: string,
    baseHeaders: Record<string, string>,
    timeoutMs: number
): Promise<RawSocksResponse> {
    const headers: Record<string, string> = { ...baseHeaders };
    let resp = await requestRawViaSocks(url, proxyUrl, headers, timeoutMs);

    // Modern C3VK: 302 redirect carries C3VK cookie; merge Set-Cookie and retry original URL once.
    if (resp.statusCode === 302 && resp.headers.location) {
        mergeSetCookieToHeaders(resp.headers['set-cookie'], headers);
        resp = await requestRawViaSocks(url, proxyUrl, headers, timeoutMs);
    }

    // Legacy C3VK: HTML challenge page sets C3VK token via inline script.
    if (resp.statusCode === 200) {
        const legacyMatch = resp.body.match(/C3VK=([a-zA-Z0-9]+);/);
        if (legacyMatch) {
            mergeSetCookieToHeaders(`C3VK=${legacyMatch[1]}`, headers);
            resp = await requestRawViaSocks(url, proxyUrl, headers, timeoutMs);
        }
    }

    return resp;
}

async function requestViaTorWithRotation(
    url: string,
    proxyUrl: string,
    headers: Record<string, string>,
    timeoutMs: number
): Promise<unknown> {
    let resp: RawSocksResponse | undefined;
    try {
        const first = await requestLuoguOnceViaSocks(url, proxyUrl, headers, timeoutMs);
        if (!isTorRetryableResponse(first.statusCode, first.body)) {
            resp = first;
        } else {
            logger.warn(
                { url, statusCode: first.statusCode },
                'Luogu Tor request was blocked or rate limited; rotating exit IP'
            );
        }
    } catch (error) {
        if (!isRetriableRequestError(error)) {
            throw error;
        }
        logger.warn({ url }, 'Luogu Tor request failed with retriable error; rotating exit IP');
    }

    if (!resp) {
        await rotateTorExitIp();
        resp = await requestLuoguOnceViaSocks(url, proxyUrl, headers, timeoutMs);
    }

    if (resp.statusCode === 404) {
        throw createStatusError('Luogu resource not found', 404);
    }
    if (resp.statusCode < 200 || resp.statusCode >= 300) {
        throw createStatusError(
            `Luogu responded with HTTP ${resp.statusCode}`,
            resp.statusCode || 502
        );
    }
    return JSON.parse(resp.body);
}

export async function fetchLuoguJson(
    url: string,
    options?: { timeoutMs?: number; headers?: Record<string, string> }
): Promise<unknown> {
    const headers: Record<string, string> = {
        'user-agent': LUOGU_USER_AGENT,
        accept: 'application/json; charset=UTF-8',
        'x-luogu-type': 'content-only',
        'x-lentille-request': 'content-only',
        ...options?.headers
    };
    const proxyUrl = getLuoguProxyUrl();
    if (proxyUrl) {
        return requestViaTorWithRotation(url, proxyUrl, headers, options?.timeoutMs ?? 20_000);
    }
    return $fetch(url, {
        method: 'GET',
        timeout: options?.timeoutMs ?? 10_000,
        retry: 0,
        headers
    });
}
