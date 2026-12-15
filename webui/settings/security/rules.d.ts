export const resetMinutes: number;
export const cooldownSeconds: number;
export const messages: Record<'short' | 'mismatch' | 'same' | 'failed' | 'invalid', string>;
export function passwordError(password: unknown, confirmation: unknown, current?: string): 'short' | 'mismatch' | 'same' | undefined;
