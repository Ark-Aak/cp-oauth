import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createError } from 'h3';
import prisma from './prisma';
import { getDataEncryptionKey } from './data-encryption';
import { decryptSecret, encryptSecret } from './secrets';

export const OIDC_SIGNING_KEY_CONFIG_KEY = '__oidc_signing_key';
export const OIDC_SIGNING_KEY_CONTEXT = `SystemConfig:${OIDC_SIGNING_KEY_CONFIG_KEY}`;
const OIDC_KEY_LOCK_NAMESPACE = 20261129;
const OIDC_KEY_LOCK_KEY = 1;

export interface OidcPublicJwk {
    kty: 'RSA';
    use: 'sig';
    alg: 'RS256';
    kid: string;
    n: string;
    e: string;
}

export interface OidcKeyRecord {
    kid: string;
    privateKeyPem: string;
    publicJwk: OidcPublicJwk;
}

export interface OidcKeySet {
    activeKid: string;
    keys: OidcKeyRecord[];
}

export interface OidcIdTokenUser {
    id: string;
    username: string;
    displayName: string | null;
    avatarUrl: string | null;
    email: string;
    emailVerified: boolean;
}

const OIDC_KEY_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedKeySet: { value: OidcKeySet; expiresAt: number } | null = null;

export function clearOidcKeyCache(): void {
    cachedKeySet = null;
}

function isValidPublicJwk(value: unknown): value is OidcPublicJwk {
    if (!value || typeof value !== 'object') return false;
    const jwk = value as Record<string, unknown>;
    return (
        jwk.kty === 'RSA' &&
        jwk.use === 'sig' &&
        jwk.alg === 'RS256' &&
        typeof jwk.kid === 'string' &&
        jwk.kid.length > 0 &&
        typeof jwk.n === 'string' &&
        jwk.n.length > 0 &&
        typeof jwk.e === 'string' &&
        jwk.e.length > 0
    );
}

function parseOidcKeySet(raw: string): OidcKeySet {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid OIDC key set');
    }
    const candidate = parsed as { activeKid?: unknown; keys?: unknown };
    if (
        typeof candidate.activeKid !== 'string' ||
        !candidate.activeKid ||
        !Array.isArray(candidate.keys) ||
        candidate.keys.length === 0
    ) {
        throw new Error('Invalid OIDC key set');
    }
    const keys: OidcKeyRecord[] = candidate.keys.map(entry => {
        if (!entry || typeof entry !== 'object') {
            throw new Error('Invalid OIDC key record');
        }
        const record = entry as { kid?: unknown; privateKeyPem?: unknown; publicJwk?: unknown };
        if (
            typeof record.kid !== 'string' ||
            !record.kid ||
            typeof record.privateKeyPem !== 'string' ||
            !record.privateKeyPem ||
            !isValidPublicJwk(record.publicJwk) ||
            record.publicJwk.kid !== record.kid
        ) {
            throw new Error('Invalid OIDC key record');
        }
        return {
            kid: record.kid,
            privateKeyPem: record.privateKeyPem,
            publicJwk: {
                kty: 'RSA',
                use: 'sig',
                alg: 'RS256',
                kid: record.publicJwk.kid,
                n: record.publicJwk.n,
                e: record.publicJwk.e
            }
        };
    });
    if (!keys.some(key => key.kid === candidate.activeKid)) {
        throw new Error('Active OIDC signing key missing from key set');
    }
    return { activeKid: candidate.activeKid, keys };
}

/** Generate an RSA-2048 signing keypair with an RFC 7638 JWK thumbprint kid. */
export function generateOidcKeyRecord(): OidcKeyRecord {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const jwk = createPublicKey(publicKey).export({ format: 'jwk' });
    if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') {
        throw new Error('Unexpected RSA JWK export');
    }
    const kid = createHash('sha256')
        .update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n }))
        .digest('base64url');
    return {
        kid,
        privateKeyPem: privateKey,
        publicJwk: {
            kty: 'RSA',
            use: 'sig',
            alg: 'RS256',
            kid,
            n: jwk.n,
            e: jwk.e
        }
    };
}

export function buildJwksDocument(keys: readonly OidcKeyRecord[]): { keys: OidcPublicJwk[] } {
    return {
        keys: keys.map(({ publicJwk }) => ({
            kty: publicJwk.kty,
            use: publicJwk.use,
            alg: publicJwk.alg,
            kid: publicJwk.kid,
            n: publicJwk.n,
            e: publicJwk.e
        }))
    };
}

export async function getActiveOidcKeySet(): Promise<OidcKeySet> {
    const now = Date.now();
    if (cachedKeySet && cachedKeySet.expiresAt > now) {
        return cachedKeySet.value;
    }

    const encryptionKey = getDataEncryptionKey();
    const existing = await prisma.systemConfig.findUnique({
        where: { key: OIDC_SIGNING_KEY_CONFIG_KEY },
        select: { value: true }
    });
    if (existing?.value) {
        try {
            const keySet = parseOidcKeySet(
                decryptSecret(existing.value, OIDC_SIGNING_KEY_CONTEXT, encryptionKey)
            );
            cachedKeySet = { value: keySet, expiresAt: now + OIDC_KEY_CACHE_TTL_MS };
            return keySet;
        } catch {
            throw createError({
                statusCode: 503,
                message: 'OIDC signing key is unavailable'
            });
        }
    }

    const initialized = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OIDC_KEY_LOCK_NAMESPACE}::integer, ${OIDC_KEY_LOCK_KEY}::integer)`;
        const current = await tx.systemConfig.findUnique({
            where: { key: OIDC_SIGNING_KEY_CONFIG_KEY },
            select: { value: true }
        });
        if (current?.value) {
            try {
                return parseOidcKeySet(
                    decryptSecret(current.value, OIDC_SIGNING_KEY_CONTEXT, encryptionKey)
                );
            } catch {
                throw createError({
                    statusCode: 503,
                    message: 'OIDC signing key is unavailable'
                });
            }
        }
        const record = generateOidcKeyRecord();
        const keySet: OidcKeySet = { activeKid: record.kid, keys: [record] };
        const encrypted = encryptSecret(
            JSON.stringify(keySet),
            OIDC_SIGNING_KEY_CONTEXT,
            encryptionKey
        );
        await tx.systemConfig.upsert({
            where: { key: OIDC_SIGNING_KEY_CONFIG_KEY },
            update: { value: encrypted },
            create: { key: OIDC_SIGNING_KEY_CONFIG_KEY, value: encrypted }
        });
        return keySet;
    });

    cachedKeySet = { value: initialized, expiresAt: Date.now() + OIDC_KEY_CACHE_TTL_MS };
    return initialized;
}

export async function getActiveOidcSigningKey(): Promise<OidcKeyRecord> {
    const keySet = await getActiveOidcKeySet();
    const active = keySet.keys.find(key => key.kid === keySet.activeKid);
    if (!active) {
        throw createError({ statusCode: 503, message: 'OIDC signing key is unavailable' });
    }
    return active;
}

export function signIdToken(params: {
    issuer: string;
    clientId: string;
    user: OidcIdTokenUser;
    scopes: readonly string[];
    nonce?: string | null;
    keyRecord: OidcKeyRecord;
    expiresIn?: number;
}): string {
    const { issuer, clientId, user, scopes, nonce, keyRecord, expiresIn = 3600 } = params;
    const payload: Record<string, unknown> = {};
    if (nonce) {
        payload.nonce = nonce;
    }
    if (scopes.includes('profile')) {
        const displayName = user.displayName?.trim() || user.username;
        payload.preferred_username = user.username;
        payload.username = user.username;
        payload.name = displayName;
        payload.nickname = displayName;
        if (user.avatarUrl) payload.picture = user.avatarUrl;
    }
    if (scopes.includes('email')) {
        payload.email = user.email;
        payload.email_verified = user.emailVerified;
    }
    return jwt.sign(payload, keyRecord.privateKeyPem, {
        algorithm: 'RS256',
        keyid: keyRecord.kid,
        issuer,
        subject: user.id,
        audience: clientId,
        expiresIn
    });
}
