import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
class Media {
  constructor(tag = 'VIDEO') { this.tagName = tag; this._muted = false; this.isConnected = true; }
  get muted() { return this._muted; }
  set muted(value) { this._muted = !!value; }
  play() { return this.muted; }
}
const video = new Media();
const listeners = {};
const document = {
  querySelectorAll() { return [video]; },
  addEventListener(type, fn) { listeners[type] = fn; }
};
const win = {
  __onlyuRole: 'watch', HTMLMediaElement: Media, document, URLSearchParams,
  location: { pathname: '/watch', search: '?v=VIDEO123' }
};
win.window = win;
win.top = win;
vm.runInNewContext(code, win);
const gate = win.__onlyuAudioGate;
assert.equal(video.muted, true, 'cold load is silent');
video.muted = false;
assert.equal(video.play(), true, 'page cannot unmute before reveal');
gate.begin('w1');
gate.begin('w2');
assert.equal(gate.release('w1'), false, 'stale reveal cannot unmute');
assert.equal(gate.release('w2'), true);
assert.equal(video.muted, false, 'intended mute state restored');
video.muted = true;
gate.begin('w3');
gate.release('w3');
assert.equal(video.muted, true, 'user mute survives navigation');
gate.begin('suspended');
assert.equal(gate.release('w3'), false, 'dismissal remains silent');
assert.equal(video.muted, true);

// A reveal that beats the route change (6 s cap) opens the gate once the route arrives.
video.muted = false;
win.location.pathname = '/';
win.location.search = '';
gate.begin('w4');
assert.equal(gate.release('w4', 'VIDEO456'), false, 'target route has not arrived yet');
video.muted = false;
assert.equal(video.muted, true, 'still silent before the route arrives');
win.location.pathname = '/watch';
win.location.search = '?v=VIDEO456';
listeners.playing({ target: video });
assert.equal(video.muted, false, 'late route opens the gate');

// A newer request cancels a remembered release.
win.location.search = '?v=VIDEO456';
gate.begin('w5');
assert.equal(gate.release('w5', 'VIDEO789'), false);
gate.begin('w6');
win.location.search = '?v=VIDEO789';
listeners.playing({ target: video });
assert.equal(video.muted, true, 'remembered release does not leak into the next request');
assert.equal(gate.release('w6', 'VIDEO789'), true);
console.log('watch-audio-gate.js harness: all checks passed');
