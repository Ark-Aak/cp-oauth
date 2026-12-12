import type { ReauthPurpose } from '~/types/auth';

interface StoredProof {
    token: string;
    expiresAt: number;
}

const STORAGE_PREFIX = 'cp-reauth:';
const storageKey = (purpose: ReauthPurpose) => `${STORAGE_PREFIX}${purpose}`;
let pending: ((token: string | null) => void) | null = null;

export function clearStoredProofs(): void {
    if (typeof sessionStorage === 'undefined') return;
    try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
            const key = sessionStorage.key(i);
            if (key?.startsWith(STORAGE_PREFIX)) {
                sessionStorage.removeItem(key);
            }
        }
    } catch {
        // Ignore storage restrictions in private browsing / sandboxed frames.
    }
}

/**
 * Fresh identity proofs for sensitive changes. `request()` opens `CpReauthDialog`
 * (mounted by the default layout) and resolves with a single-use proof, or `null`
 * when the user cancels. Proofs obtained through an external provider round trip are
 * parked in sessionStorage by `storeProof()` and consumed by the next `request()`.
 */
export function useReauth() {
    const dialog = useState('cp-reauth-dialog', () => ({
        open: false,
        purpose: null as ReauthPurpose | null
    }));

    function takeStoredProof(purpose: ReauthPurpose): string | null {
        if (typeof sessionStorage === 'undefined') return null;
        try {
            const raw = sessionStorage.getItem(storageKey(purpose));
            if (!raw) return null;
            sessionStorage.removeItem(storageKey(purpose));
            const proof = JSON.parse(raw) as StoredProof;
            return proof.expiresAt > Date.now() + 5000 ? proof.token : null;
        } catch {
            return null;
        }
    }

    function hasStoredProof(purpose: ReauthPurpose): boolean {
        if (typeof sessionStorage === 'undefined') return false;
        try {
            const key = storageKey(purpose);
            const raw = sessionStorage.getItem(key);
            if (!raw) return false;
            const proof = JSON.parse(raw) as StoredProof;
            if (proof.expiresAt > Date.now() + 5000) return true;
            sessionStorage.removeItem(key);
            return false;
        } catch {
            try {
                sessionStorage.removeItem(storageKey(purpose));
            } catch {
                // Ignore storage restrictions in private browsing / sandboxed frames.
            }
            return false;
        }
    }

    function request(purpose: ReauthPurpose): Promise<string | null> {
        const stored = takeStoredProof(purpose);
        if (stored) return Promise.resolve(stored);
        pending?.(null);
        dialog.value = { open: true, purpose };
        const { promise, resolve } = Promise.withResolvers<string | null>();
        pending = resolve;
        return promise;
    }

    /** Called by the dialog with a proof, or `null` on cancel. */
    function complete(token: string | null) {
        dialog.value = { open: false, purpose: dialog.value.purpose };
        const resolve = pending;
        pending = null;
        resolve?.(token);
    }

    function storeProof(result: {
        reauthToken: string;
        purpose: ReauthPurpose;
        expiresIn: number;
    }) {
        if (typeof sessionStorage === 'undefined') return;
        const proof: StoredProof = {
            token: result.reauthToken,
            expiresAt: Date.now() + result.expiresIn * 1000
        };
        try {
            sessionStorage.setItem(storageKey(result.purpose), JSON.stringify(proof));
        } catch {
            // Ignore storage quota/access errors.
        }
    }

    return { dialog, request, complete, storeProof, hasStoredProof };
}
