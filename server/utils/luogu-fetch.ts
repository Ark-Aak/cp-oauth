import https from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';

export const LUOGU_USER_AGENT = 'Mozilla/5.0 (compatible; CPOAuth/1.0)';
export const LUOGU_ALLOWED_HOSTS: Record<string, true> = {
    'luogu.com': true,
    'www.luogu.com': true,
    'luogu.com.cn': true,
    'www.luogu.com.cn': true
};

const ALLOWED_PROXY_PROTOCOLS = new Set(['socks5h:', 'socks5:', 'socks4a:', 'socks4:']);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

let cachedProxyUrl = '';
let cachedAgent: SocksProxyAgent | null = null;

function getLuoguProxyUrl(): string {
    try {
        if (typeof useRuntimeConfig === 'function') {
            const configured = useRuntimeConfig().luoguProxyUrl;
            if (typeof configured === 'string' && configured.trim()) {
                return configured.trim();
            }
        }
    } catch {
        // Ignore missing Nuxt runtime context in standalone unit tests.
    }
    return (process.env.NUXT_LUOGU_PROXY_URL || '').trim();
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

function fetchViaSocksProxy(
    urlString: string,
    proxyUrl: string,
    headers: Record<string, string>,
    timeoutMs: number,
    redirectsLeft = MAX_REDIRECTS
): Promise<unknown> {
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
                const location = res.headers.location;
                if (
                    [301, 302, 303, 307, 308].includes(statusCode) &&
                    typeof location === 'string' &&
                    location
                ) {
                    res.resume();
                    if (redirectsLeft <= 0) {
                        reject(new Error('Too many redirects from Luogu'));
                        return;
                    }
                    let nextUrl: string;
                    try {
                        nextUrl = new URL(location, parsed).toString();
                    } catch {
                        reject(new Error('Invalid redirect URL from Luogu'));
                        return;
                    }
                    fetchViaSocksProxy(nextUrl, proxyUrl, headers, timeoutMs, redirectsLeft - 1)
                        .then(resolve)
                        .catch(reject);
                    return;
                }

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
                    if (statusCode === 404) {
                        reject(createStatusError('Luogu resource not found', 404));
                        return;
                    }
                    if (statusCode < 200 || statusCode >= 300) {
                        reject(
                            createStatusError(
                                `Luogu responded with HTTP ${statusCode}`,
                                statusCode || 502
                            )
                        );
                        return;
                    }
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch {
                        reject(new Error('Invalid JSON response from Luogu'));
                    }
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

export async function fetchLuoguJson(
    url: string,
    options?: { timeoutMs?: number; headers?: Record<string, string> }
): Promise<unknown> {
    const headers: Record<string, string> = {
        'user-agent': LUOGU_USER_AGENT,
        accept: 'application/json',
        'x-lentille-request': 'content-only',
        ...options?.headers
    };
    const proxyUrl = getLuoguProxyUrl();
    if (proxyUrl) {
        return fetchViaSocksProxy(url, proxyUrl, headers, options?.timeoutMs ?? 15_000);
    }
    return $fetch(url, {
        method: 'GET',
        timeout: options?.timeoutMs ?? 10_000,
        retry: 0,
        headers
    });
}
