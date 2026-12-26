import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const messages = [];
globalThis.window = globalThis;
globalThis.location = { hostname: 'm.youtube.com' };
globalThis.document = {
  readyState: 'complete',
  body: {},
  addEventListener() {},
  querySelector() { return null; },
  querySelectorAll() { return []; },
};
globalThis.MutationObserver = class { observe() {} };

function makeResponse(url, bodyObj) {
  const text = JSON.stringify(bodyObj);
  return {
    ok: true, status: 200, statusText: 'OK', url,
    headers: new Headers({ 'content-type': 'application/json; charset=utf-8', 'content-length': String(text.length) }),
    clone() { return { text: async () => text }; },
    json: async () => JSON.parse(text),
  };
}
const untouched = makeResponse('https://www.youtube.com/youtubei/v1/player', { adPlacements: ['original'] });
globalThis.fetch = async (url) => {
  if (String(url).includes('/untouched')) return untouched;
  return makeResponse(String(url), {
    adPlacements: [{ adPlacementRenderer: {} }],
    playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
    adSlots: [{ adSlotRenderer: {} }],
    adBreakHeartbeatParams: 'token',
    auxiliaryUi: { messageRenderers: { upsellDialogRenderer: { x: 1 }, keepMe: { y: 2 } } },
    streamingData: { formats: [{ itag: 18 }], serverStitchedAd: true },
    videoDetails: { videoId: 'abc123', title: 'Example' },
  });
};
globalThis.window.webkit = { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } };

const adFetch = globalThis.fetch;
globalThis.fetch = async (url) => (String(url).endsWith('?previews')
  ? makeResponse(String(url), window.__previewFetch)
  : adFetch(url));
globalThis.XMLHttpRequest = class {
  open() {}
  send() {}
  addEventListener(type, fn) { this.onload = fn; }
};

const code = fs.readFileSync(process.argv[2], 'utf8');
vm.runInThisContext(code, { filename: 'adblock.js' });

assert.ok(messages.some((m) => m.type === 'scriptInstalled' && m.script === 'adblock'), 'scriptInstalled posted');
assert.ok(window.__onlyuAds, 'state global set');
const state = () => window.__onlyuAds;

// 1. JSON.parse prunes a player response
const player = JSON.parse(JSON.stringify({
  adPlacements: [1], playerAds: [2], adSlots: [3], adBreakHeartbeatParams: 'x',
  auxiliaryUi: { messageRenderers: { upsellDialogRenderer: {}, otherRenderer: { keep: true } } },
  streamingData: { formats: ['f'], serverStitchedAd: true }, videoDetails: { videoId: 'v' },
}));
for (const k of ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams']) assert.equal(player[k], undefined, k + ' pruned');
assert.equal(player.auxiliaryUi.messageRenderers.upsellDialogRenderer, undefined);
assert.deepEqual(player.auxiliaryUi.messageRenderers.otherRenderer, { keep: true });
assert.deepEqual(player.streamingData.formats, ['f']);
assert.equal(player.videoDetails.videoId, 'v');
assert.equal(state().ssai, true, 'ssai marker detected');
const prunedAfterPlayer = state().pruned, blockedAfterPlayer = state().blocked;
assert.equal(prunedAfterPlayer, 1);
assert.equal(blockedAfterPlayer, 5);

// 2. JSON.parse prunes feed ads recursively, keeps real content
const feed = JSON.parse(JSON.stringify({
  contents: [
    { richItemRenderer: { content: { adSlotRenderer: { ad: 1 } } } },
    { richItemRenderer: { content: { videoRenderer: { videoId: 'keep1' } } } },
    { reelShelfRenderer: { items: [{ adSlotRenderer: {}, reelItemRenderer: { videoId: 'keep2' } }] } },
  ],
  onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [{ adSlotRenderer: {} }, { videoRenderer: { videoId: 'keep3' } }] } }],
}));
assert.equal(feed.contents[0].richItemRenderer.content.adSlotRenderer, undefined);
assert.ok(feed.contents[0].richItemRenderer.content); // wrapper object preserved
assert.equal(feed.contents[1].richItemRenderer.content.videoRenderer.videoId, 'keep1');
assert.equal(feed.contents[2].reelShelfRenderer.items[0].adSlotRenderer, undefined);
assert.equal(feed.contents[2].reelShelfRenderer.items[0].reelItemRenderer.videoId, 'keep2');
assert.equal(feed.onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems[0].adSlotRenderer, undefined);
assert.equal(feed.onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems[1].videoRenderer.videoId, 'keep3');
assert.equal(state().pruned, prunedAfterPlayer + 1, 'feed response counted');
assert.equal(state().blocked, blockedAfterPlayer + 3);

// 3. JSON without ad markers is returned untouched and not counted
const before = { pruned: state().pruned, blocked: state().blocked };
const plain = JSON.parse('{"a":1,"b":[2,3],"c":{"d":"adPlacements"}}');
assert.deepEqual(plain, { a: 1, b: [2, 3], c: { d: 'adPlacements' } });
assert.equal(state().pruned, before.pruned);
assert.equal(state().blocked, before.blocked);
assert.equal(JSON.parse('42'), 42);
assert.equal(JSON.parse('"adPlacements"'), 'adPlacements');

// 4. ytInitialPlayerResponse setter prunes
window.ytInitialPlayerResponse = { playerAds: [1], adPlacements: [2], videoDetails: { videoId: 'init' } };
assert.equal(window.ytInitialPlayerResponse.playerAds, undefined);
assert.equal(window.ytInitialPlayerResponse.adPlacements, undefined);
assert.equal(window.ytInitialPlayerResponse.videoDetails.videoId, 'init');

// 5. ytInitialData setter prunes feed renderers
window.ytInitialData = { contents: [{ adSlotRenderer: {} }, { videoRenderer: { videoId: 'x' } }] };
assert.equal(window.ytInitialData.contents[0].adSlotRenderer, undefined);
assert.equal(window.ytInitialData.contents[1].videoRenderer.videoId, 'x');

// 6. fetch hook prunes endpoint responses and preserves metadata
const res = await window.fetch('https://www.youtube.com/youtubei/v1/player?key=k');
const body = await res.json();
assert.equal(body.adPlacements, undefined);
assert.equal(body.playerAds, undefined);
assert.equal(body.auxiliaryUi.messageRenderers.upsellDialogRenderer, undefined);
assert.equal(body.videoDetails.videoId, 'abc123');
assert.equal(res.url, 'https://www.youtube.com/youtubei/v1/player?key=k');
assert.equal(res.headers.get('content-length'), null);
assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');

// 7. fetch hook leaves non-endpoint responses alone
const other = await window.fetch('https://www.youtube.com/youtubei/v1/untouched');
assert.equal(other, untouched, 'non-endpoint response passed through untouched');

// 8. stats messages are posted and carry counters
await new Promise((r) => setTimeout(r, 1400));
const stats = messages.filter((m) => m.type === 'stats');
assert.ok(stats.length >= 1, 'stats posted');
const last = stats[stats.length - 1];
assert.ok(last.pruned >= 4 && last.blocked >= 11 && last.ssai === true, JSON.stringify(last));

// 9. idempotent: running again is a no-op
const installedCount = messages.filter((m) => m.type === 'scriptInstalled').length;
vm.runInThisContext(code, { filename: 'adblock.js' });
assert.equal(messages.filter((m) => m.type === 'scriptInstalled').length, installedCount);

// 10. The one-pass prune matches the old probe-every-key walk exactly.
assert.equal(window.__onlyuAds.version, '0.2.2');
{
  const PLAYER = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
  const FEED = ['adSlotRenderer', 'promotedSparklesWebRenderer', 'promotedSparklesTextSearchRenderer',
    'promotedVideoRenderer', 'compactPromotedVideoRenderer', 'displayAdRenderer', 'companionAdRenderer',
    'carouselAdRenderer', 'brandVideoSingletonRenderer', 'brandVideoShelfRenderer', 'statementBannerRenderer',
    'feedAdViewModel', 'searchPyvRenderer'];
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const referencePrune = (root) => {
    'use strict';
    let removed = 0;
    const stack = [root];
    const drop = (o, k) => { if (has(o, k)) { try { delete o[k]; removed += 1; } catch (e) {} } };
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) { for (const item of node) stack.push(item); continue; }
      for (const k of PLAYER) drop(node, k);
      const renderers = node.auxiliaryUi && node.auxiliaryUi.messageRenderers;
      if (renderers) drop(renderers, 'upsellDialogRenderer');
      for (const k of FEED) drop(node, k);
      for (const k in node) if (has(node, k)) stack.push(node[k]);
    }
    return removed;
  };
  const everyKey = Object.fromEntries([...PLAYER, ...FEED].map((k, i) => [k, { index: i }]));
  const fixtures = {
    player: { playerAds: [1], videoDetails: { videoId: 'v' }, adSlots: [] },
    feed: { contents: [{ ...everyKey, videoRenderer: { videoId: 'keep' } }, [null, 0, '', { adSlotRenderer: 1 }]] },
    upsell: { a: { auxiliaryUi: { messageRenderers: { upsellDialogRenderer: {}, other: { adSlots: 1 } } } } },
    ssai: { streamingData: { serverStitchedAd: true, formats: [1] }, adPlacements: [] },
  };
  const compare = (label, build) => {
    const expected = build();
    const actual = build();
    const removed = referencePrune(expected);
    const blocked = window.__onlyuAds.blocked;
    window.ytInitialData = actual;
    assert.deepEqual(window.ytInitialData, expected, label + ': same output');
    assert.equal(window.__onlyuAds.blocked - blocked, removed, label + ': same count');
  };
  for (const [label, fixture] of Object.entries(fixtures)) compare(label, () => structuredClone(fixture));
  compare('frozen', () => ({
    frozen: Object.freeze({ adSlots: { adSlotRenderer: 1, keep: 2 }, keep: { playerAds: 1 } }),
    open: { adSlots: 1 },
  }));
}

// 11. Inline preview keys are removed through every hook, links stay, ad counts don't move.
{
  const card = () => ({ videoWithContextRenderer: {
    videoId: 'p',
    navigationEndpoint: { watchEndpoint: { videoId: 'p' } },
    inlinePlaybackEndpoint: { watchEndpoint: { videoId: 'p' } },
    inlinePlayerData: { x: 1 },
  } });
  const check = (label, data) => {
    const renderer = data.contents[0].videoWithContextRenderer;
    assert.equal('inlinePlaybackEndpoint' in renderer, false, label + ': inlinePlaybackEndpoint removed');
    assert.equal('inlinePlayerData' in renderer, false, label + ': inlinePlayerData removed');
    assert.deepEqual(renderer.navigationEndpoint, { watchEndpoint: { videoId: 'p' } }, label + ': link kept');
  };
  const state = window.__onlyuAds;
  const before = { pruned: state.pruned, blocked: state.blocked, previews: state.previews };

  check('JSON.parse', JSON.parse(JSON.stringify({ contents: [card()] })));
  window.ytInitialData = { contents: [card()] };
  check('ytInitialData', window.ytInitialData);
  window.ytInitialPlayerResponse = { contents: [card()] };
  check('ytInitialPlayerResponse', window.ytInitialPlayerResponse);

  // A response whose only removable keys are preview keys is still rewritten.
  window.__previewFetch = { contents: [card()] };
  const url = 'https://m.youtube.com/youtubei/v1/browse?previews';
  check('fetch', await (await window.fetch(url)).json());

  check('XHR text', xhrBody(''));
  check('XHR json', xhrBody('json'));

  function xhrBody(responseType) {
    const xhr = new window.XMLHttpRequest();
    xhr.open('POST', 'https://m.youtube.com/youtubei/v1/browse');
    xhr.send();
    const data = { contents: [card()] };
    xhr.responseType = responseType;
    if (responseType === 'json') xhr.response = data;
    else xhr.responseText = JSON.stringify(data);
    xhr.onload();
    return responseType === 'json' ? xhr.response : JSON.parse(xhr.responseText);
  }

  assert.equal(state.pruned, before.pruned, 'previews do not count as pruned responses');
  assert.equal(state.blocked, before.blocked, 'previews do not count as ads');
  assert.equal(state.previews, before.previews + 12, 'preview keys counted');
  const logs = messages.filter((m) => m.type === 'log' && /removed inline preview data/.test(m.message));
  assert.equal(logs.length, 1, 'logged once per page');
}

console.log('adblock.js harness: all checks passed');
console.log('final stats:', JSON.stringify(last));
