// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * usePartnerCsmsCredentials — status query + save mutation for the Identities
 * tab's password entry UI (FleetCbidPicker). Colocated with FleetCbidPicker.tsx
 * for the same reason useScenarioActions.ts sits beside what it serves.
 *
 * The typed secret is never stored in React Query cache or logged — only the
 * `configured: boolean` status round-trips.
 */
import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useDebounce } from "@/hooks/useDebounce";
import { useToast } from "@/hooks/use-toast";

const STATUS_QUERY_KEY = "partner-csms-credentials-status";

export function usePartnerCsmsCredentialStatus(identities: readonly string[], enabled: boolean) {
  // Dedupe/sort so the debounced key's identity doesn't churn on row reorder,
  // and so two renders with the same set never restart the 500ms debounce.
  const sortedKey = useMemo(
    () => [...new Set(identities)].sort().join(","),
    [identities],
  );
  const debouncedKey = useDebounce(sortedKey, 500);
  const debouncedIdentities = useMemo(
    () => debouncedKey.split(",").filter(Boolean),
    [debouncedKey],
  );

  const { data } = useQuery<{ configured: Record<string, boolean> }>({
    queryKey: [STATUS_QUERY_KEY, debouncedKey],
    queryFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/partner-csms-credentials/status?identities=${encodeURIComponent(debouncedIdentities.join(","))}`,
      );
      return res.json();
    },
    enabled: enabled && debouncedIdentities.length > 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  return data?.configured ?? {};
}

/**
 * The store has no per-vendor namespace, so the server 409s with this code
 * when an identity already has a saved secret and the caller didn't pass
 * `overwrite: true`. The component (not this hook) owns the confirm prompt,
 * since only it knows how to ask the user — so this just recognizes the case.
 */
export function isConfirmationRequiredError(message: string): boolean {
  return message.startsWith("409") || message.includes("CONFIRMATION_REQUIRED");
}

export function useSetPartnerCsmsCredential() {
  const qc = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: async ({
      identity,
      secret,
      overwrite,
    }: {
      identity: string;
      secret: string;
      overwrite?: boolean;
    }) => {
      const res = await apiRequest(
        "PUT",
        `/api/partner-csms-credentials/${encodeURIComponent(identity)}`,
        { secret, overwrite },
      );
      return res.json() as Promise<{ identity: string; configured: boolean }>;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: [STATUS_QUERY_KEY] });
    },
    onError: (err: Error) => {
      // Confirmation-required is not a failure — the component re-prompts and
      // retries with overwrite: true, so it must not also toast as an error.
      if (isConfirmationRequiredError(err.message)) return;
      toast({ title: "Save failed", description: err.message, variant: "destructive" });
    },
  });
}
