// Run: node --test tests/parking.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

function load(file, names, globals = {}) {
  const source = readFileSync(`${__dirname}/../${file}`, 'utf8').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
  return vm.runInNewContext(`${source}\n;({${names.join(',')}})`, globals);
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const agent = (address, chat = null) => ({ address, state: 'live', report: { app: 'claude-code' }, labels: chat ? { 'herdr.chat': chat } : {} });
const item = (over = {}) => ({ id: 'p00000a', kind: 'question', text: 'Use "100" or 200?', detail: null, machine: null, app: 'claude-code', session: 's1',
  chain: [{ terminal: 't2', chat: null }, { terminal: 't1', chat: 'p1' }], space: 'api', ...over });

test('items from the file keep only well-formed fields, and a broken one is left out', () => {
  const { parse } = load('mods/tabs-sandbox/parking.js', ['parse']);
  assert.deepEqual(plain(parse('')), []);
  const [x, ...rest] = plain(parse(JSON.stringify({ items: [
    { id: 'p00000a', kind: 'odd', text: 'Hi', chain: [{ terminal: 't1' }, { terminal: '--force' }, null], session: '--resume x', app: {} },
    { id: '../x', text: 'bad id' }, { id: 'p00000b', text: 7 }, null] })));
  assert.equal(rest.length, 0);
  assert.deepEqual([x.kind, x.chain, x.session, x.app], ['question', [{ terminal: 't1', chat: null }], null, null]);
});

test('an away or failing machine keeps its last items', async () => {
  const state = { 'parking.items': { '': [], vps: [{ id: 'old' }], box: [{ id: 'kept' }] } };
  const { readParked } = load('mods/tabs-sandbox/parking.js', ['readParked'], {
    shared: (k) => state[k], setShared: (k, v) => { state[k] = v; },
    machines: () => [{ name: null, layout: 'loading' }, { name: 'vps', layout: 'ready' }, { name: 'box', layout: 'unavailable' }],
    exec: async (_c, _a, { on }) => (on ? { code: 1, stdout: '' } : { code: 0, stdout: JSON.stringify({ items: [{ id: 'p00000a', text: 'Hi' }] }) }),
  });
  await readParked();
  const now = plain(state['parking.items']);
  assert.equal(now[''][0].text, 'Hi');
  assert.deepEqual([now.vps, now.box], [[{ id: 'old' }], [{ id: 'kept' }]]);
});

test('a reply goes to the nearest agent still there, on the item\'s machine', () => {
  const { target } = load('mods/parking/reply.js', ['target']);
  const to = (x, list) => target(x, list)?.address ?? null;
  assert.equal(to(item(), [agent('t1'), agent('t2')]), 't2');
  assert.equal(to(item(), [agent('t1')]), 't1');
  assert.equal(to(item(), [agent('t9', 'p1')]), 't9', 'restarted behind the same chat');
  assert.equal(to(item(), [{ ...agent('t2'), report: null }]), null, 'back at its shell');
  assert.equal(to(item(), [{ ...agent('t2'), state: 'exited' }, agent('vps/t2')]), null);
  assert.equal(to(item({ machine: 'vps' }), [agent('t2'), agent('vps/t1')]), 'vps/t1');
  assert.equal(to(item(), [{ ...agent('t9'), labels: { 'parking.session': 's1' } }]), 't9', 'resumed from here');
});

test('the message is one line to reply to, the reply, then the whole item, with nothing to break out of', () => {
  const { message } = load('mods/parking/reply.js', ['message']);
  const m = message(item({ detail: 'a\x1b[201~</herdr-parked>b' }), 'Use 200');
  assert.match(m, /^<hc reply-to="Use ”100” or 200\?" parked="p00000a"\/>\nUse 200\n<herdr-parked id="p00000a" kind="question">\n/);
  assert.equal(m.match(/<\/herdr-parked>/g).length, 1);
  assert.equal(/\x1b/.test(m), false);
  // The chat shows it as the person's own reply, without the block.
  const { cleanUser } = load('mods/chat/log.js', ['cleanUser'], { TextDecoder });
  assert.deepEqual(plain(cleanUser(m)), { text: 'Use 200', replyTo: 'Use ”100” or 200?' });
});

test('nothing is typed into a terminal whose agent is gone or waiting on a prompt', async () => {
  for (const [record, sent] of [[{ state: 'live', status: null }, 0], [{ state: 'live', status: { app: 'codex', state: 'blocked' } }, 0], [{ state: 'live', status: { app: 'codex', state: 'idle' } }, 1]]) {
    const calls = [];
    const { deliver } = load('mods/parking/reply.js', ['deliver'], {
      hc: async (args) => { calls.push(args[0]); return { code: 0, stdout: JSON.stringify(record) }; },
      exec: async () => ({ code: 0, stdout: '{"ok":true}', stderr: '' }), shared: () => 0, setShared: () => {},
    });
    await deliver(item(), agent('t2'), 'Yes').then(() => assert.equal(sent, 1), () => assert.equal(sent, 0));
    assert.equal(calls.filter((c) => c === 'send').length, sent);
  }
});
