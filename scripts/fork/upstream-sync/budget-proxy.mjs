import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// https://developers.openai.com/api/docs/models/gpt-6.1-terra
export function cost(usage) {
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const writes = usage.input_tokens_details?.cache_write_tokens ?? 0;
  if (![input, output, cached, writes].every(Number.isSafeInteger) || input < 0 || output < 0 || cached < 0 || cached > input || writes < 0 || writes > input) return null;
  const long = input > 272000;
  return ((input - cached) * (long ? 2 : 1) + cached * (long ? 0.1 : 0.05) + writes * (long ? 5 : 2.5) + output * (long ? 7.5 : 5)) / 1e6;
}

async function main() {
  const key = process.env.OPENAI_API_KEY;
  if (!key || !process.env.BUDGET_STATE) throw new Error('Missing proxy configuration');
  let spend = 0;
  let tripped = false;
  const save = () => writeFileSync(process.env.BUDGET_STATE, JSON.stringify({ spend, tripped }));
  save();
  http.createServer(async (req, res) => {
    const fail = (status, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message, type: 'budget_proxy_error' } })); };
    if (req.method !== 'POST' || req.url !== '/v1/responses') return fail(403, 'Only the Responses API is allowed');
    if (spend >= 80 || tripped) { tripped = true; save(); return fail(429, 'Budget exhausted: $80 reached'); }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    let payload;
    try { payload = JSON.parse(body); } catch { return fail(400, 'Invalid JSON'); }
    if (payload.model !== 'gpt-6.1-terra' || payload.background || (payload.service_tier && payload.service_tier !== 'default') || payload.prompt_cache_retention || (payload.tools ?? []).some(t => t.type !== 'function')) return fail(403, 'Unsupported model or billable option');
    try {
      const upstream = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body });
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      const data = [];
      for await (const chunk of upstream.body ?? []) { const b = Buffer.from(chunk); res.write(b); data.push(b); }
      const contents = Buffer.concat(data).toString('utf8');
      let usage;
      if (payload.stream) {
        for (const line of contents.split(/\r?\n/)) if (line.startsWith('data: ')) { try { const event = JSON.parse(line.slice(6)); if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') usage = event.response?.usage; } catch {} }
      } else { try { usage = JSON.parse(contents).usage; } catch {} }
      const amount = cost(usage ?? {});
      if (amount === null && upstream.ok) tripped = true;
      else if (amount !== null) spend += amount;
      if (spend >= 80) tripped = true;
      save(); res.end();
    } catch { tripped = true; save(); if (!res.headersSent) fail(502, 'Upstream request failed; usage unknown'); else res.destroy(); }
  }).listen(8789, '127.0.0.1');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
