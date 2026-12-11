/**
 * Type shim for `scenario/actions.js`. Keep in sync — this is the type system's
 * only view of the module. It previously declared 2 of the 7 exports (F094).
 */

export const CanonicalActions: {
  readonly CONTROL_SESSION_START: 'control.session.start';
  readonly CONTROL_SESSION_STOP: 'control.session.stop';
  readonly CONTROL_SETPOINT: 'control.setpoint';
  readonly CONTROL_ENVELOPE: 'control.envelope';
  readonly PROGRAM_ENROLL: 'program.enroll';
  readonly PROGRAM_ENROLL_THEN_SESSION: 'program.enroll_then_session';
  readonly PROGRAM_UNENROLL: 'program.unenroll';
  readonly DEVICE_OFFLINE: 'device.offline';
  readonly DEVICE_ONLINE: 'device.online';
};

export type CanonicalAction = (typeof CanonicalActions)[keyof typeof CanonicalActions];

/** Maps a legacy action name to its canonical form. Unknown names pass through unchanged. */
export function normalizeAction(action: string): string;

export function isLegacyAction(action: string): boolean;

export function isCanonicalAction(action: string): boolean;

/** Category of the action's canonical form; `'unknown'` for anything unrecognised. */
export function getActionCategory(
  action: string,
): 'control' | 'program' | 'device' | 'unknown';

export function getAllCanonicalActions(): CanonicalAction[];

/** Returns a fresh copy of the legacy→canonical map; mutating it is safe. */
export function getLegacyActionMap(): Record<string, CanonicalAction>;
