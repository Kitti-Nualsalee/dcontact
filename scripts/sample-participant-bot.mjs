#!/usr/bin/env node
// #1331 4e a sample outside bot and order service for trying BOT and API steps on dev and Solo.
//
//   SAMPLE_BOT_SECRET=<endpoint secret from Console> node scripts/sample-participant-bot.mjs
//
// It speaks `dc.participant.v1` (docs/virtual-agent-knowledge.md §4) at POST / (or /bot) and answers the API
// step at GET /orders/<id>. Every request must carry a valid `X-DContact-Signature` made with the
// endpoint's secret; anything else gets 401. No dependencies, state in memory only.
//
// What the customer types decides the turn (English words here, the Thai ones in WORDS below):
//   "agent"          → handoff with a summary of the talk
//   "slow"           → 202, then the reply goes to replyUrl a few seconds later
//   "silent"         → no answer at all (the flow's turn timeout decides)
//   "bye"            → resolved
//   a number         → the order's status, continue; orderId goes out with the reply that ends the session
//                      (GET /orders/000 is 404)
//   anything else    → asks again with quick replies
//
// A voice session (#1365, channel VOICE) gets 202 at `start`: the bot talks on the SIP call D-Contact places to it, then
// sends one final reply to replyUrl after SAMPLE_BOT_VOICE_MS. The BOT node's input `scenario` picks the reply:
//   "resolved" (default) → resolved with outputs; "handoff" → handoff with a summary; "none" → nothing at all
// The names of the inputs it got (never their values) are logged, so a trial can check what left D-Contact.
//
// Env: SAMPLE_BOT_SECRET (required), SAMPLE_BOT_HOST (default 0.0.0.0), SAMPLE_BOT_PORT (default 8895),
// SAMPLE_BOT_LATE_MS (default 3000), SAMPLE_BOT_VOICE_MS (default 8000).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const secret = process.env.SAMPLE_BOT_SECRET ?? '';
const host = process.env.SAMPLE_BOT_HOST ?? '0.0.0.0';
const port = Number(process.env.SAMPLE_BOT_PORT ?? 8895);
const lateMs = Number(process.env.SAMPLE_BOT_LATE_MS ?? 3000);
const voiceMs = Number(process.env.SAMPLE_BOT_VOICE_MS ?? 8000);
const toleranceSec = 300;
const maxBody = 64 * 1024;

if (!secret) {
  console.error(JSON.stringify({ event: 'sample_bot.no_secret' }));
  process.exit(1);
}

const TEXT = {
  greeting: 'สวัสดีค่ะ บอตตัวอย่างพร้อมช่วยค่ะ พิมพ์เลขคำสั่งซื้อ หรือเลือกด้านล่าง', // allow-thai: sample bot reply
  options: ['คุยกับเจ้าหน้าที่', 'ตอบช้า', 'จบ'], // allow-thai: sample bot quick replies
  order: (id) => `คำสั่งซื้อ ${id} จัดส่งแล้ว คาดว่าถึงภายใน 2 วันค่ะ`, // allow-thai: sample bot reply
  late: 'ขอโทษที่ให้รอค่ะ คำตอบนี้มาทาง replyUrl', // allow-thai: sample bot reply
  again: 'บอตตัวอย่างยังไม่เข้าใจค่ะ ลองพิมพ์เลขคำสั่งซื้อ', // allow-thai: sample bot reply
  handoff: 'กำลังส่งต่อให้เจ้าหน้าที่ค่ะ', // allow-thai: sample bot reply
  bye: 'ขอบคุณที่ใช้บริการค่ะ', // allow-thai: sample bot reply
};
const WORDS = {
  agent: /agent|เจ้าหน้าที่/i, // allow-thai: customer keywords
  slow: /slow|ช้า/i, // allow-thai: customer keywords
  silent: /silent|เงียบ/i, // allow-thai: customer keywords
  bye: /^\s*(bye|จบ)\s*$/i, // allow-thai: customer keywords
};

/** sessionId → what was said, for the handoff summary; replies by `${sessionId}:${turn}` for retries */
const sessions = new Map();
/** sessionId → outputs gathered so far: the flow reads outputs only from the reply that ends the session */
const gathered = new Map();
const replies = new Map();

function sign(timestamp, method, path, body) {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${method}.${path}.${body}`)
    .digest('hex');
}

function verified(header, method, path, body) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSec) return false;
  const expected = Buffer.from(sign(timestamp, method, path, body), 'hex');
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

function send(res, status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ event: `sample_bot.${event}`, ...fields }));
}

function said(sessionId, who, text) {
  const lines = sessions.get(sessionId) ?? [];
  lines.push(`${who}: ${text}`);
  sessions.set(sessionId, lines.slice(-20));
}

/** The reply to one turn; undefined = say nothing, 'late' = 202 and answer at replyUrl. */
function answer(request) {
  const base = { sessionId: request.sessionId, turn: request.turn };
  if (request.event === 'start') {
    const topic = request.inputs?.topic ? ` (${request.inputs.topic})` : '';
    return {
      ...base,
      status: 'continue',
      messages: [{ type: 'quickReplies', text: TEXT.greeting + topic, options: TEXT.options }],
    };
  }
  const text = request.message?.text ?? '';
  said(request.sessionId, 'customer', text);
  if (WORDS.silent.test(text)) return undefined;
  if (WORDS.slow.test(text)) return 'late';
  const outputs = (more) => {
    const all = { ...gathered.get(request.sessionId), ...more };
    gathered.set(request.sessionId, all);
    return all;
  };
  if (WORDS.agent.test(text)) {
    const summary = (sessions.get(request.sessionId) ?? []).join('\n').slice(-1900);
    return {
      ...base,
      status: 'handoff',
      messages: [{ type: 'text', text: TEXT.handoff }],
      outputs: outputs({ intent: 'agent' }),
      handoff: { reason: 'customer_request', summary },
    };
  }
  if (WORDS.bye.test(text)) {
    return {
      ...base,
      status: 'resolved',
      messages: [{ type: 'text', text: TEXT.bye }],
      outputs: outputs({ intent: 'bye' }),
    };
  }
  const order = /\d{3,12}/.exec(text);
  if (order) {
    return {
      ...base,
      status: 'continue',
      messages: [{ type: 'text', text: TEXT.order(order[0]) }],
      outputs: outputs({ orderId: order[0], intent: 'order' }),
    };
  }
  return {
    ...base,
    status: 'continue',
    messages: [{ type: 'quickReplies', text: TEXT.again, options: TEXT.options }],
  };
}

async function replyLate(
  request,
  reply = {
    sessionId: request.sessionId,
    turn: request.turn,
    status: 'continue',
    messages: [{ type: 'text', text: TEXT.late }],
  },
  delayMs = lateMs,
) {
  await new Promise((done) => setTimeout(done, delayMs));
  replies.set(`${request.sessionId}:${request.turn}`, reply);
  const url = new URL(request.replyUrl);
  const body = JSON.stringify(reply);
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dcontact-signature': `t=${timestamp},v1=${sign(timestamp, 'POST', url.pathname, body)}`,
      },
      body,
    });
    log('late_reply', {
      turn: request.turn,
      status: res.status,
      code: (await res.json().catch(() => ({}))).code,
    });
  } catch (error) {
    log('late_reply_failed', { turn: request.turn, error: String(error?.cause?.code ?? error) });
  }
}

function onBot(request, res) {
  if (request?.protocol !== 'dc.participant.v1' || typeof request.sessionId !== 'string') {
    return send(res, 400, { code: 'BAD_REQUEST' });
  }
  log('turn', { kind: request.event, turn: request.turn, channel: request.channel });
  if (request.channel === 'VOICE' && request.event === 'start') return onVoice(request, res);
  if (request.event === 'end') {
    sessions.delete(request.sessionId);
    gathered.delete(request.sessionId);
    return send(res, 200, {
      sessionId: request.sessionId,
      turn: request.turn,
      status: 'resolved',
      messages: [],
    });
  }
  const key = `${request.sessionId}:${request.turn}`;
  if (replies.has(key)) return send(res, 200, replies.get(key));
  const reply = answer(request);
  if (reply === undefined) return; // never answered: the flow times out and the socket is dropped by the caller
  if (reply === 'late') {
    if (!request.replyUrl)
      return send(res, 200, { ...answer({ ...request, message: { text: '' } }) });
    send(res, 202);
    void replyLate(request);
    return;
  }
  replies.set(key, reply);
  if (replies.size > 5000) replies.delete(replies.keys().next().value);
  said(request.sessionId, 'bot', reply.messages.map((m) => m.text).join(' '));
  send(res, 200, reply);
}

/** a voice session: 202 now, the one final reply after the talk on the SIP call */
function onVoice(request, res) {
  const scenario = String(request.inputs?.scenario ?? 'resolved');
  log('voice_start', {
    sessionId: request.sessionId,
    scenario,
    inputs: Object.keys(request.inputs ?? {}).sort(),
    fields: Object.keys(request).sort(),
    replyUrl: Boolean(request.replyUrl),
  });
  if (!request.replyUrl) return send(res, 400, { code: 'NO_REPLY_URL' });
  send(res, 202);
  if (scenario === 'none') return;
  const base = { sessionId: request.sessionId, turn: request.turn, messages: [] };
  const reply =
    scenario === 'handoff'
      ? {
          ...base,
          status: 'handoff',
          outputs: { intent: 'agent' },
          handoff: {
            reason: 'customer_request',
            summary: 'Voice bot: the caller asked for an agent',
          },
        }
      : { ...base, status: 'resolved', outputs: { intent: 'done' } };
  void replyLate(request, reply, voiceMs);
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://sample-bot');
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= maxBody) chunks.push(chunk);
  });
  req.on('end', () => {
    if (size > maxBody) return send(res, 413, { code: 'TOO_LARGE' });
    const body = Buffer.concat(chunks).toString('utf8');
    const method = req.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
    if (
      !verified(req.headers['x-dcontact-signature'], method, `${url.pathname}${url.search}`, body)
    ) {
      log('unauthorized', { path: url.pathname });
      return send(res, 401, { code: 'UNAUTHORIZED' });
    }
    const order = /^\/orders\/([A-Za-z0-9-]{1,40})$/.exec(url.pathname);
    if (method === 'GET' && order) {
      log('order', { found: !/^0+$/.test(order[1]) });
      if (/^0+$/.test(order[1])) return send(res, 404, { code: 'NOT_FOUND' });
      return send(res, 200, { order: { id: order[1], status: 'SHIPPED', etaDays: 2 } });
    }
    if (method === 'POST' && (url.pathname === '/' || url.pathname === '/bot')) {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return send(res, 400, { code: 'BAD_JSON' });
      }
      return onBot(parsed, res);
    }
    send(res, 404, { code: 'NOT_FOUND' });
  });
}).listen(port, host, () => log('listening', { port }));
