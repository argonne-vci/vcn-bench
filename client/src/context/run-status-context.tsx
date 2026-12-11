// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";

interface RunStatusContextValue {
  isRunActive: boolean;
  setIsRunActive: (active: boolean) => void;
}

const RunStatusContext = React.createContext<RunStatusContextValue>({
  isRunActive: false,
  setIsRunActive: () => {},
});

export function RunStatusProvider({ children }: { children: React.ReactNode }) {
  const [isRunActive, setIsRunActive] = React.useState(false);
  return (
    <RunStatusContext.Provider value={{ isRunActive, setIsRunActive }}>
      {children}
    </RunStatusContext.Provider>
  );
}

export function useRunStatus() {
  return React.useContext(RunStatusContext);
}
