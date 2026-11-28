(() => {
  const $ = id => document.getElementById(id);
  let payload = null, channel = channelFromQuery(), loading = false;
  if (channel === 'merged') channel = 'all';
  const name = ch => ({ all:'All', ibkr:'IBKR', moomoo:'moomoo', tiger:'Tiger', webull:'Webull', default:'Unassigned' })[ch] || ch;
  const number = value => value == null ? '—' : value.toLocaleString('en-US', { maximumFractionDigits:2 });
  const amount = (value, ccy) => value == null || !ccy ? '—' : money(value, ccy);
  const percent = (value, signed = false) => value == null ? '—' : `${signed && value > 0 ? '+' : ''}${value.toFixed(1)}%`;
  const safeSigned = (value, ccy) => value == null || !ccy ? '—' : signedMoney(value, ccy);
  const badge = (value, tone = 'muted') => `<span class="pill pill-${tone}">${esc(value)}</span>`;
  function table(columns, rows, totals = {}, helps = {}, caption = '') {
    return `<table class="positions-table"><caption class="sr-only">${esc(caption)}</caption><thead><tr>${columns.map(label => `<th scope="col"><span class="col-label">${esc(label)}${helps[label] ? ` <button type="button" class="help-dot" aria-label="About ${esc(label)}" data-help="${esc(helps[label])}">?</button>` : ''}</span>${totals[label] != null ? `<span class="column-total">${esc(totals[label])}</span>` : ''}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${columns.length}" class="empty">No recorded positions in this view.</td></tr>`}</tbody></table>`;
  }
  function stocksTable(rows, view, headerTotals = false) {
    const totals = view.totals;
    const markup = rows.map(row => `<tr><td><strong>${esc(row.ticker)}</strong></td><td>${number(row.shares)}</td><td>${amount(row.avgCost, view.ccy)}</td><td>${amount(row.cost, view.ccy)}</td><td>${amount(row.last, view.ccy)}${row.estimated ? '<small class="metric-sub">Market quote unavailable</small>' : ''}</td><td>${amount(row.value, view.ccy)}</td><td class="${toneClass(row.pnl)}">${safeSigned(row.pnl, view.ccy)}</td><td class="${toneClass(row.returnPct)}">${percent(row.returnPct, true)}</td><td>${percent(row.navPct)}</td><td>${row.callShares == null ? '—' : `${number(row.shares)} / ${number(row.callShares)}${row.idle > 0 ? ' ' + badge(number(row.idle) + ' idle', 'warning') : ''}`}</td><td>${esc(row.brokers.map(name).join(' · '))}</td></tr>`).join('');
    return table(globalThis.PositionsV2.equityColumns, markup, headerTotals ? {
      Shares:number(totals.shares), 'Total cost':amount(totals.cost, view.ccy), 'Market value':amount(totals.value, view.ccy),
      'Unrealized P&L':safeSigned(totals.pnl, view.ccy), Return:percent(totals.returnPct, true), 'Shares held / call shares':totals.callShares == null ? '—' : `${number(totals.shares)} / ${number(totals.callShares)}`,
    } : {}, { 'Shares held / call shares':'Shares held / shares required by recorded physical-delivery short calls in the selected broker scope. Call contracts use their recorded multipliers. For example, 5,200 shares against 54 calls with a multiplier of 100 displays 5,200 / 5,400. This quantity comparison does not imply that shares at one broker cover calls at another. Missing or stale call records make the call-share amount unavailable. This is not the broker’s collateral reservation.', '% of NAV':'Stock market value divided by NAV for the selected broker scope. A percentage above 100% is possible when short-option liabilities reduce NAV.' }, 'Long holdings in reporting currency');
  }
  function renderFunds(view) {
    const accountTotals = brokerFundAssets(payload, channel)
      .filter(row => payload.brokerChannels?.[row.channel]?.brokerId === 'moomoo');
    $('positionsFunds').hidden = !view.funds.length && !accountTotals.length;
    $('fundAccountTotals').innerHTML = accountTotals.map(row => {
      const hasHoldings = view.funds.some(fund => fund.brokers.includes(row.channel));
      return `<div class="positions-toolbar">
        <span>${esc(name(row.channel))} fund assets <strong>${esc(money(row.amount, row.currency))}</strong></span>
        <span>Broker-reported account total · As of ${esc(formatReportDate(row.asOf))}${hasHoldings ? '' : ' · Individual holdings unavailable'}</span>
      </div>`;
    }).join('');
    $('fundsTable').hidden = !view.funds.length;
    $('fundsTable').innerHTML = view.funds.length ? stocksTable(view.funds, view) : '';
  }
  function render() {
    const view = payload?.pageProjections?.positions?.[channel];
    if (!view) { if (channel !== 'all') { channel = 'all'; return render(); } throw new Error('Saved positions are unavailable. Sync your brokers and retry.'); }
    if (channel !== 'all' && !view.channels.includes(channel)) { channel = 'all'; writeChannelQuery(channel); return render(); }
    $('positionsFilters').innerHTML = `<span class="label-eyebrow">Broker</span>${['all', ...view.channels].map(ch => `<button type="button" class="chip-btn${ch === channel ? ' on' : ''}" data-channel="${esc(ch)}" aria-pressed="${ch === channel}">${esc(name(ch))}</button>`).join('')}`;
    $('positionsFreshness').textContent = `${view.stocks.length} ${view.stocks.length === 1 ? 'stock' : 'stocks'} · ${channel === 'all' ? 'combined across all brokers' : name(channel)} · ${view.dates.length ? view.dates.map(([ch, date]) => name(ch) + ' as of ' + formatReportDate(date)).join(' · ') : 'Broker dates unavailable'}`;
    $('stocksTable').innerHTML = stocksTable(view.stocks, view, true);
    $('positionsCash').innerHTML = `<span>Cash available <strong>${esc(amount(view.cash, view.ccy))}</strong> · ${esc(channel === 'all' ? 'All brokers' : name(channel))}</span><span>${esc(view.ccy || 'Currency unavailable')} · Recorded cash; not buying power</span>`;
    const rows = view.obligations.map(row => `<tr class="${row.highRisk ? 'risk-row' : ''}"><td><strong>${esc(row.ticker)}</strong>${row.stale ? '<small class="metric-sub">Broker date unverified</small>' : ''}</td><td>${amount(row.last, view.ccy)}</td><td>${number(row.shares)}</td><td>${number(row.putContracts)}</td><td>${amount(row.cashIfAssigned, view.ccy)}</td><td>${number(row.callContracts)}</td><td>${number(row.sharesIfCalled)}</td><td>${amount(row.premium, view.ccy)}${row.missingPremium ? ` <button type="button" class="pill pill-warning help-dot" aria-label="Missing premium records" data-help="${esc((row.knownPremium ? 'Known subtotal ' + amount(row.premiumSubtotal, view.ccy) + '. ' : '') + (row.premiumGaps || []).join('; '))}">${row.missingPremium} missing</button>` : ''}</td><td class="${toneClass(row.pnl)}">${safeSigned(row.pnl, view.ccy)}</td><td>${row.nearestDte == null ? '—' : row.nearestDte < 0 ? badge('Past expiry', 'warning') : `${row.nearestDte}d`}</td><td>${row.highRisk ? badge(`${row.highRisk} above 60%`, 'danger') : !row.unscored ? badge('Clear', 'success') : ''}${row.unscored ? ` <button type="button" class="pill pill-warning help-dot" aria-label="Unscored option risks" data-help="${esc((row.riskGaps || ['Matching prices unavailable']).join('; '))}">${row.unscored} unscored</button>` : ''}</td></tr>`).join('');
    $('obligationsTable').innerHTML = table(globalThis.PositionsV2.obligationColumns, rows,
      { 'Cash if assigned':amount(view.totals.cashIfAssigned, view.ccy), Premium:amount(view.totals.premium, view.ccy) },
      { Premium:'Reconciled opening proceeds, before fees, for still-open short options, matching Trading. Unlike Dashboard Premium / Roll, this excludes the old-contract closing leg of a roll. Missing opening fills or FX leave the total unavailable; known subtotals are shown separately. Open P&L uses broker-snapshot marks and position cost, matching Section 01, converted to reporting currency. Equity values and NAV retain their portfolio market quotes.', 'High risk':'Number of open short-option rows with Prob. ITM above 60%, using the same broker mark, underlying spot and 4% rate as Dashboard Section 01. Missing broker marks or spot quotes are unscored, never assumed safe.', 'Cash if assigned':'Gross physical-delivery short-put strike obligation, in reporting currency. Does not subtract available cash, premium or long-option protection.' }, 'Gross short-option assignment obligations');
    renderFunds(view);
    if (payload.demoCompletion) {
      $('positionsFreshness').textContent += ' · Generated demo holdings';
      document.querySelector('.positions-note').textContent = payload.demoCompletion.note;
      document.querySelector('footer').textContent = 'Historical demo snapshot · Sourced stock closes and generated holdings, costs and option trades · Not financial advice';
    }
    $('positionsContent').setAttribute('aria-busy', 'false');
  }
  $('positionsFilters').addEventListener('click', event => {
    const button = event.target.closest('[data-channel]'); if (!button) return;
    channel = button.dataset.channel; writeChannelQuery(channel); render();
    $('positionsFilters').querySelector(`[data-channel="${CSS.escape(channel)}"]`)?.focus();
  });
  async function load(refresh = false) {
    if (loading) return;
    loading = true; $('positionsRetry').disabled = true;
    $('positionsError').hidden = true; $('positionsProgress').hidden = false;
    $('positionsProgress').setAttribute('aria-valuenow', '0'); $('positionsProgress').firstElementChild.style.width = '0%';
    $('positionsStatus').textContent = payload ? 'Loading saved calculations…' : 'Reading your portfolio records…';
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 180000);
    try {
      const fresh = await globalThis.PortfolioLoader.load({ refresh, signal:controller.signal,
        onSnapshot: cached => { payload = cached; render(); $('positionsStatus').textContent = `Snapshot ${formatReportDate(cached.generatedAt) || 'from the last successful load'} · Loading saved calculations…`; },
        onProgress: progress => {
          const value = Math.max(0, Math.min(6, progress.completedStages || 0));
          $('positionsProgress').setAttribute('aria-valuenow', String(value)); $('positionsProgress').firstElementChild.style.width = `${value / 6 * 100}%`;
          if (!payload) $('positionsStatus').textContent = `Loading portfolio · ${progress.stage || 'records'}${progress.positions != null ? ' · ' + number(progress.positions) + ' positions' : ''}`;
        },
      });
      payload = fresh; render();
      $('positionsStatus').textContent = `Portfolio valued ${formatReportDate(fresh.generatedAt) || 'date unavailable'} · Broker position dates shown below`;
      $('positionsProgress').setAttribute('aria-valuenow', '6');
    } catch (error) {
      $('positionsError').hidden = false;
      $('positionsError').querySelector('p').textContent = error.name === 'AbortError' ? 'Portfolio loading timed out. Please retry.' : error.message || 'Could not load positions.';
      $('positionsStatus').textContent = payload ? `Update failed · Showing snapshot ${formatReportDate(payload.generatedAt) || 'from the previous load'}` : 'Positions could not be loaded.';
      if (!payload) {
        const unavailable = '<p class="empty">Positions are unavailable. Use Retry loading above.</p>';
        $('stocksTable').innerHTML = unavailable; $('obligationsTable').innerHTML = unavailable;
      }
      $('positionsContent').setAttribute('aria-busy', 'false');
    } finally { clearTimeout(timer); loading = false; $('positionsRetry').disabled = false; $('positionsProgress').hidden = true; }
  }

  $('positionsRetry').addEventListener('click', () => void load());
  void load();
})();
