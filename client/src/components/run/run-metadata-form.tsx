// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 42 — the one nine-field declared-metadata form (D-03).
 *
 * Rendered unmodified by BOTH the run modal (plan 42-06) and the run-detail
 * edit dialog (plan 42-07), so a bug has exactly one home. It is a controlled
 * component taking `value` and `onChange` and nothing either consumer has to
 * special-case.
 *
 * Every field is optional. There is no asterisk, no `required`, and no
 * submission-blocking validation anywhere in here — the collapsed section this
 * form lives in exists precisely so an operator can skip all of it.
 */
import * as React from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { TagInput } from "./tag-input";
import {
  DECLARED_FIELD_LABELS,
  DECLARED_FIELD_MAX_LENGTH,
  type DeclaredFieldKey,
} from "@shared/declared-metadata";

/**
 * The flat shape both wave-4 consumers pass and receive. Flat rather than the
 * server's `{...scalars, operatorMetadata:{...}}` nesting because a form field
 * should not have to know which half of the row its value lands in; the
 * consumer does that mapping once at its own save site.
 */
export interface RunMetadataFormValue {
  label?: string;
  csmsProduct?: string;
  csmsVersion?: string;
  environment?: string;
  tags?: string[];
  algorithm?: string;
  ticket?: string;
  operator?: string;
  notes?: string;
}

/** Text keys — every declared key except `tags`, which is the TagInput's. */
type TextFieldKey = Exclude<DeclaredFieldKey, "tags">;

/**
 * Client-side courtesy caps. These are the SAME constants the zod chains in
 * `shared/schema.ts` are built from, imported rather than copied, so the form
 * and the server cannot disagree about a limit. The server cap is still the
 * rule; this one only stops a person before a wasted round trip.
 */
const FIELD_MAX_LENGTH: Record<TextFieldKey, number> = DECLARED_FIELD_MAX_LENGTH;

/** Placeholders locked by the 42-UI-SPEC Copywriting Contract. */
const FIELD_PLACEHOLDER: Record<TextFieldKey, string> = {
  label: "e.g. 500 VCN after B1 patch",
  csmsProduct: "CitrineOS",
  csmsVersion: "v1.8.3",
  environment: "EC2 m6i.2xlarge us-east-1",
  algorithm: "Opti-VGI, SCM cycle 15s",
  ticket: "VCN-BENCH-142",
  operator: "demo_operator",
  notes: "Anything worth remembering about this run…",
};

const LABEL_CLASS = "text-xs uppercase tracking-wide text-muted-foreground";

export interface RunMetadataFormProps {
  value: RunMetadataFormValue;
  onChange: (value: RunMetadataFormValue) => void;
  /**
   * Passed straight through to the TagInput. Omit it in the app so the input
   * fetches the org's tags itself; pass `[]` in a test to skip the request.
   */
  suggestions?: string[];
  /** Prefix for the generated control ids, so two instances cannot collide. */
  idPrefix?: string;
}

export function RunMetadataForm({
  value,
  onChange,
  suggestions,
  idPrefix,
}: RunMetadataFormProps) {
  const reactId = React.useId();
  const prefix = idPrefix ?? reactId;
  const controlId = (key: DeclaredFieldKey) => `${prefix}-${key}`;

  const setField = (key: TextFieldKey, next: string) => {
    const updated = { ...value };
    // An emptied field is dropped rather than stored as "", matching
    // normalizeDeclaredMetadata: nothing downstream should have to decide
    // whether "" means "declared blank" or "not declared".
    if (next === "") delete updated[key];
    else updated[key] = next;
    onChange(updated);
  };

  const textField = (key: TextFieldKey) => (
    <div className="space-y-1">
      <Label htmlFor={controlId(key)} className={LABEL_CLASS}>
        {DECLARED_FIELD_LABELS[key]}
      </Label>
      <Input
        id={controlId(key)}
        value={value[key] ?? ""}
        maxLength={FIELD_MAX_LENGTH[key]}
        placeholder={FIELD_PLACEHOLDER[key]}
        onChange={(event) => setField(key, event.target.value)}
      />
    </div>
  );

  return (
    <div className="space-y-4">
      {/* 1 — Label, full width */}
      {textField("label")}

      {/* 2 — CSMS Product + CSMS Version, two-up */}
      <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
        {textField("csmsProduct")}
        {textField("csmsVersion")}
      </div>

      {/* 3 — Environment, full width */}
      {textField("environment")}

      {/* 4 — Tags, full width */}
      <div className="space-y-1">
        <Label htmlFor={controlId("tags")} className={LABEL_CLASS}>
          {DECLARED_FIELD_LABELS.tags}
        </Label>
        <TagInput
          id={controlId("tags")}
          value={value.tags ?? []}
          suggestions={suggestions}
          onChange={(tags) => {
            const updated = { ...value };
            if (tags.length === 0) delete updated.tags;
            else updated.tags = tags;
            onChange(updated);
          }}
        />
      </div>

      {/* 5 — Algorithm, full width */}
      {textField("algorithm")}

      {/* 6 — Ticket + Operator, two-up */}
      <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
        {textField("ticket")}
        {textField("operator")}
      </div>

      {/* 7 — Notes. Prose, so sans-serif, NOT font-mono. This is the one
          declared value that breaks the mono-for-values rule (42-UI-SPEC
          § Typography) — do not "fix" it. */}
      <div className="space-y-1">
        <Label htmlFor={controlId("notes")} className={LABEL_CLASS}>
          {DECLARED_FIELD_LABELS.notes}
        </Label>
        <Textarea
          id={controlId("notes")}
          rows={3}
          className="min-h-0 text-sm"
          value={value.notes ?? ""}
          maxLength={FIELD_MAX_LENGTH.notes}
          placeholder={FIELD_PLACEHOLDER.notes}
          onChange={(event) => setField("notes", event.target.value)}
        />
      </div>
    </div>
  );
}
