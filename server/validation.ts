import type { CollaborationMode, ReasoningLevel } from '../src/shared/types.ts';

export const VALID_COLLABORATION_MODES: readonly CollaborationMode[] = [
  'manual_conductor',
  'sequential',
  'parallel',
  'roundtable',
  'debate',
  'supervisor',
  'consensus',
  'human_in_the_loop',
  'custom',
];

export const VALID_REASONING_LEVELS: readonly ReasoningLevel[] = [
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export const MAX_TEXT_LENGTH = 200_000;
export const MAX_TITLE_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 10_000;

export function isCollaborationMode(value: unknown): value is CollaborationMode {
  return (
    typeof value === 'string' &&
    (VALID_COLLABORATION_MODES as readonly string[]).includes(value)
  );
}

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return (
    typeof value === 'string' &&
    (VALID_REASONING_LEVELS as readonly string[]).includes(value)
  );
}

export function asNonEmptyString(
  value: unknown,
  fieldName: string,
  maxLength = MAX_TITLE_LENGTH
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: `${fieldName} must be a string.` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: `${fieldName} is required.` };
  }
  if (trimmed.length > maxLength) {
    return { ok: false, error: `${fieldName} exceeds maximum length (${maxLength} characters).` };
  }
  return { ok: true, value: trimmed };
}

export function isWithinMaxLength(value: string, maxLength: number): boolean {
  return value.length <= maxLength;
}
