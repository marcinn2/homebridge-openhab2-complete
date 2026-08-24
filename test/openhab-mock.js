'use strict';

// Minimal openHAB REST + SSE mock. Runs as its own process, so the plugin under
// test talks to it over real HTTP. Test hooks: /__push streams an SSE state
// change to all clients, /__log returns every request seen.
// Env: PORT (default 18080), REQUIRE_AUTH=1 enforces basic auth oh:secret.
const http = require('http');

const items = [
  { name: 'TempItem', type: 'Number:Temperature', state: '-5.5 °C', editable: true },
  { name: 'HumItem', type: 'Number', state: '48', editable: true },
  { name: 'SwitchItem', type: 'Switch', state: 'OFF', editable: true },
  { name: 'DimmerItem', type: 'Dimmer', state: '42', editable: true },
  { name: 'ContactItem', type: 'Contact', state: 'CLOSED', editable: true },
  { name: 'BatteryItem', type: 'Number', state: '87', editable: true },
  { name: 'ChargingItem', type: 'Switch', state: 'ON', editable: true },
  { name: 'BlindItem', type: 'Rollershutter', state: '30', editable: true },
  { name: 'LightItem', type: 'Switch', state: 'ON', editable: true },
  { name: 'ExpItem', type: 'Number', state: '7E+1', editable: true },
  { name: 'HeatingItem', type: 'Switch', state: 'OFF', editable: true },
  { name: 'CoolingItem', type: 'Switch', state: 'OFF', editable: true },
  { name: 'HumidifierItem', type: 'Switch', state: 'ON', editable: true },
  { name: 'DehumidifierItem', type: 'Switch', state: 'OFF', editable: true },
];
const byName = Object.fromEntries(items.map(i => [i.name, i]));
const sseClients = [];
const log = [];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (process.env.REQUIRE_AUTH && !url.pathname.startsWith('/__')) {
    const want = 'Basic ' + Buffer.from('oh:secret').toString('base64');
    if (req.headers.authorization !== want) {
      console.log('401 for', req.method, req.url, '(auth:', req.headers.authorization, ')');
      res.writeHead(401, { 'WWW-Authenticate': 'Basic' });
      return res.end('unauthorized');
    }
  }
  log.push(`${req.method} ${url.pathname}${url.search} auth=${req.headers.authorization ? 'yes' : 'no'}`);

  if (url.pathname === '/rest/' || url.pathname === '/rest') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ version: '5', locale: 'en' }));
  }
  if (url.pathname === '/rest/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    sseClients.push(res);
    req.on('close', () => {
      const i = sseClients.indexOf(res);
      if (i >= 0) sseClients.splice(i, 1);
    });
    return;
  }
  if (url.pathname === '/rest/items') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(items));
  }
  const m = url.pathname.match(/^\/rest\/items\/([^/]+)(\/state)?$/);
  if (m) {
    const item = byName[m[1]];
    if (!item) { res.writeHead(404); return res.end('not found'); }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(item.state);
    }
    let body = '';
    req.on('data', c => (body += c));
    return req.on('end', () => {
      log.push(`  -> ${req.method} ${item.name} = ${JSON.stringify(body)}`);
      item.state = body;
      res.writeHead(200);
      res.end();
    });
  }
  if (url.pathname === '/__log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(log));
  }
  if (url.pathname === '/__push') {
    const item = url.searchParams.get('item');
    const value = url.searchParams.get('value');
    const payload = JSON.stringify({
      topic: `openhab/items/${item}/statechanged`,
      payload: JSON.stringify({ type: 'Decimal', value, oldValue: '0' }),
      type: 'ItemStateChangedEvent',
    });
    sseClients.forEach(c => c.write(`data: ${payload}\n\n`));
    res.writeHead(200);
    return res.end(`pushed to ${sseClients.length} client(s)`);
  }
  res.writeHead(404);
  res.end();
});

server.on('error', (e) => {
  // Never fail silently: a leftover mock holding the port would otherwise let
  // the test talk to a stale server that is about to be killed.
  console.error(`mock openHAB failed to listen: ${e.code} ${e.message}`);
  process.exit(1);
});

server.listen(Number(process.env.PORT || 18080), '127.0.0.1', () => {
  console.log(`mock openHAB on ${server.address().port}`);
});
