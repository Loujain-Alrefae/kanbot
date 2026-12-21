import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { User } from "../types/api";

interface AuthState {
    token: string | null;
    user: User | null;
    sessionVersion: number;
    returnTo: string | null;
    signedOut: boolean;

    setSession: (token: string, user: User, returnTo?: string) => void;
    setUser: (user: User) => void;
    clearSession: (explicit?: boolean) => void;
}

export const useAuthStore = create<AuthState>()(
    persist(
        (set) => ({
        token: null,
        user: null,
        sessionVersion: 0,
        returnTo: null,
        signedOut: false,
        setSession: (token, user, returnTo) => set((state) => ({ token, user, signedOut: false, returnTo: returnTo ?? null, sessionVersion: state.sessionVersion + 1 })),
        setUser: (user) => set({ user }),
        clearSession: (explicit = false) => set((state) => ({ token: null, signedOut: explicit, user: null, returnTo: null, sessionVersion: state.sessionVersion + 1 })),
    }),
    {
        name: "kanbot-auth",
        merge: (saved, current) => {
            const value = (saved as { token?: unknown } | undefined)?.token
            const token = typeof value === "string" ? value : null
            return token === current.token ? current : {
                ...current, token, user: null, returnTo: null, signedOut: token === null, sessionVersion: current.sessionVersion + 1,
            }
        },
        storage: createJSONStorage(() => localStorage),
        partialize: (state) => ({token: state.token}),
    })
);

// A change to the shared credential invalidates this tab’s session-bound state.
if (typeof window !== "undefined") window.addEventListener("storage", (event) => {
    if (event.storageArea === localStorage && (event.key === "kanbot-auth" || event.key === null)) {
        void useAuthStore.persist.rehydrate()
    }
});
