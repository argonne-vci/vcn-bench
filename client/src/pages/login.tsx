// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Login — reskinned to `screens/Login v3.dc.html` (LOGIN-01), the phase's
 * end-to-end proof: v3 tokens, Overpass, real buttons, one h1, and the
 * chart-theme-backed LoginScope (DSYS-03) on a real screen. Auth behaviour
 * (useAuth, zod schema, redirect handling) is unchanged from the prior
 * implementation — only markup, copy and states changed.
 */
import React from "react";
import { useLocation } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAuth } from "@/hooks/use-auth";
import { LogoMark } from "@/components/brand/logo-mark";
import { LoginScope } from "@/components/login/login-scope";

const loginSchema = z.object({
  username: z.string().min(1, "Username is required"),
  password: z.string().min(1, "Password is required"),
});

type LoginFormValues = z.infer<typeof loginSchema>;

const INPUT_BASE_CLASSES =
  "h-11 w-full min-w-0 box-border px-3.5 bg-surface-1 border rounded-control text-text-1 text-fs-body font-sans outline-none placeholder:text-text-4 focus:border-chalk";

type ServerErrorKind = "credentials" | "unavailable" | null;

export default function LoginPage() {
  const { login, auth } = useAuth();
  const [location, navigate] = useLocation();
  const [showPassword, setShowPassword] = React.useState(false);
  const [serverError, setServerError] = React.useState<ServerErrorKind>(null);
  // Computed once on mount, by strict equality against the literal hash — the
  // hash is never rendered or parsed any further (T-47-13).
  const [signedOut] = React.useState<boolean>(
    () => typeof window !== "undefined" && window.location.hash === "#signed-out",
  );

  React.useEffect(() => {
    if (auth.user) {
      const params = new URLSearchParams(location.split("?")[1] ?? "");
      const redirect = params.get("redirect") || "/";
      navigate(redirect, { replace: true });
    }
  }, [auth.user, location, navigate]);

  const form = useForm<LoginFormValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { username: "", password: "" },
  });

  async function onSubmit(values: LoginFormValues) {
    setServerError(null);
    try {
      await login(values.username, values.password);
      const params = new URLSearchParams(location.split("?")[1] ?? "");
      const redirect = params.get("redirect") || "/";
      navigate(redirect, { replace: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      setServerError(message.includes("401") ? "credentials" : "unavailable");
    }
  }

  const hasError = serverError !== null;
  const inputBorderClass = hasError ? "border-status-fail" : "border-line-3";
  const showSignedOutNote = signedOut && !hasError && !form.formState.isSubmitting;

  return (
    <div className="flex min-h-screen flex-row-reverse flex-wrap bg-bg-page text-text-1 font-sans text-fs-body">
      {/* Form panel */}
      <div className="box-border flex min-h-screen w-full max-w-full shrink grow basis-[420px] flex-col items-center justify-start pt-12 px-[clamp(32px,5vw,72px)] pb-[clamp(32px,5vw,72px)] md:justify-center md:pt-[clamp(32px,5vw,72px)]">
        <div className={`flex w-full max-w-[376px] flex-col ${hasError ? "gap-5" : "gap-7"}`}>
          {/* Mobile-only brand lockup: the headline-panel lockup is off-screen until the
              user scrolls past the form, so phone visitors need their own above "Sign in". */}
          <div className="flex items-center gap-3 md:hidden">
            <LogoMark size={24} />
            <span className="text-fs-body tracking-[-0.2px] whitespace-nowrap">VCN Bench</span>
          </div>

          <div className="flex flex-col gap-[18px]">
            <h1 className="m-0 font-normal text-fs-title">Sign in</h1>
          </div>

          {showSignedOutNote && (
            <div
              role="status"
              className="rounded-panel border border-line-3 bg-surface-1 px-4 py-3.5 text-fs-label text-text-2"
            >
              You've signed out.
            </div>
          )}

          {hasError && (
            <div
              role="alert"
              className="flex flex-col gap-0.5 rounded-panel border border-status-fail bg-status-fail-well px-4 py-3.5"
            >
              <span className="text-fs-label text-text-1">
                {serverError === "credentials" ? "Username or password is incorrect." : "Sign-in failed."}
              </span>
              <span className="text-fs-label text-text-3">
                {serverError === "credentials"
                  ? "Check both and try again. Ask your admin if you've lost access."
                  : "The server did not respond. Try again in a moment."}
              </span>
            </div>
          )}

          <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4" noValidate>
            <label className="flex flex-col gap-1.5">
              <span className="text-fs-label text-text-3">Username</span>
              <input
                {...form.register("username")}
                placeholder="demo_operator"
                autoComplete="username"
                aria-invalid={hasError ? "true" : undefined}
                className={`${INPUT_BASE_CLASSES} ${inputBorderClass}`}
              />
              {form.formState.errors.username && (
                <span className="text-fs-caption text-status-fail-text">
                  {form.formState.errors.username.message}
                </span>
              )}
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-fs-label text-text-3">Password</span>
              <div className="relative flex">
                <input
                  {...form.register("password")}
                  type={showPassword ? "text" : "password"}
                  placeholder="Password"
                  autoComplete="current-password"
                  aria-invalid={hasError ? "true" : undefined}
                  className={`${INPUT_BASE_CLASSES} ${inputBorderClass} pr-16`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute right-1 top-1 h-9 rounded-control bg-transparent px-2.5 text-fs-caption text-text-3 hover:bg-surface-3"
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
              {form.formState.errors.password && (
                <span className="text-fs-caption text-status-fail-text">
                  {form.formState.errors.password.message}
                </span>
              )}
            </label>

            <button
              type="submit"
              disabled={form.formState.isSubmitting}
              className="mt-1 h-11 rounded-control bg-chalk text-fs-label font-medium text-bg-page hover:bg-[#e6e6e6] disabled:opacity-60"
            >
              {form.formState.isSubmitting ? "Signing in…" : "Sign in"}
            </button>
          </form>
        </div>
      </div>

      {/* Headline panel */}
      <div className="relative box-border flex min-h-screen min-w-0 shrink grow-[999] basis-[560px] flex-col gap-8 overflow-hidden border-r border-line-2 bg-chart-well p-[clamp(24px,4vw,56px)]">
        <div className="flex flex-wrap items-center gap-3 gap-y-2">
          <LogoMark size={28} />
          <span className="text-fs-body tracking-[-0.2px] whitespace-nowrap">VCN Bench</span>
        </div>

        <p className="m-0 mt-[4vh] max-w-[720px] text-[clamp(28px,3.2vw,40px)] leading-[1.1] tracking-[-1px] [text-wrap:balance]">
          Benchmark a Load Management System
        </p>

        <div className="relative flex min-h-[340px] min-w-0 flex-1 flex-col gap-3.5">
          <LoginScope />
        </div>
      </div>
    </div>
  );
}
