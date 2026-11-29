import { consola } from 'consola';
import prisma from '~/server/utils/prisma';
import {
    createOAuthAuthorizationCode,
    handleOAuthRequest,
    withOAuthGrantLock
} from '~/server/utils/oauth';
import {
    readOAuthAuthorizationQuery,
    validateOAuthAuthorization
} from '~/server/utils/oauth-request';
import { incrementOAuthLoginRequestCount } from '~/server/utils/stats';

const logger = consola.withTag('oauth:authorize');

function buildCallbackUrl(
    redirectUri: string,
    state: string | undefined,
    params: Record<string, string>
): string {
    const callback = new URL(redirectUri);
    if (state !== undefined) callback.searchParams.set('state', state);
    for (const [key, value] of Object.entries(params)) {
        callback.searchParams.set(key, value);
    }
    return callback.toString();
}

export default defineEventHandler(event =>
    handleOAuthRequest(
        event,
        async () => {
            const request = readOAuthAuthorizationQuery(event);
            const client = await validateOAuthAuthorization(request);
            try {
                await incrementOAuthLoginRequestCount();
            } catch {
                logger.warn('Authorization request counter unavailable');
            }

            const baseResponse = {
                client: {
                    name: client.name,
                    clientId: client.clientId,
                    requireEmailVerified: client.requireEmailVerified
                },
                scopes: request.scopes,
                redirectUri: request.redirectUri,
                state: request.state ?? null,
                codeChallenge: request.codeChallenge ?? null,
                codeChallengeMethod: request.codeChallengeMethod ?? null,
                nonce: request.nonce ?? null
            };

            const userId =
                typeof event.context.authUserId === 'string' ? event.context.authUserId : undefined;
            const authVersion =
                typeof event.context.authVersion === 'number' &&
                Number.isSafeInteger(event.context.authVersion)
                    ? event.context.authVersion
                    : undefined;

            if (request.prompt === 'none' && event.context.authUnavailable) {
                throw createError({
                    statusCode: 503,
                    message: 'Authentication is temporarily unavailable'
                });
            }

            if (request.prompt === 'none' && (!userId || authVersion === undefined)) {
                return {
                    ...baseResponse,
                    autoApproved: false,
                    redirect: buildCallbackUrl(request.redirectUri, request.state, {
                        error: 'login_required'
                    })
                };
            }

            let silentOutcome:
                | { status: 'approved'; code: string }
                | { status: 'login_required' | 'interaction_required' | 'consent_required' } = {
                status: 'consent_required'
            };

            if (
                userId &&
                authVersion !== undefined &&
                request.prompt !== 'consent' &&
                request.prompt !== 'login' &&
                request.prompt !== 'select_account'
            ) {
                silentOutcome = await prisma.$transaction(async tx => {
                    await withOAuthGrantLock(tx, userId, request.clientId);
                    const currentClient = await tx.oAuthClient.findUnique({
                        where: { clientId: request.clientId },
                        select: { redirectUris: true, requireEmailVerified: true }
                    });
                    if (
                        !currentClient ||
                        !currentClient.redirectUris.includes(request.redirectUri)
                    ) {
                        return { status: 'consent_required' as const };
                    }
                    const user = await tx.user.findUnique({
                        where: { id: userId },
                        select: { authVersion: true, emailVerified: true }
                    });
                    if (!user || user.authVersion !== authVersion) {
                        return { status: 'login_required' as const };
                    }
                    if (currentClient.requireEmailVerified && !user.emailVerified) {
                        return { status: 'interaction_required' as const };
                    }
                    const consent = await tx.oAuthConsent.findUnique({
                        where: {
                            userId_clientId: { userId, clientId: request.clientId }
                        },
                        select: { scopes: true }
                    });
                    if (
                        !consent ||
                        !request.scopes.every(scope => consent.scopes.includes(scope))
                    ) {
                        return { status: 'consent_required' as const };
                    }
                    const code = await createOAuthAuthorizationCode(tx, {
                        clientId: request.clientId,
                        userId,
                        scopes: request.scopes,
                        redirectUri: request.redirectUri,
                        codeChallenge: request.codeChallenge,
                        codeChallengeMethod: request.codeChallengeMethod,
                        nonce: request.nonce
                    });
                    return { status: 'approved' as const, code };
                });

                if (silentOutcome.status === 'approved') {
                    return {
                        ...baseResponse,
                        autoApproved: true,
                        redirect: buildCallbackUrl(request.redirectUri, request.state, {
                            code: silentOutcome.code
                        })
                    };
                }
            }

            if (request.prompt === 'none') {
                return {
                    ...baseResponse,
                    autoApproved: false,
                    redirect: buildCallbackUrl(request.redirectUri, request.state, {
                        error: silentOutcome.status
                    })
                };
            }

            return baseResponse;
        },
        'invalid_request'
    )
);
