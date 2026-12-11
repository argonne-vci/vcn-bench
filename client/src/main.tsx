// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import "./styles/tokens-v3.css";

createRoot(document.getElementById("root")!).render(<App />);
