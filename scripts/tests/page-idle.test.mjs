// Node harness for Onlyu/Scripts/page-idle.js (docs/USERSCRIPTS.md §10).
// Run: node scripts/tests/page-idle.test.mjs Onlyu/Scripts/page-idle.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];
const running = new Map();
let nextId = 0;
const ctx = {
  setInterval: (fn, ms) => { running.set(++nextId, { fn, ms }); return nextId; },
  clearInterval: (id) => { running.delete(id); },
  webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
};
ctx.window = ctx;
vm.runInNewContext(code, ctx);
const page = ctx.__onlyuPage;
assert.ok(messages.some((m) => m.type === 'scriptInstalled' && m.script === 'page-idle' && m.version === '0.1.0'));

let fast = 0;
let slow = 0;
page.every(() => { fast += 1; }, 250);
page.every(() => { slow += 1; throw new Error('one bad timer'); }, 2000);
assert.deepEqual([...running.values()].map((t) => t.ms), [250, 2000], 'awake: timers run');

page.setIdle(true);
page.setIdle(true);
assert.equal(running.size, 0, 'idle: timers stopped');
assert.equal(page.isIdle(), true);

let late = 0;
page.every(() => { late += 1; }, 700);
assert.equal(running.size, 0, 'a timer registered while idle waits');

page.setIdle(false);
assert.deepEqual([fast, slow, late], [1, 1, 1], 'waking runs each once at once, even past a throwing one');
assert.deepEqual([...running.values()].map((t) => t.ms), [250, 2000, 700], 'and restarts them');
page.setIdle(false);
assert.deepEqual([fast, slow, late], [1, 1, 1], 'already awake: nothing runs again');
assert.equal(running.size, 3);

vm.runInNewContext(code, ctx);
assert.equal(ctx.__onlyuPage, page, 'idempotent');

console.log('page-idle.js harness: all checks passed');
