// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F025 — the app had no error boundary anywhere (0 hits for `componentDidCatch`
 * or `getDerivedStateFromError` across `client/src`). React 18 unmounts the whole
 * tree on an uncaught render throw, wouter has no error route, and TanStack Query
 * catches fetch failures but not render throws — so one bad render left a blank
 * white page with no way back except a manual reload. The Vite overlay that hides
 * this in development does not ship to production.
 *
 * Two variants:
 *   `page`    — the whole route is gone. Offers "Go to dashboard" as well as a
 *               retry, because when this fires the nav chrome went down with it.
 *   `section` — one panel is gone; the rest of the page still works. Compact,
 *               retry only.
 *
 * Auto-reset: `RouteErrorBoundary` passes the current location as `resetKey`, so
 * navigating away clears the error instead of stranding the user on the fallback.
 */
// `React` is imported by name because vitest.config.ts does not load the React
// plugin, so JSX in tests compiles to classic `React.createElement`. Every other
// component in this tree does the same.
import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { useLocation } from "wouter";
import { AlertTriangle, RotateCcw, LayoutDashboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Heading shown in the fallback. */
  title?: string;
  /** `page` for a whole route, `section` for one panel. */
  variant?: "page" | "section";
  /**
   * Clears the error whenever this value changes. `RouteErrorBoundary` feeds it
   * the current path so a navigation recovers without a reload.
   */
  resetKey?: unknown;
  /** Extra work on retry — refetching, clearing derived state, and so on. */
  onReset?: () => void;
  /** Called on every caught error. Reporting hook; must not throw. */
  onError?: (error: Error, info: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the component stack — without it a minified production throw is
    // untraceable, and this is the only place it is still available.
    console.error("[ErrorBoundary]", error, info.componentStack);
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error !== null && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;

    const { variant = "page", title } = this.props;
    const message = error.message || "An unexpected error occurred.";

    if (variant === "section") {
      return (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-4"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-sm font-medium">{title ?? "This section could not be displayed"}</p>
              <p className="font-mono text-xs break-words text-muted-foreground">{message}</p>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={this.handleRetry}
            className="cursor-pointer transition-colors duration-200"
          >
            <RotateCcw className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Try again
          </Button>
        </div>
      );
    }

    return (
      <div role="alert" className="flex min-h-screen w-full items-center justify-center p-4">
        <Card className="w-full max-w-lg">
          <CardContent className="space-y-4 pt-6">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-1 h-6 w-6 shrink-0 text-destructive" aria-hidden="true" />
              <div className="space-y-1">
                <h1 className="text-lg font-semibold">{title ?? "Something went wrong"}</h1>
                <p className="text-sm text-muted-foreground">
                  The page failed to render. Your data is unaffected.
                </p>
              </div>
            </div>

            <p className="rounded bg-muted p-3 font-mono text-xs break-words">{message}</p>

            {import.meta.env.DEV && error.stack ? (
              <pre className="max-h-48 overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap">
                {error.stack}
              </pre>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button
                onClick={this.handleRetry}
                className="cursor-pointer transition-colors duration-200"
              >
                <RotateCcw className="mr-2 h-4 w-4" aria-hidden="true" />
                Try again
              </Button>
              <DashboardButton onNavigate={this.handleRetry} />
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }
}

/**
 * Split out because `ErrorBoundary` is a class and `useLocation` is a hook.
 * Clearing the error is done here rather than relying on the `resetKey` change,
 * because the user may already be on `/` when the crash happens — in which case
 * the location never changes and nothing would reset.
 */
function DashboardButton({ onNavigate }: { onNavigate: () => void }) {
  const [, setLocation] = useLocation();
  return (
    <Button
      variant="outline"
      onClick={() => {
        setLocation("/");
        onNavigate();
      }}
      className="cursor-pointer transition-colors duration-200"
    >
      <LayoutDashboard className="mr-2 h-4 w-4" aria-hidden="true" />
      Go to dashboard
    </Button>
  );
}

/**
 * Page-level boundary that recovers on navigation. Use this one at the router
 * boundary; use `ErrorBoundary` with `variant="section"` around individual panels.
 */
export function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}
