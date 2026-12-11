// Type declarations for scenario/generator.js (JS module without TypeScript source)

export interface GeneratorOptions {
  seed?: number;
}

/**
 * Expand a template scenario's `generators` into a concrete timeline.
 * Returns `templateScenario` unchanged when it has no `generators` array.
 */
export function expandGenerators(
  templateScenario: Record<string, unknown>,
  options?: GeneratorOptions,
): Record<string, unknown>;

/** True when the scenario carries a non-empty `generators` array. */
export function isTemplateScenario(scenario: Record<string, unknown>): boolean;
