// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { QueryClient, QueryFunction } from "@tanstack/react-query";

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    throw new Error(`${res.status}: ${text}`);
  }
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(url, {
    method,
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
  });

  await throwIfResNotOk(res);
  return res;
}

/**
 * Like `apiRequest`, but resolves to the parsed JSON body.
 *
 * `apiRequest` returns the `Response`, and a `.then((data) => ...)` on it reads
 * as if it were the body. Casting that `Response` to a body type compiles fine
 * and every field then reads `undefined` at runtime — which is exactly how the
 * live dashboard's mount poll became silently dead code (F021). Prefer this
 * wrapper whenever you want the body.
 */
export async function apiJson<T>(
  method: string,
  url: string,
  data?: unknown,
): Promise<T> {
  const res = await apiRequest(method, url, data);
  return (await res.json()) as T;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    // F054: this builds a URL by joining the key, but no key in this app is
    // URL-shaped — `["/api/runs", 1, 20]` becomes `/api/runs/1/20` (404) and
    // `["scenarios", {isTemplate:true}]` becomes `scenarios/[object Object]`.
    // It has only ever been safe because all 10 call sites pass their own
    // queryFn. Rather than silently fetch garbage, refuse a key this cannot
    // turn into a URL: any new useQuery that forgets a queryFn fails loudly
    // at the call site instead of returning a 404 body.
    if (!queryKey.every((seg) => typeof seg === "string")) {
      throw new Error(
        `Default queryFn cannot build a URL from queryKey ${JSON.stringify(queryKey)} — ` +
          `every segment must be a string. Pass an explicit queryFn (see apiJson).`,
      );
    }
    const res = await fetch(queryKey.join("/"), {
      credentials: "include",
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await res.json();
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
