import type { AgentMode } from './types';

export const DEFAULT_MAX_STEPS_BY_MODE: Record<AgentMode, number> = {
  chat: 10,
  edit: 20,
  agent: 30,
};
export const MAX_STEPS_CAP = 50;

/** Normalize user-configured maxSteps setting (0 = auto by mode, 1..MAX_STEPS_CAP = explicit override). */
export function normalizeMaxStepsSetting(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const n = Math.trunc(raw);
  if (n <= 0) return 0;
  return Math.min(MAX_STEPS_CAP, n);
}

/** Resolve effective max_steps for a run from mode and user setting. */
export function resolveMaxSteps(mode: AgentMode, configured?: unknown): number {
  const explicit = normalizeMaxStepsSetting(configured);
  return explicit >= 1 ? explicit : DEFAULT_MAX_STEPS_BY_MODE[mode];
}
