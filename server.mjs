/**
 * One page that answers "what did people say about my pages, newest first".
 *
 * Umami collects the votes perfectly well and shows them nowhere in one piece: its Events screen needs a
 * tab, an event picked from a dropdown and a date range set on every visit, it shows one event name at a
 * time, and none of that survives a bookmark. Boards cannot touch event properties at all. So this reads
 * Umami's own API and renders the table that was missing.
 *
 * It is deliberately not a database. Umami already stores the data; a second store would be a second thing
 * to back up and a second version of the truth.
 *
 * Environment:
 *   UMAMI_URL, UMAMI_USER, UMAMI_PASSWORD   the analytics instance to read
 *   BOARD_USER, BOARD_PASSWORD              basic auth for this page; without them it refuses to start
 *   PORT                                    default 3000
 */

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const UMAMI = (process.env.UMAMI_URL ?? 'https://stats.doodesch.de').replace(/\/$/, '');
const USER = process.env.UMAMI_USER ?? 'admin';
const PASSWORD = process.env.UMAMI_PASSWORD;
const BOARD_USER = process.env.BOARD_USER;
const BOARD_PASSWORD = process.env.BOARD_PASSWORD;
const PORT = Number(process.env.PORT ?? 3000);

// The two events the feedback control sends. A vote always exists; a reason only after a thumbs-down.
const VOTE = 'page-feedback';
const REASON = 'page-feedback-reason';

const WINDOWS = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 365, label: '12 months' },
];

if (!PASSWORD) throw new Error('UMAMI_PASSWORD is required');
if (!BOARD_USER || !BOARD_PASSWORD) throw new Error('BOARD_USER and BOARD_PASSWORD are required - this page is not public');

// ---------------------------------------------------------------------------------------------------------

let session = { token: null, until: 0 };

async function token() {
  if (session.token && Date.now() < session.until) return session.token;
  const res = await fetch(`${UMAMI}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`Umami login failed with ${res.status}`);
  const body = await res.json();
  session = { token: body.token, until: Date.now() + 30 * 60 * 1000 };
  return session.token;
}

async function api(path) {
  const res = await fetch(UMAMI + path, { headers: { Authorization: `Bearer ${await token()}` } });
  if (res.status === 401) {
    session = { token: null, until: 0 };   // expired mid-flight; one retry with a fresh one
    const retry = await fetch(UMAMI + path, { headers: { Authorization: `Bearer ${await token()}` } });
    if (!retry.ok) throw new Error(`${path} answered ${retry.status}`);
    return retry.json();
  }
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
}

/** propertyKeys/propertyValues arrive as parallel arrays; nobody wants to read that twice. */
const properties = (row) =>
  Object.fromEntries((row.propertyKeys ?? []).map((k, i) => [k, row.propertyValues?.[i]]));

async function pivot(websiteId, eventName, startAt, endAt) {
  const query = new URLSearchParams({
    eventName, startAt: String(startAt), endAt: String(endAt),
    unit: 'day', timezone: 'Europe/Berlin', page: '1', maxResults: '10000',
  });
  const body = await api(`/api/websites/${websiteId}/event-data-pivot?${query}`);
  return (body.data ?? []).map((row) => ({ ...row, props: properties(row) }));
}

/**
 * One row per vote, with the reason folded in.
 *
 * The reason is a second event fired seconds after the thumbs-down, from the same session on the same page.
 * Pairing them here is what turns two half-answers into the line a reader actually wants.
 */
function merge(votes, reasons) {
  const spare = [...reasons];
  const rows = votes.map((vote) => {
    const path = vote.props.path ?? vote.urlPath;
    const at = new Date(vote.createdAt).getTime();
    const i = spare.findIndex((r) =>
      r.sessionId === vote.sessionId &&
      (r.props.path ?? r.urlPath) === path &&
      Math.abs(new Date(r.createdAt).getTime() - at) < 10 * 60 * 1000);
    const reason = i === -1 ? null : spare.splice(i, 1)[0].props.reason;
    return { at, path, helpful: vote.props.helpful === 'true', reason };
  });

  // A reason with no vote next to it still happened - losing it would be the same silence as before.
  for (const orphan of spare) {
    rows.push({
      at: new Date(orphan.createdAt).getTime(),
      path: orphan.props.path ?? orphan.urlPath,
      helpful: false,
      reason: orphan.props.reason,
      orphaned: true,
    });
  }
  return rows;
}

async function collect(days) {
  const endAt = Date.now();
  const startAt = endAt - days * 24 * 3600 * 1000;

  const sites = (await api('/api/websites?pageSize=200')).data ?? [];
  const rows = [];

  for (const site of sites) {
    const [votes, reasons] = await Promise.all([
      pivot(site.id, VOTE, startAt, endAt),
      pivot(site.id, REASON, startAt, endAt),
    ]);
    if (!votes.length && !reasons.length) continue;
    for (const row of merge(votes, reasons)) rows.push({ ...row, site: site.name, domain: site.domain });
  }

  rows.sort((a, b) => b.at - a.at);
  return rows;
}

// ---------------------------------------------------------------------------------------------------------

const escape = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function ago(at) {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const REASON_LABEL = {
  missing: 'Something is missing',
  wrong: 'Something is wrong',
  unclear: 'Hard to follow',
  lost: 'Could not find it',
};

function render(all, days, site) {
  // Every site is summarised from the unfiltered set, so the strip keeps showing the whole picture even
  // while one site is selected - that is the difference between a filter and a dead end.
  const sites = new Map();
  for (const row of all) {
    const entry = sites.get(row.domain) ?? { site: row.site, domain: row.domain, yes: 0, no: 0 };
    entry[row.helpful ? 'yes' : 'no'] += 1;
    sites.set(row.domain, entry);
  }

  const rows = site ? all.filter((r) => r.domain === site) : all;
  const useful = rows.filter((r) => r.helpful).length;
  const not = rows.length - useful;

  const keep = (params) => {
    const q = new URLSearchParams({ days: String(days), ...(site ? { site } : {}), ...params });
    for (const [k, v] of [...q]) if (!v) q.delete(k);
    return `/?${q}`;
  };

  const tabs = WINDOWS.map(({ days: d, label }) =>
    `<a href="${keep({ days: String(d) })}"${d === days ? ' class="on"' : ''}>${label}</a>`).join('');

  const summary = [...sites.values()]
    .sort((a, b) => (b.yes + b.no) - (a.yes + a.no))
    .map((s) => `<a class="card${s.domain === site ? ' on' : ''}" href="${keep({ site: s.domain === site ? '' : s.domain })}">
        <span class="name">${escape(s.site)}</span>
        <span class="tally"><b>&#128077; ${s.yes}</b> <b class="bad">&#128078; ${s.no}</b></span>
      </a>`).join('');

  const body = rows.length
    ? rows.map((r) => `<tr class="${r.helpful ? 'yes' : 'no'}">
        <td class="when">${escape(ago(r.at))}</td>
        <td class="vote">${r.helpful ? '&#128077;' : '&#128078;'}</td>
        <td class="page"><a href="https://${escape(r.domain)}${escape(r.path)}" rel="noopener">${escape(r.path)}</a>
          <span class="site">${escape(r.site)}</span></td>
        <td class="reason">${r.reason ? escape(REASON_LABEL[r.reason] ?? r.reason) : ''}</td>
      </tr>`).join('')
    : `<tr><td colspan="4" class="empty">Nothing in this window.</td></tr>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page feedback</title>
<style>
  :root { color-scheme: light dark; --line: color-mix(in srgb, currentColor 15%, transparent); }
  body { margin: 0; padding: 2rem 1rem 4rem; font: 16px/1.5 system-ui, sans-serif;
         max-width: 60rem; margin-inline: auto; }
  h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
  .sub { opacity: .65; margin: 0 0 1.5rem; }
  .bar { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-bottom: 1.5rem; }
  .bar a { text-decoration: none; border: 1px solid var(--line); border-radius: 999px;
           padding: .2rem .8rem; color: inherit; }
  .bar a.on { border-color: currentColor; font-weight: 600; }
  .sites { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
           gap: .5rem; margin-bottom: 1.25rem; }
  .card { display: flex; flex-direction: column; gap: .15rem; padding: .6rem .75rem; text-decoration: none;
          color: inherit; border: 1px solid var(--line); border-radius: .4rem; }
  .card.on { border-color: currentColor; }
  .card .name { font-weight: 600; }
  .card .tally { font-variant-numeric: tabular-nums; opacity: .85; }
  .card .bad { margin-left: .4rem; }
  .count { margin-left: auto; opacity: .8; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-size: .8rem; text-transform: uppercase; letter-spacing: .06em;
       opacity: .6; padding: .4rem .5rem; border-bottom: 1px solid var(--line); }
  td { padding: .55rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  .when { white-space: nowrap; opacity: .7; font-variant-numeric: tabular-nums; }
  .vote { width: 2rem; font-size: 1.1rem; }
  .page a { color: inherit; }
  .site { display: block; font-size: .8rem; opacity: .55; }
  .reason { opacity: .85; }
  tr.no .reason { font-weight: 600; }
  .empty { text-align: center; padding: 3rem 0; opacity: .6; }
  footer { margin-top: 2rem; font-size: .85rem; opacity: .6; }
</style></head><body>
  <h1>Page feedback</h1>
  <p class="sub">Newest first, across every site that reports it.</p>
  <div class="sites">${summary || '<p class="empty">No site has reported feedback yet.</p>'}</div>
  <div class="bar">${tabs}<span class="count">${site ? escape(site) + ' &middot; ' : ''}${useful} useful &middot; ${not} not useful</span></div>
  <table>
    <thead><tr><th>When</th><th></th><th>Page</th><th>Reason</th></tr></thead>
    <tbody>${body}</tbody>
  </table>
  <footer>Read live from Umami. A thumbs-down with no reason means the visitor closed the follow-up.</footer>
</body></html>`;
}

// ---------------------------------------------------------------------------------------------------------

/** Constant-time compare so the password cannot be guessed a character at a time. */
function matches(given, expected) {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function authorised(req) {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return false;
  const [user, ...rest] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
  return matches(user, BOARD_USER) && matches(rest.join(':'), BOARD_PASSWORD);
}

createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (!authorised(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Page feedback", charset="UTF-8"' });
    return res.end('Not today.');
  }

  const url = new URL(req.url, 'http://localhost');
  const asked = Number(url.searchParams.get('days'));
  const days = WINDOWS.some((w) => w.days === asked) ? asked : 30;

  try {
    const rows = await collect(days);
    const site = url.searchParams.get('site') || null;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(render(rows, days, site));
  } catch (err) {
    // Say what broke. A blank page here would repeat exactly the problem this thing was built to end.
    res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Page feedback</title>
      <body style="font:16px/1.5 system-ui;padding:2rem"><h1>Could not read Umami</h1>
      <p>${escape(err.message)}</p></body>`);
  }
}).listen(PORT, () => console.log(`feedback board on :${PORT}, reading ${UMAMI}`));
