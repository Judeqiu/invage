// Utarus hashPassword enforces the same minimum for local credentials.
// Both forms and their API handlers use this one set of validation messages.
export const resetMinutes = 30;
export const cooldownSeconds = 60;
export const messages = {
  short: 'Use at least 6 characters.',
  mismatch: 'Passwords don’t match.',
  same: 'Choose a different password.',
  failed: 'Couldn’t change password.',
  invalid: 'This link is invalid or expired.',
};
export function passwordError(password, confirmation, current) {
  if (typeof password !== 'string' || password.length < 6) return 'short';
  if (password !== confirmation) return 'mismatch';
  if (password === current) return 'same';
}
