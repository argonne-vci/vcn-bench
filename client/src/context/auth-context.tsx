// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { flushSync } from "react-dom";
import { apiRequest } from "@/lib/queryClient";

interface AuthUser {
  id: string;
  username: string;
  orgId: string;
}

interface AuthState {
  user: AuthUser | null;
  token: string | null;
}

interface LogoutOptions {
  /**
   * Runs inside the same synchronous React commit that clears auth state, so
   * a caller's navigation lands in the same render as the cleared user and
   * cannot race ProtectedRoute's unauthenticated redirect (SHELL-03).
   */
  afterClear?: () => void;
}

interface AuthContextValue {
  auth: AuthState;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: (options?: LogoutOptions) => Promise<void>;
}

/** Response shape of GET /api/auth/me and POST /api/auth/login. */
interface AuthMeResponse {
  user?: AuthUser | null;
  token?: string | null;
}

/** Response shape of GET /api/auth/token. */
interface AuthTokenResponse {
  token?: string | null;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [auth, setAuth] = React.useState<AuthState>({ user: null, token: null });
  const [loading, setLoading] = React.useState(true);

  // On mount: restore session from cookie, then fetch a fresh JWT for Socket.IO
  React.useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/me", { credentials: "include" })
      .then(async (r): Promise<AuthMeResponse | null> => r.ok ? await r.json() : null)
      .then(async (data) => {
        if (cancelled) return;
        if (data?.user) {
          // Session valid — fetch fresh JWT for Socket.IO
          try {
            const tokenRes = await fetch("/api/auth/token", { credentials: "include" });
            const tokenData: AuthTokenResponse = tokenRes.ok ? await tokenRes.json() : {};
            setAuth({ user: data.user, token: tokenData.token ?? null });
          } catch {
            setAuth({ user: data.user, token: null });
          }
        }
      })
      .catch(() => { /* unauthenticated — stay null */ })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  async function login(username: string, password: string) {
    const res = await apiRequest("POST", "/api/auth/login", { username, password });
    const { user, token }: AuthMeResponse = await res.json();
    setAuth({ user: user ?? null, token: token ?? null });
  }

  async function logout(options?: LogoutOptions) {
    try {
      await apiRequest("POST", "/api/auth/logout");
    } finally {
      // Clear auth state and run the caller's navigation in the same
      // synchronous commit — a failed POST still rejects after this runs.
      flushSync(() => {
        setAuth({ user: null, token: null });
        options?.afterClear?.();
      });
    }
  }

  return (
    <AuthContext.Provider value={{ auth, loading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export { AuthContext };
export type { AuthState, AuthUser, AuthContextValue, LogoutOptions };
