import { passwordError, messages, cooldownSeconds, resetMinutes } from './rules.js';

const routes = {
  change: { path: 'profile/password', success: 'Password changed.' },
  request: { path: 'password/request', success: 'If this email is registered, we’ll send a reset link.' },
  reset: { path: 'password/reset', success: 'Password reset. Sign in with your new password.' },
};
const mode = document.querySelector('form[data-mode="change"]') ? 'change'
  : new URL(location.href).pathname.split('/').filter(Boolean).at(-1) === 'reset' ? 'reset' : 'request';
const form = document.querySelector(`form[data-mode="${mode}"]`);
const status = form.querySelector('[role=status]');
const submit = form.querySelector('button');
const timing = document.querySelector('#timing');
if (timing) timing.textContent = `Links expire in ${resetMinutes} minutes. Wait ${cooldownSeconds} seconds before requesting another.`;
let token = '';
if (mode === 'reset') {
  token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
}
function show(error) {
  status.toggleAttribute('data-error', Boolean(error));
  status.textContent = error ? messages[error] ?? messages.failed : routes[mode].success;
}
form.hidden = false;
if (mode === 'reset' && !token) show('invalid');
else submit.disabled = false;

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const data = Object.fromEntries(new FormData(form));
  if (mode !== 'request') {
    const error = passwordError(data.new_password, data.confirm_password, data.current_password);
    if (error) return show(error);
  }
  if (mode === 'reset') data.token = token;
  submit.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch('/api/onboard/' + routes[mode].path, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true) return show(result.error || 'failed');
    form.reset();
    show();
    if (mode === 'reset') token = '';
  } catch {
    show('failed');
  } finally {
    submit.disabled = mode === 'reset' && !token;
  }
});
