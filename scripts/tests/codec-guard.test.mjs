// Node harness for Onlyu/Scripts/codec-guard.js (docs/USERSCRIPTS.md §0).
// Run: node scripts/tests/codec-guard.test.mjs Onlyu/Scripts/codec-guard.js
// Focus: video codecs are left to WebKit (no VP9/AV1 hiding), only 10-bit VP9 is hidden when
// WebKit reports it and the native hardware policy is inactive, MediaCapabilities is covered,
// idempotence, and non-YouTube passivity.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

function runScript({ hostname, nativeHardware = false, webkitVp9 = true, webkitVp10 = true, webkitAv1 = false }) {
  const messages = [];
  const calls = { isTypeSupported: [], canPlayType: [], decodingInfo: [] };
  const sandbox = {
    location: { hostname },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    MediaSource: {
      isTypeSupported(type) {
        calls.isTypeSupported.push(type);
        if (/av0?1/i.test(String(type))) return webkitAv1;
        if (/\bvp0?9\.0?2/i.test(String(type))) return webkitVp10;
        if (/vp0?9/i.test(String(type))) return webkitVp9;
        return true;
      },
    },
    navigator: {
      mediaCapabilities: {
        decodingInfo(configuration) {
          calls.decodingInfo.push(configuration);
          const type = configuration.video.contentType;
          let supported = true;
          if (/av0?1/i.test(type)) supported = webkitAv1;
          else if (/\bvp0?9\.0?2/i.test(type)) supported = webkitVp10;
          else if (/vp0?9/i.test(type)) supported = webkitVp9;
          return Promise.resolve({ supported, smooth: supported, powerEfficient: supported });
        },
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
    if (/av0?1/i.test(String(type))) return webkitAv1 ? 'probably' : '';
    if (/\bvp0?9\.0?2/i.test(String(type))) return webkitVp10 ? 'probably' : '';
    if (/vp0?9/i.test(String(type))) return webkitVp9 ? 'probably' : '';
    return 'probably';
  };
  vm.runInNewContext(code, sandbox, { filename: 'codec-guard.js' });
  return { sandbox, messages, calls };
}

// --- 1. VP9 8-bit is never hidden, even without the native policy --------------------
{
  const { sandbox, messages, calls } = runScript({ hostname: 'm.youtube.com' });
  assert.ok(
    messages.some((m) => m.type === 'scriptInstalled' && m.script === 'codec-guard' && m.version === '0.2.0'),
    'scriptInstalled posted'
  );
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.00.50.08"'), true, 'VP9 4K60 reachable');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp9"'), true, 'VP9 short form reachable');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/webm; codecs="vp09.00.50.08"'), 'probably', 'VP9 canPlayType reachable');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/mp4; codecs="avc1.64002A"'), true, 'H.264 untouched');
  assert.ok(calls.isTypeSupported.includes('video/webm; codecs="vp09.00.50.08"'), 'VP9 query reached WebKit');
  assert.ok(!messages.some((m) => /hid VP9|hid AV1/.test(m.message || '')), 'no VP9/AV1 hiding logged');
}

// --- 2. 10-bit VP9 hidden only where WebKit reports it ------------------------------
{
  const { sandbox, messages } = runScript({ hostname: 'm.youtube.com', webkitVp10: true });
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.02.50.10"'), false, '10-bit VP9 hidden from MSE');
  assert.equal(sandbox.HTMLMediaElement.prototype.canPlayType('video/webm; codecs="vp09.02.50.10"'), '', '10-bit VP9 hidden from canPlayType');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.00.50.08"'), true, '8-bit VP9 still allowed');
  assert.ok(messages.some((m) => /hid 10-bit VP9/.test(m.message || '')), '10-bit hiding logged once');
  assert.equal(messages.filter((m) => /hid 10-bit VP9/.test(m.message || '')).length, 1, 'logged once only');

  // Idempotent: a second injection is a no-op (no extra messages, no re-wrapping).
  vm.runInNewContext(code, sandbox, { filename: 'codec-guard.js' });
  assert.equal(messages.filter((m) => m.type === 'scriptInstalled').length, 1, 'second run does not re-install');
}

// --- 3. Devices without WebKit 10-bit VP9 keep WebKit's own answer -------------------
{
  const { sandbox, messages } = runScript({ hostname: 'm.youtube.com', webkitVp10: false });
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.02.50.10"'), false, 'still false from WebKit');
  assert.ok(!messages.some((m) => /hid 10-bit VP9/.test(m.message || '')), 'nothing hidden or logged');
}

// --- 4. AV1 is WebKit's call (A16 false, A17 Pro+ true) -----------------------------
{
  const a16 = runScript({ hostname: 'm.youtube.com', webkitAv1: false });
  assert.equal(a16.sandbox.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.12M.08"'), false, 'AV1 false on A16');
  assert.equal(a16.sandbox.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="av01.0.12M.08"'), '', 'AV1 canPlayType false on A16');
  const a17 = runScript({ hostname: 'm.youtube.com', webkitAv1: true });
  assert.equal(a17.sandbox.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.12M.08"'), true, 'AV1 allowed on hardware AV1 devices');
}

// --- 5. Native hardware policy active: WebKit answers everything --------------------
{
  const { sandbox, messages } = runScript({ hostname: 'www.youtube.com', nativeHardware: true, webkitVp10: true });
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.02.50.10"'), true, 'nothing hidden with native policy');
  assert.ok(messages.some((m) => /native hardware policy=true/.test(m.message || '')), 'native mode logged');
}

// --- 6. MediaCapabilities answers are covered ---------------------------------------
{
  const { sandbox, messages } = runScript({ hostname: 'm.youtube.com', webkitVp10: true });
  const info = await sandbox.navigator.mediaCapabilities.decodingInfo({
    type: 'media-source',
    video: { contentType: 'video/webm; codecs="vp09.02.50.10"', width: 3840, height: 2160, bitrate: 25000000, framerate: 60 },
  });
  assert.equal(info.supported, false, '10-bit VP9 mediaCapabilities answer rewritten');
  const ok = await sandbox.navigator.mediaCapabilities.decodingInfo({
    type: 'media-source',
    video: { contentType: 'video/webm; codecs="vp09.00.50.08"', width: 3840, height: 2160, bitrate: 25000000, framerate: 60 },
  });
  assert.equal(ok.supported, true, '8-bit VP9 mediaCapabilities answer untouched');
  assert.ok(messages.some((m) => /hid 10-bit VP9/.test(m.message || '')), 'mediaCapabilities hiding logged');
}

// --- 7. Non-YouTube pages are left alone -------------------------------------------
{
  const { sandbox, messages } = runScript({ hostname: 'accounts.google.com', webkitVp9: true, webkitVp10: true, webkitAv1: true });
  assert.ok(messages.some((m) => m.type === 'scriptInstalled'), 'installed marker still posted');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.02.50.10"'), true, 'original result unchanged');
  assert.equal(sandbox.MediaSource.isTypeSupported('video/webm; codecs="vp09.00.50.08"'), true, 'original result unchanged');
  assert.ok(!messages.some((m) => /hid 10-bit VP9/.test(m.message || '')), 'no codec hiding on non-YouTube host');
}

console.log('codec-guard.js harness: all checks passed');
