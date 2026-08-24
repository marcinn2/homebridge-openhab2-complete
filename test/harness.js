'use strict';

// End-to-end smoke test: drives the real plugin against the mock openHAB
// (started by run.js) using the same HAP implementation Homebridge 2.x ships.
// Exercises accessory creation, characteristic get/set and SSE pushes.
const path = require('path');
const EventEmitter = require('events');
const hap = require('@homebridge/hap-nodejs');

const PORT = Number(process.env.PORT || 18080);
const EXPECTED_ACCESSORIES = 10;

const errors = [];
const warns = [];
function mkLog() {
  const log = (...a) => console.log('[log]', ...a);
  log.info = (...a) => console.log('[info]', ...a);
  log.warn = (...a) => { warns.push(a.join(' ')); };
  log.error = (...a) => { errors.push(a.join(' ')); console.log('[ERROR]', ...a); };
  log.debug = () => {};
  return log;
}

class FakeAPI extends EventEmitter {
  constructor() {
    super();
    this.hap = hap;
    this.platformAccessory = hap.Accessory;
    this.registered = [];
    this.unregistered = [];
  }
  registerPlatform(name, ctor) { this.platformCtor = ctor; }
  registerPlatformAccessories(p, n, accs) { this.registered.push(...accs); }
  unregisterPlatformAccessories(p, n, accs) { this.unregistered.push(...accs); }
}

const api = new FakeAPI();
require(path.join(__dirname, '..', 'index.js'))(api);

const config = {
  platform: 'openHAB2-Complete',
  host: 'http://127.0.0.1',
  port: PORT,
  username: process.env.REQUIRE_AUTH ? 'oh' : undefined,
  password: process.env.REQUIRE_AUTH ? 'secret' : undefined,
  startupDelay: '0',
  accessories: [
    { type: 'temp', name: 'Living Temp', currentTempItem: 'TempItem', batteryItem: 'BatteryItem', batteryItemChargingState: 'ChargingItem' },
    { type: 'humidity', name: 'Living Hum', item: 'HumItem' },
    { type: 'switch', name: 'Kitchen Switch', item: 'SwitchItem' },
    { type: 'light', name: 'Kitchen Light', item: 'LightItem', brightnessItem: 'DimmerItem' },
    { type: 'contact', name: 'Front Door', item: 'ContactItem' },
    { type: 'windowcovering', name: 'Blind', item: 'BlindItem' },
    { type: 'lux', name: 'Lux', item: 'ExpItem' },
    { type: 'heatercooler', name: 'HC Unit', item: 'SwitchItem', currentTempItem: 'TempItem', heatingItem: 'HeatingItem', coolingItem: 'CoolingItem' },
    { type: 'humidifier', name: 'HD Unit', item: 'SwitchItem', currentHumidityItem: 'HumItem', humidifierItem: 'HumidifierItem', dehumidifierItem: 'DehumidifierItem' },
    {
      type: 'group', name: 'Bedroom Group', model: 'Test Group', batteryItem: 'BatteryItem',
      items: [
        { type: 'switch', name: 'Bedroom Switch', item: 'SwitchItem' },
        { type: 'humidity', name: 'Bedroom Hum', item: 'HumItem' },
      ],
    },
    { type: 'switch', name: 'Bad Accessory', item: 'DoesNotExist' },
  ],
};

const log = mkLog();
new api.platformCtor(log, config, api);
api.emit('didFinishLaunching');

// Startup is asynchronous now, wait for the expected accessories to register
const startedAt = Date.now();
(function waitForStartup() {
  if (api.registered.length >= EXPECTED_ACCESSORIES) return runChecks();
  if (Date.now() - startedAt > 30000) {
    console.log(`FATAL: only ${api.registered.length}/${EXPECTED_ACCESSORIES} accessories registered after 30s`);
    report(1);
    return;
  }
  setTimeout(waitForStartup, 200);
})();

function runChecks() {
  console.log('\n=== registered accessories:', api.registered.length);
  for (const acc of api.registered) {
    const svcs = acc.services.map(s => `${s.constructor.name}${s.subtype ? '/' + s.subtype.slice(0, 6) : ''}`);
    console.log(` - ${acc.displayName}: ${svcs.join(', ')}`);
  }

  // Collect every gettable characteristic *before* emitting: cached values call
  // back synchronously, so counting while emitting would finish after the first one
  const gettable = [];
  for (const acc of api.registered) {
    for (const svc of acc.services) {
      for (const c of svc.characteristics) {
        if (c.listenerCount('get') === 0) continue;
        gettable.push([acc, svc, c]);
      }
    }
  }

  const results = [];
  let pending = gettable.length;
  let done = false;
  const finish = () => { if (!done) { done = true; getChecksDone(results, gettable.length); } };
  if (pending === 0) return finish();

  // Guard against a handler that never calls back at all
  const timer = setTimeout(() => {
    errors.push(`${pending} characteristic get handler(s) never called back`);
    finish();
  }, 20000);

  for (const [acc, svc, c] of gettable) {
    c.emit('get', (err, val) => {
      results.push(`${acc.displayName}/${svc.constructor.name}/${c.displayName} = ${err ? 'ERR ' + err.message : JSON.stringify(val)}`);
      if (--pending === 0) { clearTimeout(timer); finish(); }
    });
  }
}

function getChecksDone(results, expectedCount) {
  console.log(`\n=== characteristic GET results (${results.length}/${expectedCount} responded)`);
  results.sort().forEach(r => console.log(' ', r));

  if (results.length !== expectedCount) {
    errors.push(`only ${results.length} of ${expectedCount} get handlers responded`);
  }
  const errored = results.filter(r => r.includes('= ERR '));
  if (errored.length) errors.push(`get handlers returned errors: ${errored.join('; ')}`);

  // The heatingCooling branch does two sequential async reads; both items are OFF
  // in the mock, so the combined state must resolve to IDLE (1)
  const hcState = results.find(r => r.startsWith('HC Unit/') && r.includes('Current Heater'));
  if (!hcState) {
    errors.push('HeaterCooler current-state characteristic never reported (heatingCooling path not covered)');
  } else if (!hcState.endsWith('= 1')) {
    errors.push(`heatingCooling state expected IDLE (1), got: ${hcState}`);
  }

  // Same two-read branch for humidify/dehumidify: humidifier ON + dehumidifier OFF
  // must resolve to HUMIDIFYING (2)
  const hdState = results.find(r => r.startsWith('HD Unit/') && r.includes('Current Humidifier'));
  if (!hdState) {
    errors.push('HumidifierDehumidifier current-state characteristic never reported (humidifyDehumidify path not covered)');
  } else if (!hdState.endsWith('= 2')) {
    errors.push(`humidifyDehumidify state expected HUMIDIFYING (2), got: ${hdState}`);
  }

  const target = api.registered
    .flatMap(a => a.services.flatMap(s => s.characteristics.map(c => [a, s, c])))
    .find(([a, s, c]) => c.displayName === 'On' && c.listenerCount('set') > 0);
  if (!target) { errors.push('no settable On characteristic found'); return report(); }
  target[2].emit('set', true, err => {
    console.log('\n=== SET On=true ->', err ? 'ERR ' + err.message : 'ok');
    if (err) errors.push(`SET failed: ${err.message}`);
    const auth = process.env.REQUIRE_AUTH ? { headers: { Authorization: 'Basic ' + Buffer.from('oh:secret').toString('base64') } } : {};
    fetch(`http://127.0.0.1:${PORT}/__push?item=HumItem&value=61`, auth)
      .then(r => r.text()).then(t => console.log('=== SSE push:', t))
      .then(() => new Promise(r => setTimeout(r, 800)))
      .then(() => {
        const hum = api.registered
          .flatMap(a => a.services.flatMap(s => s.characteristics))
          .filter(c => c.displayName === 'Current Relative Humidity')
          .map(c => c.value);
        console.log('=== humidity characteristic values after push:', JSON.stringify(hum), '(expect 61)');
        if (!hum.length || hum.some(v => v !== 61)) errors.push(`SSE push did not propagate: ${JSON.stringify(hum)}`);
        report();
      });
  });
}

function report(forcedCode) {
  console.log('\n=== errors:', errors.length);
  errors.forEach(e => console.log('  !', e));
  console.log('=== warns:', warns.length);
  warns.forEach(w => console.log('  ?', w));
  process.exit(forcedCode !== undefined ? forcedCode : (errors.length ? 1 : 0));
}
