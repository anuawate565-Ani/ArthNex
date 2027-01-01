import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";

export const REMEMBER_MODE_KEY = "arthnex_remember_session";
export const TAB_SESSION_ONLY_KEY = "arthnex_tab_session_only";
export const TAB_NO_REMEMBER_KEY = "arthnex_tab_no_remember";
const MANAGED_KEY_PREFIXES = ["sb-", "arthnex_"];

let browserClient: SupabaseClient | null = null;
let cachedRememberMode: boolean | null = null;
let cachedTabEphemeral: boolean | null = null;
let cachedTabNoRemember: boolean | null = null;

function isManagedKey(key: string): boolean {
  return MANAGED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function removeManagedKeys(store: Storage): void {
  const keysToRemove: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key && isManagedKey(key)) keysToRemove.push(key);
  }
  for (const key of keysToRemove) {
    store.removeItem(key);
  }
}

export interface SessionStorageController {
  storage: Storage;
  setRememberSessionPreference(remember: boolean): void;
  getRememberSessionPreference(): boolean;
  setTabEphemeralSessionMode(ephemeral: boolean): void;
  isTabEphemeralSessionMode(): boolean;
}

/**
 * R3-M-02 / DEF-01: Cross-tab isolated session storage controller.
 * - Judge Demo sessions set a strictly **tab-local** `sessionStorage["arthnex_tab_session_only"]`
 *   flag and NEVER write `arthnex_remember_session = "false"` into `localStorage`.
 * - Non-remembered registered logins (`remember = false`) likewise set a strictly **tab-local**
 *   `sessionStorage["arthnex_tab_no_remember"]` flag instead of broadcasting `"false"` via
 *   `localStorage`, preventing Tab B from demoting, reading, overwriting, or logging out Tab A.
 * - Whenever the active store is `sessionStorage`, reads/writes/removes/clears are confined
 *   strictly to `sessionStorage` with zero fallthrough into `localStorage`.
 */
export function createSessionModeStorageController(env: {
  localStorage: Storage;
  sessionStorage: Storage;
  onStorageChange?: (
    handler: (ev: { key: string | null; newValue: string | null }) => void
  ) => void;
  useGlobalCache?: boolean;
}): SessionStorageController {
  let localRemember: boolean | null = env.useGlobalCache ? cachedRememberMode : null;
  let localTabEphemeral: boolean | null = env.useGlobalCache ? cachedTabEphemeral : null;
  let localTabNoRemember: boolean | null = env.useGlobalCache
    ? cachedTabNoRemember
    : null;

  const getTabEphemeral = (): boolean => {
    if (localTabEphemeral !== null) return localTabEphemeral;
    try {
      return env.sessionStorage.getItem(TAB_SESSION_ONLY_KEY) === "true";
    } catch {
      return false;
    }
  };

  const getTabNoRemember = (): boolean => {
    if (localTabNoRemember !== null) return localTabNoRemember;
    try {
      return env.sessionStorage.getItem(TAB_NO_REMEMBER_KEY) === "true";
    } catch {
      return false;
    }
  };

  const isTabIsolated = (): boolean => getTabEphemeral() || getTabNoRemember();

  const getRemember = (): boolean => {
    if (getTabNoRemember()) return false;
    if (localRemember !== null) return localRemember;
    try {
      return env.localStorage.getItem(REMEMBER_MODE_KEY) !== "false";
    } catch {
      return true;
    }
  };

  const getActiveStore = (): Storage => {
    if (isTabIsolated()) return env.sessionStorage;
    return getRemember() ? env.localStorage : env.sessionStorage;
  };

  if (env.onStorageChange) {
    env.onStorageChange((ev) => {
      if (ev.key === REMEMBER_MODE_KEY && !isTabIsolated()) {
        const next = ev.newValue !== "false";
        localRemember = next;
        if (env.useGlobalCache) cachedRememberMode = next;
      }
    });
  }

  const storage: Storage = {
    get length() {
      return getActiveStore().length;
    },
    clear() {
      // AUD-L-03 / R3-M-02 / DEF-01: Scope clearing strictly to ArthNex/Supabase keys.
      // Whenever the active store is sessionStorage (demo OR non-remembered login),
      // NEVER wipe another tab's persistent localStorage session.
      const active = getActiveStore();
      try {
        removeManagedKeys(env.sessionStorage);
      } catch {
        // ignore storage errors
      }
      if (active === env.localStorage) {
        try {
          removeManagedKeys(env.localStorage);
        } catch {
          // ignore storage errors
        }
      }
    },
    getItem(key: string): string | null {
      try {
        const active = getActiveStore();
        // DEF-01: Never fall through between sessionStorage and localStorage.
        return active.getItem(key);
      } catch {
        return null;
      }
    },
    key(index: number): string | null {
      return getActiveStore().key(index);
    },
    removeItem(key: string): void {
      const active = getActiveStore();
      try {
        env.sessionStorage.removeItem(key);
      } catch {
        // ignore storage errors
      }
      // DEF-01: In sessionStorage-backed mode (demo or non-remembered), NEVER remove
      // keys from shared localStorage owned by another tab.
      if (active === env.localStorage) {
        try {
          env.localStorage.removeItem(key);
        } catch {
          // ignore storage errors
        }
      }
    },
    setItem(key: string, value: string): void {
      const active = getActiveStore();
      if (active === env.sessionStorage) {
        // Confine session-only writes strictly to sessionStorage; never touch localStorage
        env.sessionStorage.setItem(key, value);
        return;
      }
      try {
        env.sessionStorage.removeItem(key);
      } catch {
        // ignore
      }
      active.setItem(key, value);
    },
  };

  return {
    storage,
    setRememberSessionPreference(remember: boolean): void {
      localRemember = remember;
      if (env.useGlobalCache) cachedRememberMode = remember;
      if (remember) {
        localTabNoRemember = false;
        if (env.useGlobalCache) cachedTabNoRemember = false;
        try {
          env.sessionStorage.removeItem(TAB_NO_REMEMBER_KEY);
        } catch {
          // ignore storage errors
        }
        try {
          env.localStorage.setItem(REMEMBER_MODE_KEY, "true");
        } catch {
          // ignore storage errors
        }
        return;
      }
      // DEF-01: Keep non-remembered registered login strictly tab-local in sessionStorage.
      // Never write "false" to shared localStorage (would demote persistent tabs).
      localTabNoRemember = true;
      if (env.useGlobalCache) cachedTabNoRemember = true;
      try {
        env.sessionStorage.setItem(TAB_NO_REMEMBER_KEY, "true");
      } catch {
        // ignore storage errors
      }
    },
    getRememberSessionPreference(): boolean {
      return getRemember();
    },
    setTabEphemeralSessionMode(ephemeral: boolean): void {
      localTabEphemeral = ephemeral;
      if (env.useGlobalCache) cachedTabEphemeral = ephemeral;
      try {
        if (ephemeral) {
          env.sessionStorage.setItem(TAB_SESSION_ONLY_KEY, "true");
        } else {
          env.sessionStorage.removeItem(TAB_SESSION_ONLY_KEY);
        }
      } catch {
        // ignore storage errors
      }
    },
    isTabEphemeralSessionMode(): boolean {
      return getTabEphemeral();
    },
  };
}

let browserController: SessionStorageController | null = null;

function getBrowserController(): SessionStorageController | null {
  if (typeof window === "undefined") return null;
  if (!browserController) {
    browserController = createSessionModeStorageController({
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      useGlobalCache: true,
      onStorageChange: (handler) => {
        window.addEventListener("storage", (ev) =>
          handler({ key: ev.key, newValue: ev.newValue })
        );
      },
    });
  }
  return browserController;
}

export function setRememberSessionPreference(remember: boolean): void {
  const ctrl = getBrowserController();
  if (ctrl) {
    ctrl.setRememberSessionPreference(remember);
    return;
  }
  cachedRememberMode = remember;
}

export function getRememberSessionPreference(): boolean {
  const ctrl = getBrowserController();
  return ctrl ? ctrl.getRememberSessionPreference() : (cachedRememberMode ?? true);
}

export function setTabEphemeralSessionMode(ephemeral: boolean): void {
  const ctrl = getBrowserController();
  if (ctrl) {
    ctrl.setTabEphemeralSessionMode(ephemeral);
    return;
  }
  cachedTabEphemeral = ephemeral;
}

export function isTabEphemeralSessionMode(): boolean {
  const ctrl = getBrowserController();
  return ctrl ? ctrl.isTabEphemeralSessionMode() : (cachedTabEphemeral ?? false);
}

export function getSupabaseClient(): SupabaseClient {
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY environment variables."
    );
  }
  if (!browserClient) {
    browserClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storage: getBrowserController()?.storage,
      },
    });
  }
  return browserClient;
}
