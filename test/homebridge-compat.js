'use strict';

// Homebridge compatibility test. Unlike harness.js — which uses HAP directly —
// this drives the plugin with the *real* Homebridge PlatformAccessory class and
// the HAP build that the installed Homebridge version bundles, so breaking
// changes in either are caught. Homebridge 2.2 is the supported minimum.
const path = require('path');
const fs = require('fs');
const EventEmitter = require('events');

const PORT = Number(process.env.PORT || 18080);
const MIN_HOMEBRIDGE_MAJOR = 2;
const MIN_HOMEBRIDGE_MINOR = 2;

let homebridgePkg;
try {
  homebridgePkg = JSON.parse(fs.readFileSync(require.resolve('homebridge/package.json'), 'utf8'));
} catch (e) {
  // homebridge's package.json is not exported, resolve it from the module path
  try {
    const dir = path.dirname(require.resolve('homebridge'));
    homebridgePkg = JSON.parse(fs.readFileSync(path.join(dir, '..', 'package.json'), 'utf8'));
  } catch (e2) {
    console.log('SKIP: homebridge is not installed, cannot run the compatibility test');
    process.exit(0);
  }
}

const hbVersion = homebridgePkg.version;
const [hbMajor, hbMinor] = hbVersion.split('.').map(Number);
console.log(`Testing against Homebridge ${hbVersion}`);

const homebridgeDir = path.dirname(require.resolve('homebridge'));
const {PlatformAccessory} = require(path.join(homebridgeDir, 'platformAccessory.js'));
// Deliberately NOT require('homebridge'): the package entry re-exports Matter
// symbols, and @matter/main pulls @matter/nodejs as an *optional* dependency
// that npm may legitimately skip (it does on some CI runners). Loading the
// narrow dist/api.js avoids that, and the literal fallback keeps a missing or
// relocated module from taking down the whole suite.
let APIEvent;
try {
  ({APIEvent} = require(path.join(homebridgeDir, 'api.js')));
} catch (e) {
  console.log(`  note: could not load homebridge api.js (${e.message.split('\n')[0]}), using literal event name`);
  APIEvent = {DID_FINISH_LAUNCHING: 'didFinishLaunching'};
}

// Resolve HAP the way homebridge itself resolves it. Homebridge pins an exact
// @homebridge/hap-nodejs version, so the copy it uses is often *not* the one
// hoisted to the top of node_modules — testing against the hoisted copy would
// silently check the wrong build.
const hapPkgPath = require.resolve('@homebridge/hap-nodejs/package.json', {paths: [homebridgeDir]});
const hap = require(path.dirname(hapPkgPath));
const hapVersion = JSON.parse(fs.readFileSync(hapPkgPath, 'utf8')).version;
console.log(`HAP as homebridge resolves it: @homebridge/hap-nodejs ${hapVersion}`);

const errors = [];
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) errors.push(name + (detail ? ` (${detail})` : ''));
}

check(
  `Homebridge >= ${MIN_HOMEBRIDGE_MAJOR}.${MIN_HOMEBRIDGE_MINOR} (supported minimum)`,
  hbMajor > MIN_HOMEBRIDGE_MAJOR || (hbMajor === MIN_HOMEBRIDGE_MAJOR && hbMinor >= MIN_HOMEBRIDGE_MINOR),
  hbVersion
);

// Keep the declared engines range in step with what is actually tested here.
// Homebridge 1.x is not supported, so the range must not admit it.
const ownPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const hbRange = ownPkg.engines.homebridge;
check(
  'engines.homebridge does not admit Homebridge 1.x',
  !/(^|\|\|)\s*[\^~>=]*\s*1\./.test(hbRange),
  hbRange
);
check(
  `engines.homebridge floor matches the tested minimum (${MIN_HOMEBRIDGE_MAJOR}.${MIN_HOMEBRIDGE_MINOR})`,
  hbRange.includes(`${MIN_HOMEBRIDGE_MAJOR}.${MIN_HOMEBRIDGE_MINOR}`),
  hbRange
);

// The HAP surface this plugin depends on. Service.BatteryService was removed in
// Homebridge 2.0 and must not come back into use; the callback style
// characteristic API is deprecated but still required by this plugin.
check('Service.Battery exists', !!hap.Service.Battery);
check('Service.BatteryService is gone (must not be used)', !hap.Service.BatteryService);
const probe = new hap.Service.Battery('Probe');
const probeChar = probe.getCharacteristic(hap.Characteristic.BatteryLevel);
check("characteristic.on('get'/'set') available", typeof probeChar.on === 'function');
check('setValue(value, callback, context) 3-arg form', probeChar.setValue.length === 3, `arity ${probeChar.setValue.length}`);
check('service.removeCharacteristic available', typeof probe.removeCharacteristic === 'function');
check('hap.uuid.generate available', typeof hap.uuid.generate === 'function');

const log = Object.assign(() => {}, {
  info: () => {}, debug: () => {}, warn: () => {},
  error: (...a) => { errors.push('plugin logged error: ' + a.join(' ')); },
});

class HomebridgeLikeAPI extends EventEmitter {
  constructor() {
    super();
    this.hap = hap;
    this.platformAccessory = PlatformAccessory;
    this.registered = [];
    this.version = hbMajor + hbMinor / 10;
    this.serverVersion = hbVersion;
  }
  registerPlatform(a, b) { this.platformCtor = typeof a === 'function' ? a : b; }
  registerPlatformAccessories(p, n, accs) { this.registered.push(...accs); }
  unregisterPlatformAccessories() {}
}

const api = new HomebridgeLikeAPI();
require(path.join(__dirname, '..', 'index.js'))(api);

const EXPECTED = 6;
const config = {
  platform: 'openHAB2-Complete', host: 'http://127.0.0.1', port: PORT, startupDelay: '0',
  accessories: [
    {type: 'temp', name: 'Living Temp', currentTempItem: 'TempItem', batteryItem: 'BatteryItem', batteryItemChargingState: 'ChargingItem'},
    {type: 'switch', name: 'Kitchen Switch', item: 'SwitchItem'},
    {type: 'light', name: 'Kitchen Light', item: 'LightItem', brightnessItem: 'DimmerItem'},
    {type: 'windowcovering', name: 'Blind', item: 'BlindItem'},
    {type: 'heatercooler', name: 'HC Unit', item: 'SwitchItem', currentTempItem: 'TempItem', heatingItem: 'HeatingItem', coolingItem: 'CoolingItem'},
    {
      type: 'group', name: 'Bedroom Group', model: 'Test Group', batteryItem: 'BatteryItem',
      items: [
        {type: 'switch', name: 'Bedroom Switch', item: 'SwitchItem'},
        {type: 'humidity', name: 'Bedroom Hum', item: 'HumItem'},
      ],
    },
  ],
};

new api.platformCtor(log, config, api);
check('APIEvent.DID_FINISH_LAUNCHING is "didFinishLaunching"', APIEvent.DID_FINISH_LAUNCHING === 'didFinishLaunching', APIEvent.DID_FINISH_LAUNCHING);
api.emit(APIEvent.DID_FINISH_LAUNCHING);

const started = Date.now();
(function wait() {
  if (api.registered.length >= EXPECTED) return inspect();
  if (Date.now() - started > 25000) {
    check(`all ${EXPECTED} accessories registered`, false, `${api.registered.length} registered after 25s`);
    return report();
  }
  setTimeout(wait, 200);
})();

function inspect() {
  check(`all ${EXPECTED} accessories registered`, api.registered.length === EXPECTED, `${api.registered.length}`);
  for (const acc of api.registered) {
    check(`${acc.displayName} is a real PlatformAccessory`, acc instanceof PlatformAccessory);
    check(`${acc.displayName} has AccessoryInformation`, !!acc.getService(hap.Service.AccessoryInformation));
    check(`${acc.displayName} has a UUID`, !!acc.UUID);
  }

  const gettable = api.registered.flatMap(a =>
    a.services.flatMap(s => s.characteristics.filter(c => c.listenerCount('get') > 0).map(c => [a, c])));
  let pending = gettable.length;
  const vals = [];
  if (!pending) { check('some characteristics are gettable', false); return report(); }
  const timer = setTimeout(() => {
    check('all get handlers called back', false, `${pending} never responded`);
    report();
  }, 15000);
  for (const [a, c] of gettable) {
    c.emit('get', (err, v) => {
      vals.push(`${a.displayName}/${c.displayName} = ${err ? 'ERR ' + err.message : JSON.stringify(v)}`);
      if (--pending === 0) { clearTimeout(timer); finish(vals, gettable.length); }
    });
  }
}

function finish(vals, expected) {
  check(`all ${expected} characteristic gets responded`, vals.length === expected, `${vals.length}`);
  check('no characteristic get returned an error', !vals.some(v => v.includes('= ERR ')));
  const hc = vals.find(v => v.startsWith('HC Unit/') && v.includes('Current Heater'));
  check('HeaterCooler combined state resolves to IDLE', !!hc && hc.endsWith('= 1'), hc);
  vals.sort().forEach(v => console.log('   ', v));
  report();
}

function report() {
  console.log(`\nerrors: ${errors.length}`);
  errors.forEach(e => console.log('  !', e));
  process.exit(errors.length ? 1 : 0);
}
