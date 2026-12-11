// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/hooks/use-auth";

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { auth, loading } = useAuth();
  const [location, navigate] = useLocation();

  React.useEffect(() => {
    if (!loading && !auth.user) {
      navigate(`/login?redirect=${encodeURIComponent(location)}`, { replace: true });
    }
  }, [auth.user, loading, location, navigate]);

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="text-muted-foreground text-sm">Loading...</div>
      </div>
    );
  }

  if (!auth.user) return null;

  return <>{children}</>;
}
