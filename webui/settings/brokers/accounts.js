const ROOT = '/api/domain/invage';
const el = {
  error: document.getElementById('error'),
  list: document.getElementById('list'),
  feedback: document.getElementById('sync-feedback'),
};
let data = null;
let busy = false;
let managed = '';
let wizard = null;
let preview = {};
let managedAccounts = {};
let dirty = new Set();
let history = {};
let syncActivity = null;
let pauseFeedbackId;
const accountHelp = new Map();
let openingHelp = false;

function helpButton(scope) {
  return `<button type="button" data-help="${esc(JSON.stringify(scope))}">Help me</button>`;
}

async function openHelp(button) {
  if (openingHelp) return;
  openingHelp = true;
  button.disabled = true;
  const tab = window.open('about:blank', '_blank');
  if (tab) {
    tab.opener = null;
    tab.document.title = 'Opening broker help';
    tab.document.body.textContent = 'Opening broker help…';
  }
  try {
    const context = await call('/broker-help', 'POST', JSON.parse(button.dataset.help));
    const messageId = crypto.randomUUID();
    const response = await json(await fetch('/api/chat/messages', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...context, clientMessageId: messageId, clientConversationId: messageId }),
    }));
    if (!response.conversationId) throw new Error('Chat did not return a conversation.');
    const url = new URL('/', location.origin);
    url.searchParams.set('c', response.conversationId);
    if (tab && !tab.closed) tab.location.replace(url.href);
    else window.top.location.assign(url.href);
  } catch (e) {
    tab?.close();
    error(`Could not open broker help. ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    openingHelp = false;
    button.disabled = false;
  }
}

function setupHelp(id, attemptId) {
  return attemptId ? { attempt_id: attemptId } : { connection_id: id, action_unconfirmed: true };
}

function syncFeedback(state, title, message, support) {
  el.feedback.hidden = false;
  el.feedback.className = `sync-feedback ${state}`;
  el.feedback.innerHTML = `<div class="feedback-heading">${state === 'working' ? '<span class="spinner" aria-hidden="true"></span>' : ''}<strong>${esc(title)}</strong></div>
    <p>${esc(message)}</p>${state === 'working' ? '<div class="sync-progress" role="progressbar" aria-label="Broker sync in progress"><span></span></div><span class="elapsed" aria-hidden="true">Elapsed: 0s</span>' : ''}${support ? `<div class="actions">${helpButton(support)}</div>` : ''}`;
}
function elapsedTime(started) {
  const seconds = Math.floor((Date.now() - started) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
function syncResult(result) {
  if (result.error === 'sync_paused') return ['attention', 'Sync paused', result.message];
  if (result.queued) return ['attention', 'Sync queued for retry', result.message || 'Your last saved data remains available. An automatic retry is scheduled.'];
  const applied = result.applied || {};
  if (applied.deferred?.length || applied.historyReconciliationDeferred || applied.skipped?.length) {
    const details = [
      ...(applied.deferred?.length ? [`Snapshot sections deferred: ${applied.deferred.join(', ')}.`] : []),
      ...(applied.historyReconciliationDeferred ? ['Historical reconciliation was deferred.'] : []),
      ...new Set((applied.skipped || []).map(item => `${item.symbol ? item.symbol + ': ' : ''}${item.reason}`)),
    ];
    return ['attention', applied.syncPause ? 'Sync paused' : 'Sync finished with items to review', details.join(' ')];
  }
  return ['success', 'Sync complete', 'The broker response has been processed. Account status and sync history are up to date.'];
}

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function error(message) {
  el.error.hidden = !message;
  el.error.textContent = message || '';
}
async function json(response) {
  const body = await response.json().catch(() => ({}));
  if (response.status === 409 && body.error === 'sync_paused') return body;
  if (!response.ok) throw Object.assign(new Error(body.message || body.error || `HTTP ${response.status}`), { helpId: body.help_id });
  return body;
}
async function call(path, method = 'GET', body) {
  return json(await fetch(ROOT + path, {
    method, credentials: 'include',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }));
}
async function run(task, { sync, accountId, setup } = {}) {
  if (busy) return;
  if (wizard) {
    wizard.config = values('config', broker(wizard.broker_id));
    wizard.account = document.getElementById('new-account')?.value.trim() || wizard.account || '';
    wizard.label = document.getElementById('new-label')?.value || wizard.label || '';
  }
  busy = true;
  error('');
  el.list.querySelectorAll('button').forEach(button => { button.disabled = true; });
  let timer;
  let result;
  let completed = false;
  if (sync) {
    pauseFeedbackId = undefined;
    syncActivity = sync;
    syncFeedback('working', `${sync.full ? 'Full sync' : 'Sync'} in progress · ${sync.label}`,
      sync.full ? 'Requesting available broker history and the latest account data. Full sync can take several minutes. Keep this page open to see the result.'
        : 'Requesting the latest broker data and updating your account. Keep this page open to see the result.');
    const card = sync.node.closest('.connector');
    card.setAttribute('aria-busy', 'true');
    card.classList.add('syncing');
    sync.node.innerHTML = '<span class="spinner" aria-hidden="true"></span> Syncing…';
    el.feedback.scrollIntoView({block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    const started = Date.now();
    timer = setInterval(() => {
      const elapsed = el.feedback.querySelector('.elapsed');
      if (elapsed) elapsed.textContent = `Elapsed: ${elapsedTime(started)}`;
    }, 1000);
  }
  try {
    result = await task();
    completed = true;
    if (setup && wizard) wizard.helpId = result?.help_id;
    if (accountId) {
      if (result?.help_id) accountHelp.set(accountId, setupHelp(accountId, result.help_id));
      else accountHelp.delete(accountId);
    }
    if (sync) {
      const [state, title, message] = syncResult(result);
      if (result.error === 'sync_paused' || result.applied?.syncPause) pauseFeedbackId = sync.id;
      const support = state === 'attention' ? setupHelp(sync.id, result.help_id) : undefined;
      if (support) accountHelp.set(sync.id, support);
      else accountHelp.delete(sync.id);
      syncFeedback(state, `${title} · ${sync.label}`, message, support);
    }
    await load();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (sync) {
      const support = completed ? accountHelp.get(sync.id) : setupHelp(sync.id, e?.helpId);
      if (support) accountHelp.set(sync.id, support);
      syncFeedback('attention', completed ? 'Sync responded · refresh unavailable' : 'Sync could not be confirmed',
        completed ? `${syncResult(result)[1]}. Account details could not be refreshed: ${message}. Use Refresh to check the latest status.`
          : `${message}. Use Refresh to check account status before trying again; the server may still be processing the request.`, support);
    } else {
      if (!completed && setup && wizard) wizard.helpId = e?.helpId;
      if (!completed && accountId) accountHelp.set(accountId, setupHelp(accountId, e?.helpId));
      error(message);
    }
  } finally {
    clearInterval(timer);
    busy = false;
    syncActivity = null;
    render();
    if (sync) {
      const button = [...el.list.querySelectorAll('[data-action]')].find(node => node.dataset.id === sync.id && node.dataset.action === (sync.full ? 'full-sync' : 'sync'));
      button?.focus({preventScroll: true});
    }
  }
}
async function load(initial) {
  data = initial ?? await call('/broker-accounts');
  if (pauseFeedbackId && !data.connections.some(c => c.id === pauseFeedbackId && c.sync_pause)) {
    el.feedback.hidden = true;
    el.feedback.replaceChildren();
    pauseFeedbackId = undefined;
  }
  if (managed) await loadHistory(managed, false);
  render();
}
async function loadHistory(id, more = false) {
  const prior = more ? history[id] : null;
  const page = await call(`/broker-accounts/${encodeURIComponent(id)}/sync-history${prior?.next_offset != null ? `?offset=${prior.next_offset}` : ''}`);
  history[id] = { ...page, runs: [...(prior?.runs || []), ...page.runs] };
  // A slow history response must not replace the form while access is being edited.
  const section = el.list.querySelector('[data-sync-history]');
  const connection = data.connections.find(c => c.id === id);
  if (section && connection && managed === id) {
    section.innerHTML = historyHtml(connection);
    bindActions(section);
  }
}
function when(value) {
  return value ? new Date(value).toLocaleString() : '—';
}
function historyHtml(c) {
  const page = history[c.id];
  if (!page) return '<p class="hint">Loading sync history…</p>';
  if (!page.runs.length) return '<p class="hint">No sync runs yet.</p>';
  return `<div class="sync-history">${page.runs.map(run => `<div class="sync-run">
    <div><strong>${esc(when(run.at))}</strong> · ${run.trigger === 'scheduled' ? 'Scheduled' : 'Manual'} · ${run.ok ? 'Succeeded' : 'Failed'}</div>
    <div class="hint">${run.ok ? `${esc(run.as_of || '')}${run.lots_upserted != null ? ` · ${esc(run.lots_upserted)} lots` : ''}` : esc(run.error || 'Sync failed')}</div>
    ${!run.ok ? helpButton({ connection_id: c.id, run_id: run.id }) : ''}
    ${run.raw_data_id ? `<a href="${ROOT}/broker-accounts/${encodeURIComponent(c.id)}/raw-data?run=${encodeURIComponent(run.id)}" download>Download raw data</a>` : '<span class="hint">No raw response received</span>'}
  </div>`).join('')}</div>
  ${page.next_offset != null ? `<button data-action="history-more" data-id="${esc(c.id)}" ${dirty.has(c.id) ? 'disabled' : ''}>Show older runs</button>` : ''}`;
}
function broker(id) { return data.catalog.find(c => c.id === id); }
function source(id) { return data.sources.find(s => s.id === id); }
function automaticSyncHint() {
  const config = data.automatic_sync;
  return config?.enabled === false
    ? 'Automatic syncing is disabled in Management → Agent configuration. Use Sync brokers to sync all accounts now.'
    : `Enabled accounts sync together daily at ${esc(config?.time || '14:00')} Singapore time. Configure this in Management → Agent configuration. Use Sync brokers to sync all accounts now.`;
}
function fields(b, role) { return b.fields.filter(f => f.role === role); }
function fieldHtml(f, value, prefix) {
  const existing = value?.[f.id];
  const configured = existing?.configured;
  const shown = f.type === 'secret' ? '' : (existing?.value || '');
  const placeholder = f.type === 'secret' && configured
    ? existing.last4 ? `Saved ····${existing.last4}` : 'Saved'
    : '';
  const id = `${prefix}-${f.id}`;
  const hint = f.help ? `<span class="help">${esc(f.help)}</span>` : '';
  const control = f.widget === 'textarea'
    ? `<textarea id="${esc(id)}" data-field="${esc(f.id)}" data-role="${esc(prefix)}" autocomplete="off" placeholder="${esc(placeholder)}" ${busy ? 'disabled' : ''}>${esc(shown)}</textarea>`
    : `<input id="${esc(id)}" data-field="${esc(f.id)}" data-role="${esc(prefix)}" type="${f.type === 'secret' ? 'password' : 'text'}" autocomplete="off" value="${esc(shown)}" placeholder="${esc(placeholder)}" ${busy ? 'disabled' : ''}>`;
  return `<label class="field" for="${esc(id)}">${esc(f.label)}${f.required ? ' · Required' : ' · Optional'}${hint}${control}</label>`;
}
function values(role, b, configured) {
  const out = {};
  for (const f of fields(b, role === 'access' ? 'source' : 'connection')) {
    const input = document.getElementById(`${role}-${f.id}`);
    if (!input) continue;
    const value = input.value.trim();
    if (value) out[f.id] = value;
    else if (f.type !== 'secret' && !f.required && configured?.[f.id]?.configured) out[f.id] = null;
  }
  return out;
}
function guide(b) {
  const futubull = b.id === 'futubull';
  const prompt = b.help_prompt;
  return `<details class="${futubull ? 'setup-guide' : ''}" ${futubull ? 'open' : ''}>
    <summary>${futubull ? 'Set up Futubull before connecting' : `Setup instructions for ${esc(b.display_name)}`}</summary>
    ${futubull ? '<p class="setup-prerequisite"><strong>Cloud API access.</strong> Generate a public/private key pair, register its public key with Futu, then save the AppKey ID and private key in Velovest.</p>' : ''}
    <ol>${(b.help_steps || []).map(s => `<li>${esc(s)}</li>`).join('')}</ol>
    ${prompt ? `<p><strong>Prompt for Configure with AI</strong></p>
      <p>Copy this into IBKR and click Generate Flex Query. IBKR allows up to ${esc(prompt.maxCharacters)} characters.</p>
      <code class="setup-prompt">${esc(prompt.text)}</code>
      <p><a href="${esc(prompt.documentation)}" target="_blank" rel="noopener">IBKR guide to Configure with AI</a></p>` : ''}
    ${(b.help_notes || []).map(s => `<p>${esc(s)}</p>`).join('')}
    ${b.help_href ? `<p><a href="${esc(b.help_href)}" target="_blank" rel="noopener">${esc(b.help_href_label || 'Broker documentation')}</a></p>` : ''}
    ${b.id === 'ibkr' && data.egress_ipv4 ? `<p>Static egress IPv4 for Flex IP restriction: ${esc(data.egress_ipv4)}</p>` : ''}
  </details>`;
}
function existingCard(c) {
  const b = broker(c.broker_id);
  const s = source(c.source_id);
  const open = managed === c.id;
  const help = accountHelp.get(c.id) ?? { connection_id: c.id };
  const last = c.sync_pause ? c.sync_pause : c.sync_retry ? c.last_sync?.ok === true ? 'Current positions and cash saved. Historical reconciliation will retry automatically.' : 'Sync will retry automatically. Your last saved data remains available.'
    : c.last_sync?.ok === false ? `Last sync failed: ${c.last_sync.error}`
    : c.last_sync?.ok === true ? `Last sync: ${c.last_sync.as_of || c.last_sync.at}` : 'Never synced';
  const status = c.status === 'needs_setup' ? c.account_id ? 'Access incomplete' : 'Select account'
    : c.status === 'ready' ? 'Ready to validate' : c.status === 'verified' ? 'Synced'
    : c.status === 'paused' ? 'Paused' : c.status === 'retrying' ? 'Retrying' : 'Sync error';
  return `<section class="connector${syncActivity?.id === c.id ? ' syncing' : ''}" aria-busy="${syncActivity?.id === c.id}">
    <div class="card-head"><div><div class="title">${esc(c.label)}</div>
      <div class="cap">${esc(b.display_name)} · ${esc(c.account_id || 'Account selection needed')} · ${esc(c.channel)}</div></div>
      <span class="chip ${c.status === 'paused' ? 'off' : c.status === 'error' ? 'error' : c.status === 'verified' ? 'connected' : 'needs_credentials'}">${esc(status)}</span></div>
    <p class="last">${esc(last)}</p>
    <div class="actions">
      <button data-action="manage" data-id="${esc(c.id)}">${open ? 'Close' : 'Manage'}</button>
      <button data-action="preview" data-id="${esc(c.id)}" ${busy || dirty.has(c.id) || !c.account_id ? 'disabled' : ''}>Preview</button>
      ${helpButton(help)}
    </div>
    <div class="sync-controls"><div class="actions" role="group" aria-label="Sync ${esc(c.label)}">
      <button class="primary" data-action="sync" data-id="${esc(c.id)}" ${busy || dirty.has(c.id) || !c.enabled || !c.account_id || (!c.last_sync && !preview[c.id]) ? 'disabled' : ''}>Sync latest</button>
      <button data-action="full-sync" data-id="${esc(c.id)}" ${busy || dirty.has(c.id) || !c.enabled || !c.account_id || (!c.last_sync && !preview[c.id]) ? 'disabled' : ''}>Full sync</button>
    </div><p class="hint">Sync latest refreshes recent data. Full sync imports available history${c.history_sync?.historical_imported ? ' · History imported' : ''}.</p></div>
    <div class="actions raw-actions">
      ${c.latest_raw_data ? `<a href="${ROOT}/broker-accounts/${encodeURIComponent(c.id)}/raw-data" download>Download latest raw</a>` : ''}
    </div>
    ${dirty.has(c.id) ? '<p class="hint">Save changes before preview or sync.</p>' : ''}
    ${preview[c.id] ? `<p class="hint">Preview ${esc(preview[c.id].as_of)} · ${esc(preview[c.id].lots)} incoming lots · ${esc(preview[c.id].would_remove)} existing lots would be removed · ${esc(preview[c.id].currencies.join(', '))} cash</p>` : ''}
    ${open ? `<div class="manage">
      ${b.id === 'futubull' ? guide(b) : ''}
      <label class="field" for="account-label">Account label<input id="account-label" type="text" value="${esc(c.label)}"></label>
      ${c.account_binding_editable ? `<div class="actions"><button data-action="find-binding" data-id="${esc(c.id)}" ${busy || b.id === 'tiger' || dirty.has(c.id) ? 'disabled' : ''}>Find accounts</button></div>
        <label class="field" for="account-binding">Confirm account ID
        ${managedAccounts[c.id]?.length ? `<select id="account-binding"><option value="">Choose account</option>${managedAccounts[c.id].map(a => `<option value="${esc(a.account_id)}" ${a.account_id === c.account_id ? 'selected' : ''}>${esc(a.account_id)}</option>`).join('')}</select>`
        : `<input id="account-binding" type="text" placeholder="Account ID returned by broker" value="${esc(c.account_id || '')}">`}
        </label>` : ''}
      <label class="toggle"><input id="account-enabled" type="checkbox" ${c.enabled ? 'checked' : ''}> Enable this account</label>
      <p class="hint">Pausing stops pulls. Existing holdings on ${esc(c.channel)} stay visible.</p>
      <h3>Access</h3>
      ${fields(b, 'source').map(f => fieldHtml(f, s.credentials, 'access')).join('')}
      <div class="actions"><button data-action="save-access" data-id="${esc(c.id)}" ${busy ? 'disabled' : ''}>Save access</button>
      ${b.id === 'webull' ? `<button data-action="token-create" data-id="${esc(c.id)}" ${busy ? 'disabled' : ''}>Create token</button>
      <button data-action="token-check" data-id="${esc(c.id)}" ${busy ? 'disabled' : ''}>Check token</button>` : ''}</div>
      <h3>Account settings</h3>
      ${fields(b, 'connection').filter(f => f.id !== 'acc_id' && f.id !== 'account_id' && f.id !== 'account').map(f => fieldHtml(f, c.config, 'config')).join('')}
      <p class="hint">${automaticSyncHint()}</p>
      <div class="actions"><button data-action="save-account" data-id="${esc(c.id)}" ${busy ? 'disabled' : ''}>Save account</button></div>
      ${b.id === 'futubull' ? '' : guide(b)}
      <h3>Sync history</h3>
      <div data-sync-history>${historyHtml(c)}</div>
    </div>` : ''}
  </section>`;
}
function wizardHtml() {
  if (!wizard) return '';
  const b = broker(wizard.broker_id);
  const compatible = data.sources.filter(s => s.broker_id === b.id);
  const selectedSource = wizard.source_id ? source(wizard.source_id) : null;
  return `<section class="connector">
    <div class="card-head"><div class="title">Add ${esc(b.display_name)} account</div>
      <div class="actions">${helpButton(wizard.helpId ? { attempt_id: wizard.helpId }
        : wizard.source_id ? { source_id: wizard.source_id } : { broker_id: b.id })}
      <button data-action="cancel">Close</button></div></div>
    <p class="hint">${esc(b.capability)}</p>
    ${guide(b)}
    <label class="field" for="source-choice">Access source
      <select id="source-choice">
        <option value="">Create new access</option>
        ${compatible.map((s, i) => {
          const last4 = Object.values(s.credentials).find(v => v.last4)?.last4;
          return `<option value="${esc(s.id)}" ${s.id === wizard.source_id ? 'selected' : ''}>${esc(b.display_name)} access ${i + 1}${last4 ? ' ····' + esc(last4) : ''}</option>`;
        }).join('')}
      </select></label>
    ${selectedSource ? '<p class="hint">Using saved access. Rotate its credentials from an existing account card.</p>'
      : fields(b, 'source').map(f => fieldHtml(f, null, 'access')).join('') +
        `<div class="actions"><button data-action="create-access" ${busy ? 'disabled' : ''}>Save access</button></div>`}
    ${wizard.source_id ? `<h3>Account details</h3>
      ${b.id === 'webull' ? `<p class="hint">If Webull requires app approval, create a token here, approve it in the Webull app, then check its status before finding accounts.</p>
        ${wizard.tokenStatus ? `<p class="hint">Token status: ${esc(wizard.tokenStatus)}</p>` : ''}
        <div class="actions"><button data-action="wizard-token-create" ${busy ? 'disabled' : ''}>Create token</button>
        <button data-action="wizard-token-check" ${busy ? 'disabled' : ''}>Check token</button></div>` : ''}
      ${fields(b, 'connection').filter(f => !['acc_id', 'account_id', 'account'].includes(f.id)).map(f => fieldHtml(f, wizard.config && Object.fromEntries(Object.entries(wizard.config).map(([k, v]) => [k, { configured: true, value: v }])), 'config')).join('')}
      <div class="actions"><button data-action="discover" ${busy || b.id === 'tiger' ? 'disabled' : ''}>Find accounts</button></div>
      ${b.id === 'tiger' ? '<p class="hint">Tiger requires the trading account ID from its developer portal.</p>' : ''}
      <label class="field" for="new-account">Broker account
      ${wizard.accounts?.length ? `<select id="new-account"><option value="">Choose an account</option>
        ${wizard.accounts.map(a => `<option value="${esc(a.account_id)}" ${a.account_id === wizard.account ? 'selected' : ''}>${esc(a.security_firm || '')} ${esc(a.trading_card_last4 ? '··' + a.trading_card_last4 : '')} ${esc(a.account_id)}</option>`).join('')}</select>`
      : `<input id="new-account" type="text" placeholder="Account ID" value="${esc(wizard.account || '')}">`}
      </label>
      <label class="field" for="new-label">Name this account<input id="new-label" type="text" placeholder="e.g. Personal IBKR" value="${esc(wizard.label || '')}"></label>
      <div class="actions"><button data-action="create-account" ${busy ? 'disabled' : ''}>Add account</button></div>
    ` : ''}
  </section>`;
}
function bindActions(container) {
  container.querySelectorAll('[data-action]').forEach(node => node.addEventListener('click', () => action(node)));
}
function render() {
  if (!data) return;
  el.list.innerHTML = `<div class="actions"><button class="primary" data-action="start" ${busy ? 'disabled' : ''}>Add broker account</button>
    <button data-action="refresh" ${busy ? 'disabled' : ''}>Refresh</button></div>
    ${!wizard ? `<div class="manage" id="broker-choices" hidden>
      ${data.catalog.map(b => `<button data-action="choose-broker" data-id="${esc(b.id)}">${esc(b.display_name)}</button>`).join('')}</div>` : ''}
    ${wizard ? wizardHtml() : ''}
    ${data.connections.length ? data.connections.map(existingCard).join('') : '<p class="hint">No broker accounts connected yet.</p>'}`;
  bindActions(el.list);
  for (const input of el.list.querySelectorAll('.connector .manage input, .connector .manage textarea, .connector .manage select')) {
    input.addEventListener('input', () => {
      if (!managed) return;
      dirty.add(managed);
      for (const button of el.list.querySelectorAll(`[data-action="preview"][data-id="${managed}"], [data-action="sync"][data-id="${managed}"], [data-action="full-sync"][data-id="${managed}"]`)) button.disabled = true;
      for (const button of el.list.querySelectorAll(`[data-action="history-more"][data-id="${managed}"]`)) button.disabled = true;
    });
  }
  el.list.querySelector('#source-choice')?.addEventListener('change', e => {
    wizard.source_id = e.target.value;
    wizard.helpId = undefined;
    wizard.accounts = null;
    wizard.account = '';
    render();
  });
}
for (const container of [el.list, el.feedback]) {
  container.addEventListener('click', event => {
    const button = event.target.closest('button[data-help]');
    if (button) void openHelp(button);
  });
}
async function action(node) {
  if (busy) return;
  const a = node.dataset.action;
  const id = node.dataset.id;
  if (a === 'start') { el.list.querySelector('#broker-choices').hidden = false; return; }
  if (a === 'choose-broker') { wizard = { broker_id: id, source_id: '', accounts: null }; render(); return; }
  if (a === 'cancel') { wizard = null; render(); return; }
  if (a === 'manage') {
    if (managed === id && dirty.has(id)) {
      if (!window.confirm('Discard unsaved broker changes?')) return;
      dirty.delete(id);
    }
    managed = managed === id ? '' : id;
    render();
    if (managed) {
      try { await loadHistory(id); } catch (e) { error(e instanceof Error ? e.message : String(e)); }
    }
    return;
  }
  if (a === 'history-more') {
    try { await loadHistory(id, true); } catch (e) { error(e instanceof Error ? e.message : String(e)); }
    return;
  }
  if (a === 'refresh') {
    if (dirty.size && !window.confirm('Discard unsaved broker changes?')) return;
    dirty.clear();
    await run(async () => {});
    return;
  }
  if (a === 'create-access') {
    const b = broker(wizard.broker_id);
    await run(async () => {
      const created = await call('/broker-access', 'POST', {
        broker_id: b.id, credentials: values('access', b),
      });
      wizard.source_id = created.id;
    }, { setup: true });
    return;
  }
  if (a === 'discover') {
    const b = broker(wizard.broker_id);
    wizard.config = values('config', b);
    await run(async () => {
      const found = await call(`/broker-access/${encodeURIComponent(wizard.source_id)}/discover`, 'POST',
        { config: wizard.config });
      wizard.accounts = found.accounts;
      return found;
    }, { setup: true });
    return;
  }
  if (a === 'wizard-token-create' || a === 'wizard-token-check') {
    wizard.config = values('config', broker(wizard.broker_id));
    await run(async () => {
      const result = await call(`/broker-access/${encodeURIComponent(wizard.source_id)}/webull-token`,
        a === 'wizard-token-create' ? 'POST' : 'GET');
      wizard.tokenStatus = result.status;
    }, { setup: true });
    return;
  }
  if (a === 'create-account') {
    const b = broker(wizard.broker_id);
    const account = document.getElementById('new-account')?.value.trim();
    const label = document.getElementById('new-label')?.value.trim() || `${b.display_name} ${account}`;
    const config = values('config', b);
    await run(async () => {
      await call('/broker-accounts', 'POST', { source_id: wizard.source_id, account_id: account, label, config });
      wizard = null;
    }, { setup: true });
    return;
  }
  const c = data.connections.find(item => item.id === id);
  if (!c) return;
  const b = broker(c.broker_id);
  if (a === 'save-access') {
    await run(async () => {
      await call(`/broker-access/${encodeURIComponent(c.source_id)}`, 'PATCH',
        { credentials: values('access', b, source(c.source_id).credentials) });
      dirty.delete(id);
      preview = {};
    }, { accountId: id });
  } else if (a === 'find-binding') {
    const config = Object.fromEntries(Object.entries(c.config).filter(([, v]) => v.value).map(([k, v]) => [k, v.value]));
    await run(async () => {
      const found = await call(`/broker-access/${encodeURIComponent(c.source_id)}/discover`, 'POST', { config });
      managedAccounts[id] = found.accounts;
      return found;
    }, { accountId: id });
  } else if (a === 'save-account') {
    await run(async () => {
      await call(`/broker-accounts/${encodeURIComponent(id)}`, 'PATCH', {
        label: document.getElementById('account-label').value.trim(),
        enabled: document.getElementById('account-enabled').checked,
        ...(!c.account_binding_editable || !document.getElementById('account-binding')?.value.trim() ? {}
          : { account_id: document.getElementById('account-binding').value.trim() }),
        config: values('config', b, c.config),
      });
      dirty.delete(id);
      preview[id] = undefined;
    }, { accountId: id });
  } else if (a === 'preview') {
    await run(async () => { preview[id] = await call(`/broker-accounts/${encodeURIComponent(id)}/preview`, 'POST');
      return preview[id];
    }, { accountId: id });
  } else if (a === 'sync' || a === 'full-sync') {
    await run(() => call(`/broker-accounts/${encodeURIComponent(id)}/sync`, 'POST', {full_sync:a === 'full-sync'}), { sync: { id, label: c.label, full: a === 'full-sync', node } });
  } else if (a === 'token-create' || a === 'token-check') {
    await run(async () => {
      const got = await call(`/broker-access/${encodeURIComponent(c.source_id)}/webull-token`,
        a === 'token-create' ? 'POST' : 'GET');
      error(`Webull token status: ${got.status}`);
    }, { accountId: id });
  }
}
const initialMetadata = document.getElementById('broker-settings-metadata');
load(initialMetadata ? JSON.parse(initialMetadata.textContent) : undefined).catch(e => error(e instanceof Error ? e.message : String(e)));
