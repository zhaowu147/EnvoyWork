import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { MESH_WAIT_MS, MESH_WAIT_PREFERENCE } from '../core/mesh.mjs';

const indexChanges = path => path === '/v6/changes' || path === '/v11/changes';

function longMeshWait(req, body) {
  const prefer = req.headersDistinct.prefer;
  if (req.method !== 'POST' || !indexChanges(req.url) ||
      prefer?.length !== 1 || prefer[0] !== MESH_WAIT_PREFERENCE) return false;
  try {
    const { lane, wait } = JSON.parse(body);
    return lane === 'withdraw' && typeof wait?.epoch === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(wait.epoch)
      && Number.isSafeInteger(wait.state) && wait.state >= 0;
  } catch {
    return false;
  }
}

// Local integration fixture only. Buffer one bounded request per connection
// to count even offline submissions. Preserve original bytes on both legs.
function mcpTool(body) {
  try {
    const call = JSON.parse(body.toString('utf8'));
    if (call?.method === 'tools/call') return call.params;
  } catch {
    return undefined;
  }
}

export async function openRelay(t, { privateText } = {}) {
  let port;
  let offline = false;
  let pauseChanges = false;
  const counts = {
    searches: 0, reads: 0, changes: 0, entries: 0, waiting: 0, wakes: 0,
    meshSearches: 0, meshChanges: 0, portableChanges: 0, portableWaiting: 0,
  };
  const mail = { reserve: 0, put: 0, pull: 0, ack: 0, discard: 0, status: 0, leaks: 0 };
  let loseReceipt = false;
  let lastPacket;
  let drop;
  let forwarded = 0;
  const hashes = [];

  async function relay(req, res) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 256 * 1024) return res.destroy();
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const httpSubmit = req.method === 'POST' && req.url === '/v1/submit';
    const call = req.url === '/mcp' ? mcpTool(body) : undefined;
    const tool = call?.name;
    const input = req.url === '/v5/mail' ? JSON.parse(body) : tool === 'mail' ? call.arguments : null;
    const action = input?.action ?? input?.body?.action;
    if (privateText && body.includes(privateText)) mail.leaks++;
    if (action && Object.hasOwn(mail, action)) mail[action]++;
    if (action === 'put') {
      const { at, box, mid, enc, ct } = input.packet;
      lastPacket = createHash('sha256').update(JSON.stringify([at, box, mid, enc, ct])).digest('hex');
    }
    const submit = httpSubmit || tool === 'submit';
    if (req.url === '/v1/search' || tool === 'search') counts.searches++;
    if (req.url === '/v6/search' || tool === 'meshSearch') counts.meshSearches++;
    if (req.url === '/v6/changes') counts.meshChanges++;
    if (req.url === '/v11/changes') counts.portableChanges++;
    if (req.url === '/v1/read' || tool === 'read') counts.reads++;
    if (req.method === 'GET') counts.entries++;
    if (req.url === '/v3/changes') {
      counts.changes++;
      if (pauseChanges) return res.destroy();
      const change = JSON.parse(body);
      if (change.lane === 'withdraw' && change.wait && !offline && port) {
        counts.waiting++;
        const started = performance.now();
        res.once('close', () => {
          counts.waiting--;
          if (res.writableFinished && res.statusCode === 200 && performance.now() - started < 3_000) {
            counts.wakes++;
          }
        });
      }
    }
    if (submit) hashes.push(createHash('sha256').update(body).digest('hex'));
    if (offline || !port) return res.destroy();

    const fault = httpSubmit && drop;
    const lost = action === 'put' && loseReceipt;
    if (lost) loseReceipt = false;
    if (fault) drop = undefined;
    if (fault?.mode === 'before') {
      offline = true;
      fault.interrupt?.();
      return res.destroy();
    }

    const upstream = request({
      hostname: '127.0.0.1', port, agent: false,
      path: req.url, method: req.method, headers: req.headers,
    }, response => {
      response.on('error', () => res.destroy());
      if ((lost || fault?.mode === 'after') && response.statusCode === 200) {
        if (!lost) {
          offline = true;
          fault.interrupt?.();
        }
        response.resume();
        return res.destroy();
      }
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    let timeout = indexChanges(req.url) ? 8_000 : 5_000;
    if (longMeshWait(req, body)) {
      if (req.url === '/v11/changes') {
        counts.portableWaiting++;
        res.once('close', () => { counts.portableWaiting--; });
      }
      timeout = MESH_WAIT_MS + 2_000;
      res.setTimeout(timeout + 1_000);
    }
    upstream.setTimeout(timeout, () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    if (submit) forwarded++;
    upstream.end(body);
  }

  const server = createServer((req, res) => {
    relay(req, res).catch(() => res.destroy());
  });
  server.maxConnections = 16;
  server.setTimeout(9_000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    url,
    routeTo(serverUrl) {
      const target = new URL(serverUrl);
      if (target.origin === url || Number(target.port) < 1024 ||
          !['http://127.0.0.1:' + target.port, 'http://127.0.0.1:' + target.port + '/'].includes(serverUrl)) {
        throw new TypeError('Expected a local temporary server origin');
      }
      port = Number(target.port);
    },
    dropNextSubmit(mode, interrupt) {
      if (mode !== 'before' && mode !== 'after') throw new TypeError('Invalid fault');
      drop = { mode, interrupt };
    },
    dropNextReceipt() {
      loseReceipt = true;
    },
    mail() {
      return { ...mail, lastPacket };
    },
    offline(value) {
      if (typeof value !== 'boolean') throw new TypeError('Expected boolean');
      offline = value;
    },
    pauseChanges(value) {
      if (typeof value !== 'boolean') throw new TypeError('Expected boolean');
      pauseChanges = value;
    },
    report() {
      return { ...counts, attempts: hashes.length, forwarded, hashes: [...hashes] };
    },
  };
}
