import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, {
    alias: { '~': fileURLToPath(new URL('../', import.meta.url)) },
    fsCache: false
});

const { generateOidcKeyRecord, buildJwksDocument, signIdToken } =
    await jiti.import('../server/utils/oidc.ts');
const { buildOAuthMetadata } = await jiti.import('../server/utils/oauth-metadata.ts');

test('generateOidcKeyRecord and buildJwksDocument produce public RSA JWK without private fields', () => {
    const record = generateOidcKeyRecord();
    assert.equal(typeof record.kid, 'string');
    assert.ok(record.kid.length > 0);
    assert.ok(record.privateKeyPem.includes('BEGIN PRIVATE KEY'));

    const jwks = buildJwksDocument([record]);
    assert.equal(jwks.keys.length, 1);
    const [jwk] = jwks.keys;
    assert.equal(jwk.kty, 'RSA');
    assert.equal(jwk.use, 'sig');
    assert.equal(jwk.alg, 'RS256');
    assert.equal(jwk.kid, record.kid);
    assert.equal(typeof jwk.n, 'string');
    assert.equal(typeof jwk.e, 'string');
    for (const secretField of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'privateKeyPem']) {
        assert.equal(Object.hasOwn(jwk, secretField), false);
    }
});

test('signIdToken produces an RS256 JWT verifiable via JWKS public key and honors scopes', () => {
    const record = generateOidcKeyRecord();
    const { keys } = buildJwksDocument([record]);
    const publicKey = createPublicKey({ key: keys[0], format: 'jwk' });

    const user = {
        id: 'user-123',
        username: 'tourist',
        displayName: 'Gennady Korotkevich',
        avatarUrl: 'https://example.test/avatar.png',
        email: 'tourist@example.test',
        emailVerified: true
    };

    const fullToken = signIdToken({
        issuer: 'https://oauth.example.test',
        clientId: 'client-abc',
        user,
        scopes: ['openid', 'profile', 'email'],
        nonce: 'nonce-xyz',
        keyRecord: record,
        expiresIn: 3600
    });

    const decoded = jwt.decode(fullToken, { complete: true });
    assert.equal(decoded.header.alg, 'RS256');
    assert.equal(decoded.header.kid, record.kid);

    const verified = jwt.verify(fullToken, publicKey, {
        algorithms: ['RS256'],
        issuer: 'https://oauth.example.test',
        audience: 'client-abc'
    });
    assert.equal(verified.sub, 'user-123');
    assert.equal(verified.nonce, 'nonce-xyz');
    assert.equal(verified.preferred_username, 'tourist');
    assert.equal(verified.username, 'tourist');
    assert.equal(verified.name, 'Gennady Korotkevich');
    assert.equal(verified.nickname, 'Gennady Korotkevich');
    assert.equal(verified.picture, 'https://example.test/avatar.png');
    assert.equal(verified.email, 'tourist@example.test');
    assert.equal(verified.email_verified, true);

    const fallbackToken = signIdToken({
        issuer: 'https://oauth.example.test',
        clientId: 'client-abc',
        user: { ...user, displayName: null, avatarUrl: null },
        scopes: ['openid', 'profile'],
        keyRecord: record
    });
    const fallbackVerified = jwt.verify(fallbackToken, publicKey, {
        algorithms: ['RS256'],
        issuer: 'https://oauth.example.test',
        audience: 'client-abc'
    });
    assert.equal(fallbackVerified.preferred_username, 'tourist');
    assert.equal(fallbackVerified.username, 'tourist');
    assert.equal(fallbackVerified.name, 'tourist');
    assert.equal(fallbackVerified.nickname, 'tourist');
    assert.equal(Object.hasOwn(fallbackVerified, 'picture'), false);

    const minimalToken = signIdToken({
        issuer: 'https://oauth.example.test',
        clientId: 'client-abc',
        user,
        scopes: ['openid'],
        keyRecord: record
    });
    const minimalVerified = jwt.verify(minimalToken, publicKey, {
        algorithms: ['RS256'],
        issuer: 'https://oauth.example.test',
        audience: 'client-abc'
    });
    assert.equal(minimalVerified.sub, 'user-123');
    assert.equal(Object.hasOwn(minimalVerified, 'nonce'), false);
    assert.equal(Object.hasOwn(minimalVerified, 'preferred_username'), false);
    assert.equal(Object.hasOwn(minimalVerified, 'email'), false);
});

test('buildOAuthMetadata advertises jwks_uri and OIDC RS256 metadata', () => {
    const metadata = buildOAuthMetadata('https://oauth.example.test');
    assert.equal(metadata.issuer, 'https://oauth.example.test');
    assert.equal(metadata.jwks_uri, 'https://oauth.example.test/.well-known/jwks.json');
    assert.deepEqual(metadata.subject_types_supported, ['public']);
    assert.deepEqual(metadata.id_token_signing_alg_values_supported, ['RS256']);
    assert.ok(metadata.claims_supported.includes('sub'));
    assert.ok(metadata.claims_supported.includes('email_verified'));
});
