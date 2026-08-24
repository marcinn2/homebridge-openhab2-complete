'use strict';

// Test orchestrator: starts the mock openHAB, runs the end-to-end harness
// (plain and authenticated), then the regression suite. Exits non-zero if
// any step fails.
const {spawn, spawnSync} = require('child_process');
const path = require('path');

const MOCK = path.join(__dirname, 'openhab-mock.js');
const PORT = '18080';

function startMock(extraEnv) {
  const env = {...process.env, PORT, ...extraEnv};
  delete env.REQUIRE_AUTH;
  Object.assign(env, extraEnv);
  // Surface mock failures (e.g. the port still held by a previous mock) instead
  // of swallowing them, which used to show up as ECONNRESET inside the tests.
  const p = spawn(process.execPath, [MOCK], {stdio: ['ignore', 'ignore', 'inherit'], env});
  return p;
}

// SIGKILL is asynchronous and the port stays bound until the process is reaped,
// so the next mock must not be started until this one has actually exited.
function stopMock(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    p.once('exit', () => resolve());
    p.kill('SIGKILL');
    setTimeout(resolve, 5000).unref?.();
  });
}

async function waitForMock() {
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/__log`);
      return;
    } catch (e) {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  throw new Error('mock openHAB did not come up');
}

function runStep(name, script, extraEnv) {
  console.log(`\n########## ${name} ##########`);
  const res = spawnSync(process.execPath, [script], {
    stdio: 'inherit',
    env: {...process.env, PORT, ...extraEnv},
    timeout: 120000,
  });
  if (res.status !== 0) {
    console.error(`${name} FAILED (exit ${res.status})`);
    return false;
  }
  return true;
}

(async () => {
  let ok = true;

  let mock = startMock({});
  await waitForMock();
  ok = runStep('harness (plain)', path.join(__dirname, 'harness.js')) && ok;
  await stopMock(mock);

  mock = startMock({REQUIRE_AUTH: '1'});
  await waitForMock();
  ok = runStep('harness (basic auth)', path.join(__dirname, 'harness.js'), {REQUIRE_AUTH: '1'}) && ok;
  await stopMock(mock);

  mock = startMock({});
  await waitForMock();
  ok = runStep('homebridge compatibility', path.join(__dirname, 'homebridge-compat.js')) && ok;
  await stopMock(mock);

  ok = runStep('regression suite', path.join(__dirname, 'regression.js')) && ok;

  console.log(`\n########## ${ok ? 'ALL TEST STEPS PASSED' : 'TEST FAILURES'} ##########`);
  process.exit(ok ? 0 : 1);
})().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
