// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { io, type Socket } from "socket.io-client";
import type { FleetSnapshot, OcppMessage } from "@/types/dashboard";

// These imports are referenced by consumers of the hook
export type { FleetSnapshot, OcppMessage };

export function useSocket(token: string | null): Socket | null {
  const [socket, setSocket] = React.useState<Socket | null>(null);

  React.useEffect(() => {
    if (!token) return;

    const s = io("/dashboard", {
      auth: { token },
      transports: ["websocket"],
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    setSocket(s);

    s.on("connect_error", (err) => {
      // Log auth errors — UNAUTHORIZED means the JWT is invalid/expired
      console.warn("[socket] connect_error:", err.message);
    });

    return () => {
      s.disconnect();
      setSocket(null);
    };
  }, [token]);

  return socket;
}
