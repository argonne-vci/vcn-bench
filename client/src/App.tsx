// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { Switch, Route } from "wouter";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider } from "@/context/auth-context";
import { RunStatusProvider } from "@/context/run-status-context";
import { ProtectedRoute } from "@/components/layout/protected-route";
import { AppShell } from "@/components/layout/app-shell";
import { RouteErrorBoundary } from "@/components/error-boundary";
import LoginPage from "@/pages/login";
import LiveDashboard from "@/pages/live-dashboard";
import RunList from "@/pages/run-list";
import RunDetail from "@/pages/run-detail";
import RunCompare from "@/pages/run-compare";
import ScenarioListPage from "@/pages/scenarios/index";
import ScenarioBuilder from "@/pages/scenarios/builder";
import ScenarioDetail from "@/pages/scenarios/detail";
import FleetFromProfilePage from "@/pages/scenarios/fleet-from-profile";
import AuditPacksPage from "@/pages/audit-packs";
import NotFound from "@/pages/not-found";

function AppRouter() {
  return (
    <Switch>
      <Route path="/login" component={LoginPage} />
      <Route>
        <ProtectedRoute>
          <AppShell>
            <Switch>
              <Route path="/" component={LiveDashboard} />
              <Route path="/dashboard" component={LiveDashboard} />
              {/* /runs/compare MUST come before /runs/:id — Wouter uses first-match */}
              <Route path="/runs/compare" component={RunCompare} />
              <Route path="/runs/:id" component={RunDetail} />
              <Route path="/runs" component={RunList} />
              {/* /scenarios/fleet-from-profile MUST come before /scenarios/:id
                  so wouter does not capture 'fleet-from-profile' as an :id. */}
              <Route path="/scenarios/fleet-from-profile" component={FleetFromProfilePage} />
              <Route path="/scenarios/new" component={ScenarioBuilder} />
              <Route path="/scenarios/:id/edit" component={ScenarioBuilder} />
              <Route path="/scenarios/:id" component={ScenarioDetail} />
              <Route path="/scenarios" component={ScenarioListPage} />
              <Route path="/audit-packs" component={AuditPacksPage} />
              <Route component={NotFound} />
            </Switch>
          </AppShell>
        </ProtectedRoute>
      </Route>
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <AuthProvider>
          <RunStatusProvider>
            {/*
              F025: must wrap AppRouter, NOT sit inside AppShell. A boundary
              inside the shell cannot catch the shell itself, the providers
              above it, or the login route — and those are exactly the throws
              that leave a blank page.
            */}
            <RouteErrorBoundary>
              <AppRouter />
            </RouteErrorBoundary>
          </RunStatusProvider>
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
