import { buildJwksDocument, getActiveOidcKeySet } from '~/server/utils/oidc';

export default defineEventHandler(async event => {
    setHeader(event, 'Cache-Control', 'public, max-age=3600');
    const keySet = await getActiveOidcKeySet();
    return buildJwksDocument(keySet.keys);
});
