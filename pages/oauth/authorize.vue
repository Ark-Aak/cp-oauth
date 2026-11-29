<template>
    <CpAuthScreen
        v-if="failure"
        :title="t('oauth.authorize.errorTitle')"
        :description="failure"
        :icon="CircleAlert"
        tone="danger"
    >
        <p class="cp-help">{{ t('oauth.authorize.errorHint') }}</p>
        <template #footer>
            <NuxtLink to="/">{{ t('common.errorPage.home') }}</NuxtLink>
        </template>
    </CpAuthScreen>

    <CpAuthScreen
        v-else-if="request?.redirect"
        :title="t('oauth.authorize.pageTitle')"
        :description="target.host ? `${t('oauth.authorize.returnsTo')} ${target.host}` : undefined"
    />

    <CpAuthScreen
        v-else-if="request && me && !request.redirect"
        :title="t('oauth.authorize.title', { app: request.client.name })"
    >
        <div class="consent">
            <dl class="consent__facts">
                <CpField :label="t('oauth.authorize.app')">
                    <span class="consent__app-name">{{ request.client.name }}</span>
                </CpField>
                <CpField :label="t('oauth.authorize.returnsTo')">
                    <span class="consent__host cp-mono">{{ target.host }}</span>
                </CpField>
                <CpField :label="t('oauth.authorize.account')">
                    <span class="consent__account">
                        <CpAvatar
                            :src="me.avatarUrl"
                            :name="me.displayName || me.username"
                            :size="24"
                        />
                        <span>{{ me.displayName || me.username }}</span>
                        <span class="cp-mono cp-muted">@{{ me.username }}</span>
                        <button
                            type="button"
                            class="consent__switch"
                            :disabled="busy !== null"
                            @click="switchAccount"
                        >
                            {{ t('oauth.authorize.switch') }}
                        </button>
                    </span>
                </CpField>
            </dl>

            <section class="consent__scopes" :aria-labelledby="scopesId">
                <h2 :id="scopesId" class="consent__heading">
                    {{ t('oauth.authorize.permissions') }}
                </h2>
                <ul>
                    <li v-for="scope in request.scopes" :key="scope">
                        <Check
                            :size="16"
                            :stroke-width="2"
                            class="consent__check"
                            aria-hidden="true"
                        />
                        <div class="consent__scope">
                            <span class="consent__scope-title">{{ scopeText.title(scope) }}</span>
                            <span class="cp-help">{{ scopeText.detail(scope) }}</span>
                        </div>
                        <code class="cp-mono consent__scope-id">{{ scope }}</code>
                    </li>
                </ul>
            </section>

            <CpNote
                v-if="needsVerifiedEmail"
                tone="warning"
                :title="t('oauth.authorize.verifyTitle')"
            >
                {{ t('oauth.authorize.verifyText', { app: request.client.name }) }}
                <template #actions>
                    <el-button size="small" @click="navigateTo('/profile?tab=basic')">{{
                        t('oauth.authorize.verifyAction')
                    }}</el-button>
                </template>
            </CpNote>
            <CpNote v-if="error" tone="danger">{{ error }}</CpNote>

            <div class="consent__decision">
                <el-button
                    :loading="busy === 'deny'"
                    :disabled="!hydrated || busy !== null"
                    @click="decide(false)"
                >
                    {{ t('oauth.authorize.deny') }}
                </el-button>
                <el-button
                    type="primary"
                    :loading="busy === 'approve'"
                    :disabled="!hydrated || busy !== null || needsVerifiedEmail"
                    @click="decide(true)"
                >
                    {{ t('oauth.authorize.approve') }}
                </el-button>
            </div>
        </div>
    </CpAuthScreen>
</template>

<script setup lang="ts">
import { Check, CircleAlert } from 'lucide-vue-next';
import type { OAuthAuthorizationResponse } from '~/types/api';

definePageMeta({ layout: 'auth' });

const { t } = useI18n();
const api = useApi();
const route = useRoute();
const { describe, read } = useApiError();
const session = useSession();
const hydrated = useHydrated();
const scopeText = useScopeText();
const scopesId = useId();

useHead(() => ({ title: t('oauth.authorize.pageTitle') }));

const me = computed(() => session.user.value);
const isPromptNone = computed(() => route.query.prompt === 'none');

if (!me.value) {
    if (session.unavailable.value) {
        throw createError({
            statusCode: 503,
            statusMessage: 'Authentication is temporarily unavailable'
        });
    }
    if (!isPromptNone.value) {
        await navigateTo(buildLoginPath(route.fullPath), { replace: true });
    }
}

/** Forward the consumer's query verbatim; repeated parameters are rejected by the server. */
function originalQuery(): string {
    const index = route.fullPath.indexOf('?');
    if (index < 0) return '';
    const hash = route.fullPath.indexOf('#', index);
    return route.fullPath.slice(index + 1, hash < 0 ? undefined : hash);
}

const { data: request, error: loadError } = await useAsyncData(
    'oauth-authorize',
    () => api<OAuthAuthorizationResponse>(`/api/oauth/authorize?${originalQuery()}`),
    { immediate: Boolean(me.value || isPromptNone.value) }
);

if (request.value?.redirect) {
    await navigateTo(request.value.redirect, { external: true, replace: true });
}

const failure = computed(() =>
    loadError.value ? describe(loadError.value, 'oauth.authorize.invalid') : ''
);

const target = computed(() => {
    try {
        return new URL(request.value?.redirectUri ?? '');
    } catch {
        return { host: '' };
    }
});

const needsVerifiedEmail = ref(
    Boolean(request.value?.client.requireEmailVerified && me.value && !me.value.emailVerified)
);
const busy = ref<'approve' | 'deny' | 'switch' | null>(null);
const error = ref('');

async function decide(approved: boolean) {
    if (!request.value || busy.value !== null) return;
    busy.value = approved ? 'approve' : 'deny';
    error.value = '';
    try {
        const { redirect } = await api<{ redirect: string }>('/api/oauth/authorize', {
            method: 'POST',
            body: {
                response_type: 'code',
                client_id: request.value.client.clientId,
                redirect_uri: request.value.redirectUri,
                scopes: request.value.scopes,
                approved,
                state: request.value.state,
                code_challenge: request.value.codeChallenge,
                code_challenge_method: request.value.codeChallengeMethod,
                nonce: request.value.nonce
            }
        });
        window.location.assign(redirect);
    } catch (cause) {
        const info = read(cause);
        if (info.data.reason === 'email_not_verified') needsVerifiedEmail.value = true;
        else error.value = describe(cause);
        busy.value = null;
    }
}

async function switchAccount() {
    if (busy.value !== null) return;
    busy.value = 'switch';
    error.value = '';
    try {
        await session.signOut(buildLoginPath(route.fullPath));
    } catch (cause) {
        error.value = describe(cause);
        busy.value = null;
    }
}
</script>

<style scoped lang="scss">
.consent {
    display: flex;
    flex-direction: column;
    gap: var(--cp-space-5);
}

.consent__app-name {
    font-weight: var(--cp-weight-medium);
}

.consent__host {
    font-weight: var(--cp-weight-medium);
    color: var(--cp-text);
}

.consent__account {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--cp-space-2);
}

.consent__switch {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
    padding: 4px 8px;
    font: inherit;
    font-size: var(--cp-text-sm);
    color: var(--cp-accent);
    background: none;
    border: 0;
    border-radius: var(--cp-radius-sm);
    cursor: pointer;

    &:hover {
        text-decoration: underline;
    }

    &:disabled {
        cursor: not-allowed;
        opacity: 0.6;
    }
}

.consent__heading {
    margin-bottom: var(--cp-space-2);
    font-family: var(--cp-font-mono);
    font-size: var(--cp-text-xs);
    font-weight: var(--cp-weight-medium);
    letter-spacing: var(--cp-tracking-kicker);
    text-transform: uppercase;
    color: var(--cp-text-3);

    :global(html:lang(zh)) &,
    :global(html:lang(ja)) & {
        font-family: var(--cp-font-sans);
        letter-spacing: 0.02em;
        text-transform: none;
    }
}

.consent__scopes ul {
    border-top: 1px solid var(--cp-line);

    > li {
        display: grid;
        grid-template-columns: 16px minmax(0, 1fr) auto;
        gap: var(--cp-space-3);
        align-items: start;
        padding: var(--cp-space-3) 0;
        border-bottom: 1px solid var(--cp-line);
    }
}

.consent__check {
    margin-top: 3px;
    color: var(--cp-success);
}

.consent__scope {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.consent__scope-title {
    font-weight: var(--cp-weight-medium);
    color: var(--cp-text);
}

.consent__scope-id {
    font-size: var(--cp-text-xs);
    color: var(--cp-text-3);
}

.consent__decision {
    display: flex;
    justify-content: space-between;
    gap: var(--cp-space-3);

    .el-button {
        flex: 1;
        margin-left: 0;
    }
}

@media (max-width: 767px) {
    .consent__scopes ul > li {
        grid-template-columns: 16px minmax(0, 1fr);
    }

    .consent__scope-id {
        grid-column: 2;
    }
}
</style>
