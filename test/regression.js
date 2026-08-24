'use strict';

// Regression tests for failure modes that once froze or silently broke the
// plugin: unbounded requests, API-version poisoning, startup wait, cache
// expiry behaviour, state normalization and SSE reconnect.
const http = require('http');
const path = require('path');
const {spawn} = require('child_process');
const {OpenHAB} = require(path.join(__dirname, '..', 'util', 'OpenHAB'));
const {Cache} = require(path.join(__dirname, '..', 'util', 'Cache'));

const quiet = Object.assign(() => {}, {info: () => {}, debug: () => {}, warn: () => {}, error: () => {}});

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
}

async function testCleanState() {
  const oh = new OpenHAB({host: 'http://127.0.0.1', port: 1}, quiet);
  const cases = [
    ['-5.5 °C', '-5.5'],
    ['23.5 °C', '23.5'],
    ['7E+1', '70'],
    ['-7E+1', '-70'],
    ['NULL', 'NULL'],
    ['UNDEF', 'UNDEF'],
    ['ON', 'ON'],
  ];
  for (const [input, expected] of cases) {
    const got = oh._cleanOpenHABState(input);
    check(`_cleanOpenHABState(${JSON.stringify(input)}) === ${JSON.stringify(expected)}`, got === expected, `got ${JSON.stringify(got)}`);
  }
}

async function testCacheEviction() {
  const cache = new Cache(quiet, 50); // 50ms TTL, no sweep interval
  let expiredEvents = 0;
  cache.on('expired', () => expiredEvents++);
  cache.set('k', 'v');
  check('cache returns fresh value', cache.get('k') === 'v');
  await new Promise(r => setTimeout(r, 80));
  check('expired entry returns null (not stale value)', cache.get('k') === null);
  check('one expired event emitted', expiredEvents === 1, `${expiredEvents}`);
  cache.get('k');
  cache.get('k');
  check('further reads emit no more expired events', expiredEvents === 1, `${expiredEvents}`);
}

async function testBoundedRequests() {
  // A server that accepts connections but never responds. These requests must
  // terminate rather than hang forever, and must not block the event loop.
  //
  // On an idle machine both calls land within a few ms of the configured 10s
  // timeout. The ceiling below is generous only to absorb scheduling delay on
  // loaded CI runners -- it is not a claim that the timeout is soft.
  const CEILING = 60000;
  const blackhole = http.createServer(() => {});
  await new Promise(r => blackhole.listen(18095, '127.0.0.1', r));
  const oh = new OpenHAB({host: 'http://127.0.0.1', port: 18095}, quiet);

  let ticks = 0, maxGap = 0, lastTick = Date.now();
  const iv = setInterval(() => {
    const now = Date.now();
    maxGap = Math.max(maxGap, now - lastTick);
    lastTick = now;
    ticks++;
  }, 50);

  let t = Date.now();
  const online = await oh.isOnline();
  let elapsed = Date.now() - t;
  check('isOnline terminates on black-hole server', online === false && elapsed < CEILING, `false in ${elapsed} ms`);

  t = Date.now();
  const err = await oh.syncItemTypes().then(() => null, e => e);
  const elapsed2 = Date.now() - t;
  check('syncItemTypes rejects instead of hanging', err instanceof Error && elapsed2 < CEILING, `in ${elapsed2} ms`);

  clearInterval(iv);
  const total = elapsed + elapsed2;
  // The regression being guarded is the old synchronous client, which blocked
  // the event loop for the *entire* request. Asserting on the longest single
  // stall (rather than total tick count) keeps this meaningful without turning
  // ordinary CI scheduling jitter into a failure.
  check(
    'event loop was never blocked for the duration of a request',
    maxGap < Math.max(2000, total * 0.5),
    `longest stall ${maxGap} ms across ${total} ms of waiting (${ticks} ticks)`
  );

  blackhole.close();
}

async function testTopicPoisoning() {
  // Version endpoint fails first, then recovers; a failure must not be memoized
  let mode = 'fail';
  const srv = http.createServer((req, res) => {
    if (mode === 'fail') { res.writeHead(500); return res.end('boom'); }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({version: '5'}));
  });
  await new Promise(r => srv.listen(18096, '127.0.0.1', r));
  const oh = new OpenHAB({host: 'http://127.0.0.1', port: 18096}, quiet);

  const t1 = await oh.getItemsTopic();
  check('failed version lookup falls back to modern topic', t1 === 'openhab/items/*', JSON.stringify(t1));
  check('failure is NOT memoized', typeof oh._apiVersion === 'undefined', `_apiVersion=${String(oh._apiVersion)}`);

  mode = 'ok';
  const t2 = await oh.getItemsTopic();
  check('recovers and memoizes on next call', t2 === 'openhab/items/*' && oh._apiVersion === 5, `_apiVersion=${oh._apiVersion}`);

  const oh2 = new OpenHAB({host: 'http://127.0.0.1', port: 18096}, quiet);
  oh2._apiVersion = 3;
  check('openHAB 2/3.0 still gets legacy topic', (await oh2.getItemsTopic()) === 'smarthome/items/');
  srv.close();
}

async function testStartupGiveUp() {
  // Dead host + startupConnectRetries 1: _start must give up, log an error and
  // register nothing, without throwing
  const EventEmitter = require('events');
  const hap = require('@homebridge/hap-nodejs');
  class FakeAPI extends EventEmitter {
    constructor() { super(); this.hap = hap; this.platformAccessory = hap.Accessory; this.registered = []; }
    registerPlatform(n, c) { this.ctor = c; }
    registerPlatformAccessories(p, n, a) { this.registered.push(...a); }
    unregisterPlatformAccessories() {}
  }
  const api = new FakeAPI();
  require(path.join(__dirname, '..', 'index.js'))(api);
  const errors = [];
  const log = Object.assign(() => {}, {info: () => {}, debug: () => {}, warn: () => {}, error: m => errors.push(m)});
  const cfg = {host: 'http://127.0.0.1', port: 18099, startupConnectRetries: '1', startupDelay: '0', accessories: []};
  const platform = new api.ctor(log, cfg, api);
  const t = Date.now();
  await platform._start();
  check('startup gives up after configured retries', errors.some(e => e.includes('giving up')), errors[0]);
  check('gives up in bounded time', Date.now() - t < 15000, `${Date.now() - t} ms`);
  check('no accessories registered after give-up', api.registered.length === 0);
}

async function testReconnect() {
  // Kill the mock mid-stream and restart it: pushes must resume
  const mockPath = path.join(__dirname, 'openhab-mock.js');
  const env = {...process.env, PORT: '18081'};
  delete env.REQUIRE_AUTH;
  const startMock = () => {
    const p = spawn(process.execPath, [mockPath], {env, stdio: 'ignore'});
    return p;
  };
  let mock = startMock();
  await new Promise(r => setTimeout(r, 800));

  const received = [];
  const oh = new OpenHAB({host: 'http://127.0.0.1', port: 18081}, quiet);
  oh.subscribe('HumItem', v => received.push(v));
  oh._apiVersion = 5;
  await oh.startSubscription();
  await new Promise(r => setTimeout(r, 500));

  await fetch('http://127.0.0.1:18081/__push?item=HumItem&value=55');
  await new Promise(r => setTimeout(r, 500));
  check('push received before restart', received.includes('55'), JSON.stringify(received));

  mock.kill('SIGKILL');
  await new Promise(r => setTimeout(r, 1500));
  mock = startMock();
  await new Promise(r => setTimeout(r, 2500));

  await fetch('http://127.0.0.1:18081/__push?item=HumItem&value=77').catch(() => {});
  await new Promise(r => setTimeout(r, 1000));
  check('push received after mock restart (auto-reconnect)', received.includes('77'), JSON.stringify(received));

  oh._eventSource.close();
  mock.kill('SIGKILL');
}

(async () => {
  await testCleanState();
  await testCacheEviction();
  await testBoundedRequests();
  await testTopicPoisoning();
  await testStartupGiveUp();
  await testReconnect();
  console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
  process.exit(failures ? 1 : 0);
})().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
