// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { Link, useLocation } from "wouter";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/hooks/use-auth";
import { LogoMark } from "@/components/brand/logo-mark";

interface AppShellProps {
  children: React.ReactNode;
}

interface NavItem {
  path: string;
  label: string;
  isActive(location: string): boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  {
    path: "/",
    label: "Live",
    isActive: (location) => location === "/" || location === "/dashboard",
  },
  {
    path: "/scenarios",
    label: "Scenarios",
    isActive: (location) => location === "/scenarios" || location.startsWith("/scenarios/"),
  },
  {
    path: "/runs",
    label: "Runs",
    isActive: (location) => location === "/runs" || location.startsWith("/runs/"),
  },
  {
    path: "/audit-packs",
    label: "Audit packs",
    isActive: (location) => location === "/audit-packs",
  },
];

export const SIGNED_OUT_PATH = "/login#signed-out";

function usePageTitle(location: string): string {
  if (location === "/" || location === "/dashboard") return "Live Dashboard";
  if (location === "/runs/compare") return "Compare Runs";
  if (location.startsWith("/runs/")) return "Run Detail";
  if (location === "/runs") return "Run History";
  if (location === "/scenarios/new") return "New Scenario";
  if (location === "/scenarios/fleet-from-profile") return "Fleet From Profile";
  if (location.endsWith("/edit")) return "Edit Scenario";
  if (location.startsWith("/scenarios/")) return "Scenario Detail";
  if (location === "/scenarios") return "Scenarios";
  if (location === "/audit-packs") return "Audit Packs";
  return "VCN Bench";
}

export function AppShell({ children }: AppShellProps) {
  const { auth, logout } = useAuth();
  const [location, navigate] = useLocation();
  const pageTitle = usePageTitle(location);
  const host = typeof window !== "undefined" ? window.location.host : "";
  const avatarInitial = auth.user?.username?.trim().charAt(0).toUpperCase() || "?";

  async function handleSignOut() {
    try {
      await logout({ afterClear: () => navigate(SIGNED_OUT_PATH) });
    } catch {
      // logout's finally block already cleared auth and navigated.
    }
  }

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden bg-bg-page">
      <a
        href="#main-content"
        // bg-bg-page (not the old bg-background alias) — Phase 52-03 scope
        // amendment to 52-01's DSYS-04 work, operator-approved: the
        // bg-background -> --bg-page alias renders via color-mix(), which
        // Chromium serializes back as `color(srgb ...)` rather than
        // `rgb(16, 16, 16)` even though the numeric value is identical. That
        // broke e2e G1 "app frame background" assertions (runs.spec.ts,
        // scenarios.spec.ts, scenario-detail.spec.ts, scenario-builder.spec.ts),
        // which assert the literal rgb() string. bg-bg-page is the v3-native
        // class with no color-mix() wrapper, matching the precedent index.css
        // already uses for `body`.
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-bg-page focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:ring-1 focus:ring-ring"
      >
        Skip to content
      </a>
      <nav
        aria-label="Primary"
        // Below `sm`: fixed 20px side padding and a tighter inter-section gap
        // so all four nav links fit at 360px with zero horizontal scroll
        // (D-03 360px hard requirement) — deliberately NOT the shared
        // `--page-pad` clamp down here (that stays a Fix-4 page-content-only
        // token; diverging from it below `sm` is intentional). At `sm` and
        // above, nothing changes from before this fix.
        className="flex h-16 flex-none items-center gap-1 border-b border-line-1 bg-bg-page px-5 text-fs-label sm:gap-[clamp(20px,2.8vw,40px)] sm:px-[var(--page-pad)]"
      >
        <Link
          href="/runs"
          className="flex flex-none items-center gap-2.5 rounded-sm text-text-1 no-underline focus-visible:ring-1 focus-visible:ring-ring"
        >
          <LogoMark size={28} />
          {/* Visually hidden below `sm` to free width for the four nav links
              (D-03 mobile-overflow fix) — kept in the accessibility tree via
              sr-only/not-sr-only (not `hidden`, which would strip this
              link's only accessible name on narrow screens, since LogoMark's
              svg is aria-hidden). */}
          <span className="sr-only whitespace-nowrap text-fs-body tracking-[-0.2px] sm:not-sr-only sm:static sm:inline-block">
            VCN Bench
          </span>
        </Link>
        {/* Gap between the four links is exactly 16px below `sm` (operator
            spec), same floor value the clamp already produced — made
            explicit rather than implicit so it can't drift if the clamp's
            formula ever changes. */}
        <div className="flex min-w-0 gap-4 overflow-x-auto text-text-4 sm:gap-[clamp(16px,2vw,28px)]">
          {NAV_ITEMS.map((item) => {
            const active = item.isActive(location);
            return (
              <Link
                key={item.path}
                href={item.path}
                className={
                  active
                    ? "whitespace-nowrap rounded-sm text-text-1 no-underline focus-visible:ring-1 focus-visible:ring-ring"
                    : "whitespace-nowrap rounded-sm no-underline hover:text-text-1 focus-visible:ring-1 focus-visible:ring-ring"
                }
                aria-current={active ? "page" : undefined}
              >
                {item.label}
              </Link>
            );
          })}
        </div>
        <div className="relative ml-auto flex-none">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="-mr-2.5 flex h-10 cursor-pointer items-center gap-2 rounded-control border-0 bg-transparent px-2.5 font-[inherit] text-fs-label font-normal text-text-3 hover:bg-surface-3 hover:text-text-1 data-[state=open]:bg-surface-3 data-[state=open]:text-text-1"
              >
                {/* Below `sm` the trigger collapses to a 32px initial-letter
                    avatar (operator spec, 360px hard requirement) — purely
                    decorative (aria-hidden): the username span right after
                    it carries the button's accessible name at every width,
                    via sr-only/not-sr-only, same as before. The open panel's
                    header (DropdownMenuLabel below) is untouched and always
                    shows the full username regardless of breakpoint. */}
                <span
                  aria-hidden="true"
                  className="flex h-8 w-8 flex-none items-center justify-center rounded-full bg-surface-3 text-fs-label text-text-1 sm:hidden"
                >
                  {avatarInitial}
                </span>
                <span className="sr-only sm:not-sr-only sm:static sm:inline">
                  {auth.user?.username}
                </span>
                <svg
                  width={10}
                  height={6}
                  viewBox="0 0 10 6"
                  aria-hidden="true"
                  className="hidden flex-none sm:block"
                >
                  <path
                    d="M1 1L5 5L9 1"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={8}
              className="w-[240px] min-w-0 rounded-panel border border-line-3 bg-surface-3 p-1.5 text-text-1 shadow-none"
            >
              <DropdownMenuLabel className="flex flex-col gap-0.5 px-3 pb-3 pt-2.5 font-normal">
                <span className="text-fs-label text-text-1">{auth.user?.username}</span>
                <span className="text-fs-caption text-text-4">
                  Signed in to <span className="font-mono [overflow-wrap:anywhere]">{host}</span>
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator className="mx-0 mb-1.5 mt-0 bg-line-2" />
              <DropdownMenuItem
                onSelect={handleSignOut}
                className="h-10 cursor-pointer rounded-control px-3 text-fs-label text-text-1 focus:bg-line-2 focus:text-text-1"
              >
                Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </nav>
      <main id="main-content" className="flex-1 overflow-auto px-5 py-4 pb-16 sm:px-[var(--page-pad)]">
        {/* Route-change announcer for screen readers, not a heading: every
            routed page renders its own single, real level-1 heading
            (A11Y-01 / copy-rules.shell.test.ts), so this must never also be
            a heading element or a page would carry two. Deliberately no
            role="status"
            — that role is already used by the sign-out toast
            (sign-out-flow.test.tsx), and two simultaneous status regions
            would make that announcement ambiguous to assistive tech. */}
        <div data-testid="route-announcer" aria-live="polite" className="sr-only">
          {pageTitle}
        </div>
        {children}
      </main>
    </div>
  );
}
