// Node harness for Onlyu/Scripts/ui-cleanup.js (docs/USERSCRIPTS.md §4).
// Run: node scripts/tests/ui-cleanup.test.mjs Onlyu/Scripts/ui-cleanup.js
// Focus: the "Open App" pill hider and the dark-theme / style injection.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];

function makeElement(opts) {
  const attrs = {};
  const node = {
    tagName: opts.tagName || 'DIV',
    textContent: opts.textContent || '',
    parentElement: null,
    rect: opts.rect || { top: 30, width: 100, height: 36 },
    visible: opts.visible !== false,
    getAttribute(name) {
      if (name === 'aria-label') return opts.ariaLabel || attrs[name] || null;
      return name in attrs ? attrs[name] : null;
    },
    setAttribute(name, value) { attrs[name] = String(value); },
    hasAttribute(name) { return name in attrs; },
    getClientRects() { return node.visible ? [{}] : []; },
    getBoundingClientRect() { return node.rect; },
    attrs,
  };
  return node;
}
function chain(parent, child) {
  child.parentElement = parent;
  return child;
}

// Header hierarchy: topbar > renderer > shape > button("Open App")
const root = makeElement({ tagName: 'HTML' });
const body = makeElement({ tagName: 'BODY' });
const topbar = chain(body, makeElement({ tagName: 'YTM-MOBILE-TOPBAR-RENDERER', rect: { top: 0, width: 393, height: 96 } }));
const renderer = chain(topbar, makeElement({ tagName: 'YT-BUTTON-RENDERER', textContent: 'Open App', rect: { top: 24, width: 104, height: 36 } }));
const shape = chain(renderer, makeElement({ tagName: 'YT-BUTTON-SHAPE', rect: { top: 24, width: 104, height: 36 } }));
const openAppButton = chain(shape, makeElement({ tagName: 'BUTTON', textContent: 'Open App', rect: { top: 24, width: 104, height: 36 } }));

const searchButton = chain(topbar, makeElement({ tagName: 'BUTTON', textContent: '', ariaLabel: 'Search', rect: { top: 24, width: 40, height: 40 } }));
const menuButton = chain(topbar, makeElement({ tagName: 'BUTTON', textContent: '', ariaLabel: 'More options', rect: { top: 24, width: 40, height: 40 } }));

// A content card whose title happens to be "Open App" but sits lower on the page: keep.
const cardLink = chain(body, makeElement({ tagName: 'A', textContent: 'Open App', rect: { top: 420, width: 180, height: 40 } }));
// A big link near the top whose text is "Open App": too wide to be the pill button: keep.
const bigTopLink = chain(body, makeElement({ tagName: 'A', textContent: 'Open App', rect: { top: 50, width: 380, height: 44 } }));
// An aria-labelled "Open in app" pill in a different wrapper: hide.
const ariaPill = chain(body, makeElement({ tagName: 'A', textContent: 'Open in app', ariaLabel: 'Open in app', rect: { top: 40, width: 120, height: 36 } }));
// A hidden/zero-size "Open App" node: keep untouched.
const zeroSize = chain(body, makeElement({ tagName: 'BUTTON', textContent: 'Open App', rect: { top: 30, width: 0, height: 0 } }));

const candidates = [renderer, shape, openAppButton, searchButton, menuButton, cardLink, bigTopLink, ariaPill, zeroSize];

const styles = [];
globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com' };
globalThis.document = {
  body,
  documentElement: root,
  head: { appendChild(node) { styles.push(node); } },
  getElementById(id) { return styles.find((s) => s.id === id) || null; },
  createElement(tag) { return { tagName: tag.toUpperCase() }; },
  querySelectorAll() { return candidates; },
  addEventListener() {},
};
globalThis.MutationObserver = class { observe() {} };
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (message) => messages.push(message) } },
};

vm.runInThisContext(code, { filename: 'ui-cleanup.js' });

// --- install -----------------------------------------------------------------
assert.ok(
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'ui-cleanup' && m.version === '0.4.0'),
  'scriptInstalled posted'
);
assert.equal(styles.length, 1, 'style injected once');
assert.ok(styles[0].textContent.includes('[data-onlyu-hidden="1"] { display: none !important; }'), 'hidden-attr rule present');
assert.ok(styles[0].textContent.includes('ytd-ad-slot-renderer'), 'ad backup selectors still present');
assert.equal(root.hasAttribute('dark'), true, 'dark attribute set');

// --- "Open App" pill hidden with its small wrappers ----------------------------
assert.equal(openAppButton.getAttribute('data-onlyu-hidden'), '1', 'button hidden');
assert.equal(shape.getAttribute('data-onlyu-hidden'), '1', 'shape wrapper hidden');
assert.equal(renderer.getAttribute('data-onlyu-hidden'), '1', 'renderer wrapper hidden');
assert.equal(topbar.getAttribute('data-onlyu-hidden'), null, 'header container NOT hidden');
assert.equal(body.getAttribute('data-onlyu-hidden'), null, 'body NOT hidden');

// --- aria-labelled variant hidden ----------------------------------------------
assert.equal(ariaPill.getAttribute('data-onlyu-hidden'), '1', 'aria "Open in app" pill hidden');

// --- non-targets untouched ------------------------------------------------------
assert.equal(searchButton.getAttribute('data-onlyu-hidden'), null, 'search button kept');
assert.equal(menuButton.getAttribute('data-onlyu-hidden'), null, 'menu button kept');
assert.equal(cardLink.getAttribute('data-onlyu-hidden'), null, 'content card titled "Open App" lower on page kept');
assert.equal(bigTopLink.getAttribute('data-onlyu-hidden'), null, 'wide top link kept');
assert.equal(zeroSize.getAttribute('data-onlyu-hidden'), null, 'zero-size node ignored');

// --- non-YouTube host does nothing on a second run -------------------------------
console.log('ui-cleanup.js harness: all checks passed');
