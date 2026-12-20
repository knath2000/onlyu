// Node harness for Onlyu/Scripts/codec-guard.js (docs/USERSCRIPTS.md §0).
// Run: node scripts/tests/codec-guard.test.mjs Onlyu/Scripts/codec-guard.js
// Focus: hiding VP9/AV1 from YouTube's codec probes when the native hardware-requirement
// policy is absent, letting AV1 through when the native policy is active (A17 Pro can then
// use hardware AV1), idempotence, and non-YouTube passivity.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

function runScript({ hostname, nativeHardware = false, nativeAv1 = true, nativeVp9 = false }) {
  const messages = [];
  const calls = { isTypeSupported: [], canPlayType: [] };
  const sandbox = {
    location: { hostname },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    MediaSource: {
      isTypeSupported(type) {
        calls.isTypeSupported.push(type);
        if (/av0?1/i.test(String(type))) return nativeAv1;
        if (/vp0?9/i.test(String(type))) return nativeVp9;
        return true;
      },
    },
    HTMLMediaElement: class {},
    console,
  };
  sandbox.window = sandbox;
  if (nativeHardware) {
    sandbox.__onlyuMediaPolicy = { version: 1, hardwareDecodeRequired: true };
  }
  sandbox.HTMLMediaElement.prototype.canPlayType = function (type) {
    calls.canPlayType.push(type);
    if (/av0?1/i.test(String(type))) return nativeAv1 ? 'probably' : '';
    if (/vp0?9/i.test(String(type))) return nativeVp9 ? 'probably' : '';
    return 'probably';
  };
  vm.runInNewContext(code, sandbox, { filename: 'codec-guard.js' });
  return { sandbox, messages, calls };
}

// --- 1. JS fallback (native private policy unavailable): VP9 and AV1 hidden ---------
{
  const { sandbox, messages, calls } = runScript({ hostname: 'm.youtube.com' });
  assert.ok(
    messages.some((m) => m.type === 'scriptInstalled' && m.script === 'codec-guard' && m.version === '0.1.0'),
    'scriptInstalled posted'
  );
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="vp09.00.51.08"'), false, 'VP09 hidden from MSE');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp9"'), false, 'VP9 hidden from MSE');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.12M.08"'), false, 'AV1 hidden from MSE in fallback');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"'), true, 'H.264 still supported');
  assert.equal(sandbox.MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'), true, 'AAC untouched');
  assert.ok(
    messages.some((m) => m.type === 'log' && /codec guard: hid VP9/.test(m.message)),
    'VP9 hiding logged once'
  );

  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="vp09.00.51.08"'), '', 'VP09 hidden from canPlayType');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="av01.0.12M.08"'), '', 'AV1 hidden from canPlayType in fallback');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="avc1.640028"'), 'probably', 'H.264 canPlayType preserved');

  assert.ok(calls.isTypeSupported.length === 2, 'original isTypeSupported called only for allowed types');
  assert.ok(calls.canPlayType.length === 1, 'original canPlayType called only for allowed types');
  assert.ok(messages.filter((m) => /codec guard: hid AV1/.test(m.message || '')).length === 1, 'AV1 hiding logged once');

  // Idempotent: a second injection is a no-op (no extra messages, no re-wrapping).
  vm.runInNewContext(code, sandbox, { filename: 'codec-guard.js' });
  assert.equal(messages.filter((m) => m.type === 'scriptInstalled').length, 1, 'second run does not re-install');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"'), true, 'still works after second run');
}

// --- 2. Native hardware policy active: WebKit decides AV1; VP9 still hidden --------
{
  const { sandbox, messages, calls } = runScript({ hostname: 'www.youtube.com', nativeHardware: true, nativeAv1: true });
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.12M.08"'), true, 'AV1 allowed on hardware-capable device');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="av01.0.12M.08"'), 'probably', 'AV1 canPlayType deferred to WebKit');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="vp09.00.51.08"'), false, 'VP9 still hidden');
  assert.ok(calls.isTypeSupported.includes('video/mp4; codecs="av01.0.12M.08"'), 'AV1 query reached native support check');
  assert.ok(messages.some((m) => /native hardware policy active/.test(m.message || '')), 'native mode logged');
}

// --- 3. Native policy active on a device without hardware AV1: AV1 stays false -----
{
  const { sandbox } = runScript({ hostname: 'm.youtube.com', nativeHardware: true, nativeAv1: false });
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.12M.08"'), false, 'AV1 unsupported without hardware decode');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="av01.0.12M.08"'), '', 'AV1 canPlayType false without hardware decode');
}

// --- 4. Non-YouTube pages are left alone -------------------------------------------
{
  const { sandbox, messages } = runScript({ hostname: 'accounts.google.com', nativeVp9: true, nativeAv1: true });
  assert.ok(messages.some((m) => m.type === 'scriptInstalled'), 'installed marker still posted');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="vp09.00.51.08"'), true, 'original result unchanged');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="av01.0.12M.08"'), 'probably', 'canPlayType unchanged');
  assert.ok(!messages.some((m) => /codec guard: hid/.test(m.message || '')), 'no codec hiding on non-YouTube host');
}

console.log('codec-guard.js harness: all checks passed');
