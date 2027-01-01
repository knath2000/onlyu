// Node harness for Onlyu/Scripts/media-tap.js (docs/USERSCRIPTS.md §13).
// Run: node scripts/tests/media-tap.test.mjs Onlyu/Scripts/media-tap.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

function makePage({ role = 'watch', hostname = 'm.youtube.com', tapThrows = false, iPhone = false } = {}) {
  const page = { messages: [], tapped: [], appended: [], listeners: {}, downloads: [] };
  class ReadableStreamDefaultReader { read() { return Promise.resolve(page.downloads.shift()); } }
  class SourceBuffer {
    appendBuffer(data) {
      if (page.refuse) throw new Error('QuotaExceededError');
      page.appended.push({ self: this, data });
    }
    changeType(type) { page.changed = type; }
  }
  class MediaSource { addSourceBuffer() { return new SourceBuffer(); } }
  // As in WebKit: the managed kinds inherit the methods.
  class ManagedMediaSource extends MediaSource {}
  class ManagedSourceBuffer extends SourceBuffer {}
  class FileReader {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((b) => {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(b).toString('base64');
        this.onload();
      });
    }
  }
  const win = {
    __onlyuRole: role, location: { hostname }, ArrayBuffer, Uint8Array, Blob, FileReader, performance,
    ReadableStreamDefaultReader, MediaSource, ManagedMediaSource, SourceBuffer, ManagedSourceBuffer, Worker: class {},
    document: {
      hidden: false,
      addEventListener: (name, fn) => { page.listeners[name] = fn; },
      getElementById: () => page.player || null,
      querySelector: (sel) => (sel.startsWith('video') ? page.video || null : null)
    },
    webkit: { messageHandlers: {
      onlyu: { postMessage: (m) => page.messages.push(m) },
      onlyuTap: { postMessage: (m) => { if (tapThrows) throw new Error('no'); page.tapped.push(m); } }
    } }
  };
  // iPhones have only the managed kinds; the classes they inherit from have no global name.
  if (iPhone) { delete win.MediaSource; delete win.SourceBuffer; }
  win.window = win;
  vm.runInNewContext(code, win, { filename: 'media-tap.js' });
  page.win = win;
  page.tap = win.__onlyuMediaTap;
  page.stats = () => JSON.parse(page.tap.stats());
  return page;
}

const settle = () => new Promise((r) => setTimeout(r, 30));
const webmHead = Uint8Array.from([0x1A, 0x45, 0xDF, 0xA3, 1, 2, 3, 4, 0x1C, 0x53, 0xBB, 0x6B, 9, 9, 9, 9]);
const cluster = Uint8Array.from([0x1F, 0x43, 0xB6, 0x75, 5, 6, 7, 8, 9]);

// 1. The page's data goes through untouched; nothing is copied until asked.
{
  const page = makePage();
  const buffer = new page.win.ManagedMediaSource().addSourceBuffer('video/webm; codecs="vp09.00.50.08"');
  assert.equal(buffer.appendBuffer(webmHead), undefined);
  buffer.appendBuffer(cluster.buffer);
  assert.equal(page.appended[0].data, webmHead);
  assert.equal(page.appended[0].self, buffer);
  assert.equal(page.appended[1].data, cluster.buffer);
  await settle();
  assert.equal(page.tapped.length, 0);
  const [track] = page.stats().tracks;
  assert.equal(page.stats().tracks.length, 1, 'an inherited method is wrapped once');
  assert.equal(track.appends, 2);
  assert.equal(track.bytes, 25);
  assert.equal(track.cues, false, 'a header that only names the index has none');
  assert.deepEqual(track.kinds, { 'webm-head': 1, 'webm-cluster': 1 });
}

// 2. Copies: right bytes, right order, also from a view, and safe if the page reuses its buffer.
{
  const page = makePage();
  const source = new page.win.MediaSource();
  const video = source.addSourceBuffer('video/webm');
  const audio = source.addSourceBuffer('audio/mp4');
  assert.equal(page.tap.start(), true);
  const big = new Uint8Array(1200 * 1024).map((_, i) => i % 251);
  const expected = Buffer.from(big);
  video.appendBuffer(big);
  big.fill(0);
  const backing = Uint8Array.from([0, 0, 10, 11, 12, 0]);
  audio.appendBuffer(backing.subarray(2, 5));
  await settle();
  const got = (track) => Buffer.concat(page.tapped.filter((m) => m.track === track).map((m) => Buffer.from(m.data, 'base64')));
  assert.ok(got(0).equals(expected));
  assert.deepEqual([...got(1)], [10, 11, 12]);
  assert.deepEqual(page.tapped.map((m) => m.track), [0, 0, 0, 1]);
  assert.ok(page.tapped.every((m) => Buffer.from(m.data, 'base64').length === m.bytes));
  assert.equal(page.stats().queued, 0);
  assert.equal(page.stats().sent.bytes, expected.length + 3);
  page.tap.stop();
  video.appendBuffer(cluster);
  await settle();
  assert.equal(page.tapped.length, 4, 'nothing after stop');
}

// 3. Errors: the page still gets its own; the tap's never reach it.
{
  const page = makePage({ tapThrows: true });
  const buffer = new page.win.MediaSource().addSourceBuffer('video/webm');
  page.tap.start();
  assert.doesNotThrow(() => buffer.appendBuffer(cluster));
  assert.doesNotThrow(() => buffer.appendBuffer({ odd: true }));
  await settle();
  assert.equal(page.stats().sent.dropped, cluster.length);
  assert.equal(page.stats().queued, 0);
  const before = page.stats().tracks[0].appends;
  page.refuse = true;
  assert.throws(() => buffer.appendBuffer(cluster), /Quota/);
  assert.equal(page.stats().tracks[0].appends, before, 'a refused append is not counted');
}

// 4. A flood is dropped and counted, not kept.
{
  const page = makePage();
  const buffer = new page.win.MediaSource().addSourceBuffer('video/webm');
  page.tap.start();
  const part = new Uint8Array(40 * 1024 * 1024);
  buffer.appendBuffer(part);
  buffer.appendBuffer(part);
  assert.equal(page.stats().sent.dropped, part.length);
  page.tap.stop();
}

// 5. Encrypted video is never copied.
{
  const page = makePage();
  const buffer = new page.win.MediaSource().addSourceBuffer('video/mp4');
  page.tap.start();
  page.listeners.encrypted();
  buffer.appendBuffer(cluster);
  assert.equal(page.tap.start(), false);
  buffer.appendBuffer(cluster);
  await settle();
  assert.equal(page.tapped.length, 0);
}

// 6. Quality, and a page without those functions.
{
  const page = makePage();
  assert.equal(page.tap.askQuality(2160), null);
  assert.equal(page.tap.offers('abc'), null);
  let asked;
  page.player = { getVideoData: () => ({ video_id: 'abc' }), getAvailableQualityLevels: () => ['hd2160', 'hd1440', 'hd1080'], setPlaybackQualityRange: (a, b) => { asked = [a, b]; } };
  assert.equal(page.tap.askQuality(2160), 'hd2160 of hd2160,hd1440,hd1080');
  assert.deepEqual([...asked], ['hd2160', 'hd2160']);
  assert.equal(page.tap.askQuality(1440), 'hd1440 of hd2160,hd1440,hd1080');
  assert.deepEqual([...asked], ['hd1440', 'hd1440']);
  assert.equal(page.tap.askQuality(1080), 'hd1080 of hd2160,hd1440,hd1080', 'also at 1080p');
  assert.deepEqual([...asked], ['hd1080', 'hd1080']);
  assert.equal(page.tap.askQuality(720), null, 'not offered');
  assert.equal(page.tap.offers('abc'), '2160,1440');
  assert.equal(page.tap.offers('def'), null, 'the page still shows another video');
  page.player.getAvailableQualityLevels = () => ['hd1440', 'large'];
  assert.equal(page.tap.offers('abc'), '1440');
  assert.equal(page.tap.askQuality(2160), null, 'not offered');
  assert.equal(page.tap.askQuality(480), 'large of hd1440,large');
  page.player.getAvailableQualityLevels = () => ['hd1080', 'hd720'];
  assert.equal(page.tap.askQuality(720), 'hd720 of hd1080,hd720');
  assert.equal(page.tap.offers('abc'), '', 'the menu still offers only 1440p and 2160p from here');
  // What a start from the page's data plays.
  assert.equal(page.tap.best('abc', 1080), 1080);
  assert.equal(page.tap.best('abc', 720), 720);
  assert.equal(page.tap.best('other', 1080), null, 'another video is still showing');
  page.player.getAvailableQualityLevels = () => ['medium', 'small', 'auto'];
  assert.equal(page.tap.best('abc', 1080), 360, 'the best there is below it');
  page.player.getAvailableQualityLevels = () => [];
  assert.equal(page.tap.best('abc', 1080), null, 'not loaded yet');
}

// 7. On an iPhone, where the methods belong to classes without a global name.
{
  const page = makePage({ iPhone: true });
  const buffer = new page.win.ManagedMediaSource().addSourceBuffer('video/webm');
  page.tap.start();
  buffer.appendBuffer(cluster);
  await settle();
  assert.equal(page.stats().tracks.length, 1);
  assert.equal(page.tapped.length, 1);
}

// 8. The seek index is read from passing downloads, whole or cut in two, and sent once copying starts.
{
  // EBML head, a 4096 byte file, a seek head that names the index, then the index: 0, 5005, 9000 ms.
  const seekHead = [0x11, 0x4D, 0x9B, 0x74, 0x86, 0x1C, 0x53, 0xBB, 0x6B, 0x53, 0xAC];
  const point = (...time) => [0xBB, 0x80 | (time.length + 2), 0xB3, 0x80 | time.length, ...time];
  const points = [...point(0), ...point(0x13, 0x8D), ...point(0x23, 0x28)];
  const file = (size, body = points) => Uint8Array.from([7, 7, 0x1A, 0x45, 0xDF, 0xA3, 0x81, 1, 0x18, 0x53, 0x80, 0x67,
    0x40 | (size >> 8), size & 255, ...seekHead, 0x1C, 0x53, 0xBB, 0x6B, 0x80 | body.length, ...body, 9, 9]);
  const page = makePage();
  const reader = new page.win.ReadableStreamDefaultReader();
  const other = new page.win.ReadableStreamDefaultReader();
  const first = { done: false, value: file(4096) };
  const second = file(4097);
  page.downloads.push(first);
  assert.equal(await reader.read(), first, 'the page gets its own answer');
  await settle();
  assert.equal(page.tapped.length, 0);
  page.tap.start();
  page.downloads.push({ value: second.slice(0, 32) }, { value: Uint8Array.from([1, 2, 3]) }, { value: second.slice(32) },
    { value: file(4098, [...points.slice(0, -1)]) }, { done: true });
  await reader.read(); await settle();
  await other.read(); await settle();
  await reader.read(); await settle();
  await reader.read(); await reader.read(); await settle();
  assert.deepEqual(page.tapped.map((m) => [m.index, [...m.times]]), [[4096, [0, 5005, 9000]], [4097, [0, 5005, 9000]]]);
}

// 9. Feeding native: the first piece of an append is marked, and a loss skips to the next cluster.
{
  const page = makePage();
  const buffer = new page.win.MediaSource().addSourceBuffer('video/webm; codecs="vp9"');
  page.tap.start();
  buffer.appendBuffer(new Uint8Array(600 * 1024));
  await settle();
  assert.deepEqual(page.tapped.map((m) => [m.starts, m.mime]), [[true, 'video/webm; codecs="vp9"'], [false, 'video/webm; codecs="vp9"']]);
  buffer.appendBuffer(new Uint8Array(65 * 1024 * 1024));
  buffer.appendBuffer(new Uint8Array(10));
  buffer.appendBuffer(cluster);
  await settle();
  assert.equal(page.tapped.length, 3);
  assert.equal(page.tapped[2].bytes, cluster.length);
}

// 10. The page's video is loaded again muted, moved only when needed, and given back as it was.
{
  const page = makePage();
  const calls = [];
  page.video = { currentTime: 20, muted: false, paused: true, buffered: { length: 0 }, getVideoPlaybackQuality: () => ({}) };
  let levels = ['hd2160', 'hd1080'];
  page.player = {
    getAvailableQualityLevels: () => levels, setPlaybackQualityRange: (a) => calls.push(a), getPlaybackQuality: () => 'hd2160',
    loadVideoById: (what) => { calls.push({ ...what }); levels = []; }, seekTo: (t) => calls.push(t)
  };
  assert.equal(page.tap.feed(30, false), null, 'not before loading');
  assert.equal(page.tap.load('abc', 12.5, 1440), false, 'not in 1440p');
  assert.deepEqual(calls, [], 'and left alone');
  assert.equal(page.tap.load('abc', 12.5, 2160), 'hd2160 of hd2160,hd1080');
  assert.deepEqual(calls, ['hd2160', { videoId: 'abc', startSeconds: 12.5 }, 'hd2160']);
  assert.equal(page.video.muted, true);
  calls.length = 0;
  page.tap.feed(25, false);
  assert.deepEqual(calls, [], 'the page is loading that part');
  page.tap.feed(25, true);
  page.tap.feed(31, false);
  page.tap.feed(5, false);
  assert.deepEqual(calls, [24, 30, 4]);
  page.tap.endFeed();
  assert.equal(page.video.muted, false);
  assert.equal(calls.at(-1), 'auto');
}

// 11. Only the watch page on YouTube.
assert.equal(makePage({ role: 'browse' }).tap, undefined);
assert.equal(makePage({ hostname: 'accounts.google.com' }).tap, undefined);

// 12. MP4: its index (sidx) follows the header, which also names the file. Whole, cut anywhere, 64-bit.
{
  const u32 = (v) => [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255];
  const box = (name, body) => [...u32(body.length + 8), ...Buffer.from(name), ...body];
  const sidx = (version, lengths, start = 0) => box('sidx', [version, 0, 0, 0, ...u32(1), ...u32(15360),
    ...(version ? [...u32(0), ...u32(start), ...u32(0), ...u32(0)] : [...u32(start), ...u32(0)]), 0, 0, 0, lengths.length,
    ...lengths.flatMap((l) => [...u32(1000), ...u32(l), ...u32(0x90000000)])]);
  const head = (n) => [...box('ftyp', [...Buffer.from('dash')]), ...box('moov', [n, 1, 2])];
  // FNV-1a, in a range no file size reaches. MP4Parser.key does the same.
  const key = (bytes) => 2 ** 40 + bytes.reduce((h, b) => Math.imul(h ^ b, 0x01000193) >>> 0, 0x811C9DC5);
  const file = (n, index) => Uint8Array.from([0x66, 9, ...head(n), ...index, 5, 5]);
  const page = makePage();
  const reader = new page.win.ReadableStreamDefaultReader();
  page.tap.start();
  const whole = file(1, sidx(0, [74752, 87040, 15360]));
  const second = file(2, sidx(1, [15360, 15360], 7680));
  const third = file(3, sidx(0, [15360]));
  const broken = file(4, [...box('sidx', [0, 0, 0, 0, 1])]);
  for (const value of [whole, second.slice(0, 20), second.slice(20, 50), second.slice(50), third.slice(0, 27), third.slice(27), broken]) {
    page.downloads.push({ value });
    await reader.read(); await settle();
  }
  assert.deepEqual(page.tapped.map((m) => [m.index, [...m.times]]), [
    [key(head(1)), [0, 4867, 10533]], [key(head(2)), [500, 1500]], [key(head(3)), [0]]]);
  // After a loss, a header or a new fragment is a place to go on from.
  page.tapped.length = 0;
  const buffer = new page.win.MediaSource().addSourceBuffer('video/mp4; codecs="avc1.64002A"');
  buffer.appendBuffer(new Uint8Array(65 * 1024 * 1024));
  buffer.appendBuffer(new Uint8Array(10));
  buffer.appendBuffer(Uint8Array.from(box('moof', [1, 2, 3])));
  await settle();
  assert.deepEqual(page.tapped.map((m) => m.bytes), [11]);
}

console.log('media-tap: ok');
