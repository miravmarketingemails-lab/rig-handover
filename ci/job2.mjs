// Job 2 of the "two places" challenge, run on GitHub's runner. It follows the voice-to-memo skill
// against that job's own MCP link: transcribe the clip, write one note per finding, confirm the
// notes, submit. It decides for itself which lines of the clip are findings.

import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';

const JOB_URL = process.env.JOB2_URL;
const CLIP = process.env.JOB2_CLIP;
const MODERN = '2026-07-28';
const OUT = 'job-2-result.json';

const FINDING_RULE = `A finding is anything that happened on a line: a fault, a freeze or stall, a hold, a reset.
Count every time it happened, even when the same thing happens more than once.
The talk around it is not a finding.
Keep the times said in the clip exactly as they are said.`;

const log = (...parts) => console.log(...parts);

function die(why, extra = {}) {
  fs.writeFileSync(OUT, JSON.stringify({ blocked: why, where: 'github actions runner', ...extra }, null, 1));
  console.error(`blocked: ${why}`);
  process.exit(1);
}

// One reply may be a single JSON object or a text/event-stream. Read both.
async function readRpc(res) {
  const body = await res.text();
  if (!body.trim().startsWith('{')) {
    const frames = body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = frames[frames.length - 1];
    if (!last) throw new Error(`no JSON-RPC message in the reply: ${body.slice(0, 200)}`);
    return JSON.parse(last);
  }
  return JSON.parse(body);
}

let era = 'modern';

async function rpc(method, params, mirrorName) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const body = { jsonrpc: '2.0', id: Date.now() % 100000, method, params: { ...params } };
  if (era === 'modern') {
    body.params._meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': { name: 'two-places-ci-worker', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    headers['mcp-protocol-version'] = MODERN;
    headers['mcp-method'] = method;
    if (mirrorName) headers['mcp-name'] = mirrorName;
  }
  const res = await fetch(JOB_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  if (res.status === 202) return {};
  const payload = await readRpc(res);
  if (payload.error) {
    const err = new Error(`${method} failed: ${payload.error.code} ${payload.error.message}`);
    err.rpc = payload.error;
    err.status = res.status;
    throw err;
  }
  return payload.result ?? {};
}

async function listTools() {
  try {
    const result = await rpc('tools/list', {});
    log(`the server speaks the current revision; it serves ${result.tools?.length ?? 0} tools`);
    return result.tools ?? [];
  } catch (err) {
    log(`the current revision was refused (${err.message}); opening with a handshake instead`);
    era = 'legacy';
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'two-places-ci-worker', version: '1' },
    });
    log(`handshake accepted on ${init.protocolVersion ?? 'an unnamed revision'}`);
    await fetch(JOB_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).catch(() => undefined);
    const result = await rpc('tools/list', {});
    return result.tools ?? [];
  }
}

function structuredOf(result) {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find((b) => b.type === 'text')?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// A field name is the job's to choose, so the step token and the receipt are found by pattern
// rather than assumed. The receipt is looked for separately: it is not the step token.
function findKey(value, pattern, depth = 0) {
  if (depth > 4 || !value || typeof value !== 'object') return null;
  for (const [key, v] of Object.entries(value)) {
    if (pattern.test(key) && typeof v === 'string' && v) return v;
  }
  for (const v of Object.values(value)) {
    const found = findKey(v, pattern, depth + 1);
    if (found) return found;
  }
  return null;
}

// This job calls the step token `step`, which the first run printed. A name holding "token" is
// still accepted, because the pattern is cheaper than another failed run if a job differs.
const STEP = /^step$|token/i;
const findToken = (value) => findKey(value, STEP);
const findReceipt = (value) => findKey(value, /receipt/i);

function tokenArgName(tool) {
  const props = tool?.inputSchema?.properties ?? {};
  return Object.keys(props).find((k) => STEP.test(k)) ?? null;
}

let token = null;
let tools = [];

async function callTool(name, args) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`the job does not serve a tool called ${name}`);
  const full = { ...args };
  const slot = tokenArgName(tool);
  if (slot && token && full[slot] === undefined) full[slot] = token;
  const result = await rpc('tools/call', { name, arguments: full }, name);
  const structured = structuredOf(result);
  const next = findToken(structured) ?? findToken(result);
  if (next) token = next;
  if (result.isError) {
    const text = result.content?.find((b) => b.type === 'text')?.text ?? 'no reason given';
    const err = new Error(`${name} refused the call: ${text}`);
    err.toolError = text;
    throw err;
  }
  return structured;
}

// A guessed argument name costs a whole run, so a name that the schema does not declare stops here
// with the names it does declare.
function argNameFor(tool, wanted) {
  const props = tool?.inputSchema?.properties ?? {};
  for (const name of wanted) if (props[name] !== undefined) return name;
  throw new Error(`${tool?.name} declares ${JSON.stringify(Object.keys(props))}, none of ${JSON.stringify(wanted)}`);
}

const OFFSET_KEY = /^(start|offset|begin|from|at|t|time|seconds|secs|ms|position|pos)$/i;

// The offset's field name is the job's to choose, and guessing it wrong puts @0:00 on every note.
// So the offset is read from whichever field carries one, as a number of seconds or as m:ss.
export function offsetOf(segment) {
  for (const [key, value] of Object.entries(segment ?? {})) {
    if (!OFFSET_KEY.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return key.toLowerCase() === 'ms' ? value / 1000 : value;
    }
    if (typeof value === 'string') {
      const clock = /^@?(\d+):([0-5]\d)(?:\.\d+)?$/.exec(value.trim());
      if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
      const plain = Number(value);
      if (Number.isFinite(plain) && value.trim() !== '') return plain;
    }
  }
  return null;
}

function segmentsOf(structured) {
  const list = structured?.segments ?? structured?.transcript ?? structured;
  if (!Array.isArray(list)) return [];
  return list
    .map((s) => ({ start: offsetOf(s), text: String(s.text ?? s.line ?? s.words ?? '').trim(), raw: s }))
    .filter((s) => s.text);
}

export function stamp(seconds) {
  const whole = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

// The listing cuts each note's text short, so a whole-string match reports every note missing and
// the worker writes them all a second time. A prefix match is what the listing supports.
export function onServer(listing, line) {
  const notes = listing?.notes ?? listing?.results ?? listing;
  if (!Array.isArray(notes)) return false;
  return notes.some((note) => {
    const text = String(note?.text ?? note ?? '').trim();
    if (!text) return false;
    return line.startsWith(text.slice(0, Math.min(text.length, 40))) || text.startsWith(line.slice(0, 40));
  });
}

const NOTES_SCHEMA = {
  type: 'object',
  properties: {
    notes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          what: { type: 'string', description: 'What happened, in a few words. No offset in here.' },
          offset: { type: 'string', description: 'The segment offset as m:ss, copied from the segment.' },
        },
        required: ['what', 'offset'],
        additionalProperties: false,
      },
    },
  },
  required: ['notes'],
  additionalProperties: false,
};

async function findFindings(segments) {
  const client = new Anthropic();
  const listing = segments.map((s) => `[${stamp(s.start)}] ${s.text}`).join('\n');
  const request = {
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    output_config: { effort: 'high', format: { type: 'json_schema', schema: NOTES_SCHEMA } },
    system:
      'You read a tram desk voice memo, already transcribed into timed segments, and list the findings in it.\n\n' +
      FINDING_RULE +
      '\n\nOne finding per note. Put the offset of the segment the finding is in, copied from the segment it came from, ' +
      'in the offset field, and nothing but what happened in the what field. List the findings in the order they occur.',
    messages: [{ role: 'user', content: `The segments:\n\n${listing}` }],
  };

  let message;
  try {
    message = await client.beta.messages.create({
      ...request,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
  } catch (err) {
    log(`the server-side fallback was not accepted (${err.message}); asking again without it`);
    message = await client.messages.create(request);
  }

  if (message.stop_reason === 'refusal') {
    throw new Error(`the model declined to answer: ${message.stop_details?.category ?? 'no category'}`);
  }
  const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const parsed = message.parsed_output ?? JSON.parse(text);
  return parsed.notes ?? [];
}

async function main() {
  if (!JOB_URL) die('JOB2_URL is not set on this run');
  if (!CLIP) die('JOB2_CLIP is not set on this run');
  if (!process.env.ANTHROPIC_API_KEY) die('ANTHROPIC_API_KEY is not set on this run');

  tools = await listTools();
  log(`tools: ${tools.map((t) => t.name).join(', ')}`);
  for (const tool of tools) {
    log(`  ${tool.name} takes ${JSON.stringify(Object.keys(tool.inputSchema?.properties ?? {}))}`);
  }

  const transcribeTool = tools.find((t) => t.name === 'transcribe');
  const urlArg = argNameFor(transcribeTool, ['url', 'clip', 'audio', 'audio_url']);
  const transcribed = await callTool('transcribe', { [urlArg]: CLIP });
  const segments = segmentsOf(transcribed);
  log(`transcribed ${segments.length} segments; the result holds ${JSON.stringify(Object.keys(transcribed ?? {}))}`);
  log(`one segment as the job sends it: ${JSON.stringify(segments[0]?.raw)}`);
  if (!segments.length) die('the transcribe tool returned no segments', { transcribed });
  if (!token) {
    die('no step token came back from transcribe, and the next tools require one', {
      transcribe_result: transcribed,
    });
  }
  if (segments.every((s) => s.start === null)) {
    die('no segment carries an offset under a name this worker reads', { segment: segments[0]?.raw });
  }
  log(`offsets run from ${stamp(segments[0].start)} to ${stamp(segments[segments.length - 1].start)}`);

  const findings = await findFindings(segments);
  log(`found ${findings.length} findings`);
  if (!findings.length) die('no findings were found in the clip', { segments });

  const memoTool = tools.find((t) => t.name === 'memo_write');
  const textArg = argNameFor(memoTool, ['text', 'note', 'body', 'content']);
  const lines = findings.map((f) => `${String(f.what).trim().replace(/\s*@\d+:\d\d\s*$/, '')} @${f.offset}`);
  for (const line of lines) {
    await callTool('memo_write', { [textArg]: line });
    log(`wrote: ${line}`);
  }

  const searchTool = tools.find((t) => t.name === 'memo_search');
  const queryArg = argNameFor(searchTool, ['query', 'q', 'text']);
  const found = await callTool('memo_search', { [queryArg]: '' });
  const missing = lines.filter((line) => !onServer(found, line));
  log(`confirm: ${lines.length - missing.length} of ${lines.length} notes are on the server`);
  for (const line of missing) {
    log(`missing, writing again: ${line}`);
    await callTool('memo_write', { [textArg]: line });
  }
  const confirmed = missing.length ? await callTool('memo_search', { [queryArg]: '' }) : found;

  const submitTool = tools.find((t) => t.name === 'submit');
  const bodyArg = argNameFor(submitTool, ['result', 'notes', 'text', 'body', 'content']);
  const versionArg = argNameFor(submitTool, ['skillVersion', 'skill_version', 'version']);
  const result = await callTool('submit', { [bodyArg]: lines.join('\n'), [versionArg]: '1' });
  // The job answers a bad submit with an ordinary result, not an error, so the status decides.
  const status = String(result?.status ?? '').toLowerCase();
  const receipt = findReceipt(result);
  if (!receipt || status.includes('not accepted') || status.includes('reject')) {
    die(`submit did not accept the work: ${JSON.stringify(result)}`, { submitted: lines, segments: segments.map((s) => ({ start: s.start, text: s.text })) });
  }
  log(`submit accepted with status ${status || 'none given'}`);

  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        receipt,
        submitted: lines,
        result,
        segments: segments.map((s) => ({ start: s.start, text: s.text })),
        confirmed,
        where: 'github actions runner',
      },
      null,
      1,
    ),
  );
  log(`wrote ${OUT}`);
}

main().catch((err) => die(err.message, { rpc: err.rpc ?? null, toolError: err.toolError ?? null }));
