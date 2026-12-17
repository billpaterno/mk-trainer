// MK Trainer bug-report relay — a Cloudflare Worker.
//
// The game POSTs a bug report here; this Worker files it as a GitHub issue in
// billpaterno/mk-trainer and saves the attached game state as a JSON file on the
// "bug-reports" branch (so it never touches the live site on "main").
//
// The GitHub token lives ONLY in this Worker as a secret named GITHUB_TOKEN.
// It never appears in the game or in this file.
//
// Token: a fine-grained personal access token with access to the mk-trainer
// repository only, and these repository permissions:
//   Issues: Read and write
//   Contents: Read and write

const REPO = 'billpaterno/mk-trainer';
const STATE_BRANCH = 'bug-reports';
const MAX_BYTES = 3_000_000;        // whole request, game state included
const MAX_PER_HOUR = 20;            // per sender IP (best effort)

const hits = new Map();             // ip -> [timestamps]; per Worker instance

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const json = (status, obj) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });

function limited(ip) {
  const now = Date.now(), hour = 3600_000;
  const list = (hits.get(ip) || []).filter(t => now - t < hour);
  list.push(now);
  hits.set(ip, list);
  return list.length > MAX_PER_HOUR;
}

async function gh(env, path, init = {}) {
  const r = await fetch('https://api.github.com' + path, {
    ...init,
    headers: {
      'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'mk-trainer-bug-relay',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch (e) {}
  return { ok: r.ok, status: r.status, data, text };
}

function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const clean = (s, n) => String(s == null ? '' : s).replace(/\r/g, '').slice(0, n);
const mdEsc = s => clean(s, 4000).replace(/[<>]/g, c => (c === '<' ? '&lt;' : '&gt;'));

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json(405, { error: 'Send reports with POST.' });
    if (!env.GITHUB_TOKEN) return json(500, { error: 'The relay has no GITHUB_TOKEN secret yet.' });

    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    if (limited(ip)) return json(429, { error: 'Too many reports from this connection; try again later.' });

    const raw = await req.text();
    if (raw.length > MAX_BYTES) return json(413, { error: 'Report too large.' });
    let r; try { r = JSON.parse(raw); } catch (e) { return json(400, { error: 'Not a valid report.' }); }
    if (!r || typeof r.text !== 'string' || !r.text.trim()) return json(400, { error: 'The report has no description.' });

    const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + Math.random().toString(36).slice(2, 7);
    const c = (r.ctx && typeof r.ctx === 'object') ? r.ctx : {};

    // 1. Save the game state (if any) on the bug-reports branch.
    let stateLink = '';
    if (typeof r.snap === 'string' && r.snap.length > 2) {
      const path = `reports/${id}.json`;
      const put = await gh(env, `/repos/${REPO}/contents/${path}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: `Game state for bug report ${id}`,
          content: b64(r.snap),
          branch: STATE_BRANCH,
        }),
      });
      stateLink = put.ok
        ? `[${path}](https://github.com/${REPO}/blob/${STATE_BRANCH}/${path})`
        : `_(could not save the game state: GitHub said ${put.status})_`;
    }

    // 2. File the issue.
    const ctxLines = [
      c.round ? `- **When:** round ${c.round} (${c.day ? 'day' : 'night'}), turn ${c.turn}, ${clean(c.phase, 40)}` : '',
      c.hero ? `- **Hero:** ${mdEsc(c.hero)}` : '',
      c.site ? `- **Location:** ${mdEsc(c.site)}` : '',
      c.combat ? `- **Combat:** ${mdEsc(c.combat.title)} · ${mdEsc(c.combat.phase)} · ${mdEsc(c.combat.foes)}` : '',
      c.modal ? `- **Window open:** ${mdEsc(c.modal)}` : '',
      Array.isArray(c.hand) && c.hand.length ? `- **Hand:** ${c.hand.map(mdEsc).join(', ')}` : '',
      c.view ? `- **Screen:** ${mdEsc(c.view)}` : '',
    ].filter(Boolean).join('\n');
    const log = Array.isArray(c.log) && c.log.length
      ? `\n<details><summary>Last Chronicle entries</summary>\n\n${c.log.map(l => '- ' + mdEsc(l)).join('\n')}\n\n</details>\n` : '';
    const reporter = clean(r.name, 60).trim();

    const body = [
      mdEsc(r.text),
      '',
      '---',
      ctxLines,
      stateLink ? `- **Game state:** ${stateLink}` : '- **Game state:** not attached',
      reporter ? `- **Reported by:** ${mdEsc(reporter)}` : '',
      `- **Sent:** ${clean(r.t, 40) || new Date().toISOString()}${r.app ? ' · app ' + mdEsc(r.app) : ''}`,
      log,
    ].filter(s => s !== '').join('\n');

    const title = 'Bug: ' + clean(r.text, 200).split('\n')[0].trim().slice(0, 80);
    const issue = await gh(env, `/repos/${REPO}/issues`, {
      method: 'POST',
      body: JSON.stringify({ title, body, labels: ['bug report'] }),
    });
    if (!issue.ok) return json(502, { error: `GitHub refused the issue (${issue.status}).` });
    return json(200, { ok: true, number: issue.data.number, url: issue.data.html_url });
  },
};
