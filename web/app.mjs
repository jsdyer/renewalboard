import * as M from './model.mjs';

const STORE = 'coolcode:renewalboard:list';
const $ = (s) => document.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-CA', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—');
const LABEL = { critical: 'Act now', warning: 'Soon', notice: 'Check', ok: 'OK', pending: 'Checking' };

let config, rows = [], bootstrap = null, run = 0;

async function getJson(url, timeout, accept = 'application/json') {
  const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { Accept: accept }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}
const why = (e) => (e.name === 'TimeoutError' ? 'timed out' : e instanceof TypeError ? 'not reachable from this browser' : e.message);

async function registry(domain) {
  const cfg = config.sources.rdap;
  bootstrap ??= getJson(cfg.bootstrap, cfg.timeout_ms).then((b) => b.services);
  const base = M.registryFor(domain, await bootstrap);
  if (!base) throw new Error('no RDAP service for this TLD');
  for (const name of M.registrationCandidates(domain)) {
    try { return M.parseRdap(await getJson(`${base}domain/${encodeURIComponent(name)}`, cfg.timeout_ms, 'application/rdap+json, application/json')); }
    catch (e) { if (e.status !== 404) throw e; }
  }
  throw new Error('not registered');
}

async function certificate(domain) {
  const cfg = config.sources.certificates;
  const url = new URL(cfg.endpoint);
  url.searchParams.set('q', domain); url.searchParams.set('output', 'json'); url.searchParams.set('exclude', 'expired');
  return M.latestCertificate(await getJson(url.href, cfg.timeout_ms));
}

function previewList() {
  const { domains, invalid, truncated } = M.parseList($('#domains').value, config.max_domains);
  const parts = [domains.length + (domains.length === 1 ? ' unique name' : ' unique names')];
  if (invalid.length) parts.push(invalid.length + ' invalid');
  if (truncated) parts.push('Only the first ' + config.max_domains + ' will be checked');
  $('#list-count').textContent = $('#domains').value.trim() ? parts.join(' · ') : '';
}

function alarms() {
  return ({ early: [60,30,7], week: [7,1], none: [] })[$('#alarms').value] ?? config.calendar_alarms_days;
}

function showCalendar() {
  const events = rows.reduce((n, r) => n + Number(Boolean(r.rdap?.expires)) + Number(Boolean(r.cert?.expires)), 0);
  const pending = rows.some(r => !r.assessment);
  $('#dl-ics').disabled = pending || events === 0;
  $('#dl-csv').disabled = pending;
  $('#preview').textContent = pending ? 'Waiting for all checks before exporting…'
    : !events ? 'No expiry dates available for the calendar.'
    : (events === 1 ? '1 calendar event' : events + ' calendar events') + ' · ' + $('#alarms').selectedOptions[0].textContent;
}

$('#alarms').addEventListener('change', showCalendar);
$('#domains').addEventListener('input', previewList);

function render() {
  showCalendar();
  const counts = { critical: 0, warning: 0, notice: 0, ok: 0 };
  rows.forEach((r) => { if (r.assessment) counts[r.assessment.level]++; });
  $('#counts').replaceChildren(...Object.entries(counts).map(([k, v]) => h('span', {}, h('span', { class: `badge ${k}` }, LABEL[k]), ` ${v}`)));
  const shown = M.sortRows(rows.map((r) => ({ ...r, assessment: r.assessment || { level: 'ok', flags: [] }, pending: !r.assessment })));
  $('#board').replaceChildren(
    h('thead', {}, h('tr', {}, ...['Domain', 'Registration', 'Certificate', 'Safeguards', 'Notes'].map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, ...shown.map((r) => {
      const st = r.rdap?.status.join(' ') || '';
      const left = M.daysUntil(r.rdap?.expires);
      const cleft = M.daysUntil(r.cert?.expires);
      return h('tr', {},
        h('td', {}, h('span', { class: `badge ${r.pending ? 'pending' : r.assessment.level}` }, r.pending ? LABEL.pending : LABEL[r.assessment.level]), h('div', { class: 'dom' }, r.domain),
          r.rdap && r.rdap.name && r.rdap.name !== r.domain ? h('div', { class: 'days' }, `registered as ${r.rdap.name}`) : null),
        h('td', {}, day(r.rdap?.expires), left !== null ? h('div', { class: 'days' }, left < 0 ? `expired ${-left} days ago` : `${left} days left`) : null,
          r.rdap?.registrar ? h('div', { class: 'days' }, r.rdap.registrar) : null),
        h('td', {}, r.certChecked ? day(r.cert?.expires) : r.certError ? 'Unavailable' : '—',
          cleft !== null ? h('div', { class: 'days' }, `${cleft} days left · ${r.cert.issuer}`) : r.certError ? h('div', { class: 'days' }, r.certError) : null),
        h('td', {}, r.rdap ? [h('div', {}, /transfer ?prohibited/.test(st) ? 'Transfer locked' : 'Transfer unlocked'),
          h('div', { class: 'days' }, r.rdap.dnssec === null ? 'DNSSEC not stated' : r.rdap.dnssec ? 'DNSSEC signed' : 'DNSSEC unsigned')] : '—'),
        h('td', { class: 'flags' }, r.assessment.flags.length ? h('ul', {}, ...r.assessment.flags.map((f) => h('li', {}, f.text))) : (r.pending ? '' : 'Nothing to flag')));
    })));
}

async function check(text, label = 'Your domains', allowSave = true) {
  const ticket = ++run;
  $('#results').hidden = true;
  const { domains, invalid, truncated } = M.parseList(text, config.max_domains);
  const status = $('#status');
  if (!domains.length) { status.textContent = 'Enter at least one domain.'; return; }
  if (allowSave && $('#remember').checked) save(text);
  $('#board-title').textContent = label + ' · Renewal board';
  $('#results').hidden = false;
  const withCerts = $('#certs').checked && config.sources.certificates.enabled;
  rows = domains.map((domain) => ({ domain }));
  render();
  let done = 0;
  status.textContent = `Checking ${domains.length} domain${domains.length === 1 ? '' : 's'}…`;
  let next = 0;
  await Promise.all(Array.from({ length: config.concurrency }, async () => {
    while (ticket === run && next < rows.length) {
      const row = rows[next++];
      const [reg, cert] = await Promise.allSettled([registry(row.domain), withCerts ? certificate(row.domain) : Promise.resolve(undefined)]);
      if (ticket !== run) return;
      if (reg.status === 'fulfilled') row.rdap = reg.value; else row.error = why(reg.reason);
      if (withCerts) { if (cert.status === 'fulfilled') { row.cert = cert.value; row.certChecked = true; } else row.certError = why(cert.reason); }
      row.assessment = M.assess(row, { warnDays: config.warn_days });
      done++;
      status.textContent = `Checked ${done} of ${rows.length}…`;
      render();
    }
  }));
  if (ticket !== run) return;
  status.textContent = [`Checked ${rows.length} domain${rows.length === 1 ? '' : 's'} on ${new Date().toLocaleString('en-CA').replace(/\.$/, '')}.`,
    invalid.length ? `Skipped: ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''} (not domain names).` : '',
    truncated ? `Only the first ${config.max_domains} were checked.` : ''].filter(Boolean).join(' ');
}

function download(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('#form').addEventListener('submit', (e) => { e.preventDefault(); check($('#domains').value); });
function savedList() {
  try { return localStorage.getItem(STORE); } catch { return null; }
}
function save(text) {
  try {
    if (text === null) localStorage.removeItem(STORE);
    else localStorage.setItem(STORE, text);
    $('#origin').textContent = text === null ? 'This list is now temporary.' : 'Saved in this browser.';
    $('#restore').hidden = true;
    $('#edit-help').hidden = text === null;
  } catch {
    $('#remember').checked = Boolean(savedList());
    $('#origin').textContent = 'This browser could not update the saved list.';
  }
}
function forgetLink() {
  const url = new URL(location.href);
  if (!url.searchParams.has('domains')) return;
  url.searchParams.delete('domains');
  history.replaceState(null, '', url);
}
$('#examples').addEventListener('click', () => {
  forgetLink();
  check(config.examples.join('\n'), 'Public examples', false);
  $('#results').scrollIntoView({block:'start'});
});
$('#restore').addEventListener('click', () => {
  forgetLink();
  ++run;
  $('#results').hidden = true;
  $('#status').textContent = '';
  $('#domains').value = savedList() || '';
  $('#remember').checked = true;
  $('#edit-help').hidden = false;
  $('#remember').disabled = false;
  $('#form').hidden = false;
  $('#restore').hidden = true;
  $('#origin').textContent = 'Your saved list from this browser.';
  $('#domains').focus();
});
$('#remember').addEventListener('change', (e) => save(e.target.checked ? $('#domains').value : null));
$('#domains').addEventListener('input', () => {
  $('#origin').textContent = $('#remember').checked ? 'Edited here. Choose Check renewals to update your saved list.' : 'Edited here in this browser.';
});
const finished = () => rows.filter((r) => r.assessment);
$('#dl-ics').addEventListener('click', () => download('domain-renewals.ics', 'text/calendar', M.toIcs(finished(), { alarms: alarms() })));
$('#dl-csv').addEventListener('click', () => download('domain-renewals.csv', 'text/csv', M.toCsv(M.sortRows(finished()))));

try {
  config = await (await fetch('./config.json')).json();
  $('#alarms').options[0].textContent = config.calendar_alarms_days.length
    ? config.calendar_alarms_days.join(' and ') + ' days ahead (default)' : 'No reminders (default)';
  $('#max').textContent = config.max_domains;
  $('#public-names').textContent = config.examples.join(' · ');
  $('#examples').disabled = false;
  const saved = savedList();
  const fromUrl = new URL(location.href).searchParams.get('domains');
  $('#form').hidden = Boolean(saved && !fromUrl);
  $('#restore').hidden = !saved;
  if (fromUrl) {
    $('#domains').value = fromUrl.split(',').join('\n');
    $('#remember').checked = false;
    $('#remember').disabled = Boolean(saved);
    $('#origin').textContent = saved
      ? 'These names came from the shared link. Your saved list is separate. Show it to edit the saved names.'
      : 'These names came from the shared link.';
    check(fromUrl, 'Shared link', false);
  } else if (saved) {
    $('#origin').textContent = 'This browser has a saved list. Its names stay hidden until you open it.';
  } else {
    $('#origin').textContent = 'Enter your own names below, or try the public examples.';
  }
  previewList();
  $('#restore').addEventListener('click', previewList);
} catch (e) { $('#status').textContent = 'Configuration failed to load.'; console.error(e); }
