const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const bank = {
  papers: [{ id: 1, title: '试卷', question_count: 1 }],
  questions: [{ id: 1, paper_id: 1, q_no: 1, options: { A: '甲', B: '乙' }, answer: ['A'] }],
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const key = id => 'pmp_studio_v1::user::' + id;
const pinKey = id => 'pmp_studio_v1::pin::' + id;
const reply = data => ({ ok: true, json: async () => data });

function server() {
  const rows = new Map();
  const saves = [];
  return {
    rows, saves,
    async rpc(fn, { p_user_id: id, p_pin: pin, p_payload: payload }) {
      const row = rows.get(id);
      if (row && row.pin !== pin) return reply({ ok: false, error: 'PIN 错误' });
      if (fn === 'sync_load') {
        const result = reply({ ok: true, exists: !!row, payload: row?.payload, updated_at: row?.updated_at });
        await this.afterLoad?.();
        return result;
      }
      assert.equal(fn, 'sync_save');
      await this.beforeSave?.(payload);
      if (this.dropWrite) return reply({ ok: true });
      const prior = rows.get(id)?.payload.reset_id;
      if (prior && (!payload.reset_id || prior !== (payload.reset_from ?? payload.reset_id))) {
        return reply({ ok: false, error: 'stale progress after reset' });
      }
      delete payload.reset_from;
      saves.push(id);
      rows.set(id, { pin, payload, updated_at: new Date().toISOString() });
      return reply({ ok: true });
    },
  };
}

// Separate browser globals, clocks and storage. Only the simulated RPC server is shared.
async function device(cloud, { id = 'probe', url, bankData = bank, storage = id ? new Map([[pinKey(id), '1234']]) : new Map(), skew = 0, config } = {}) {
  const elements = new Map();
  const timers = new Map();
  const messages = [];
  function element() {
    const listeners = {};
    const classes = new Set();
    return {
      hidden: true, style: {}, value: '',
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (n, force) => {
          const on = force === undefined ? !classes.has(n) : !!force;
          if (on) classes.add(n); else classes.delete(n);
          return on;
        },
        contains: n => classes.has(n),
      },
      appendChild(el) { messages.push(el.textContent); }, remove() {}, querySelector: element,
      setAttribute() {}, focus() {},
      addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
      fire(name, event) { return Promise.all((listeners[name] || []).map(fn => fn(event))); },
    };
  }
  function $(name) {
    if (!elements.has(name)) elements.set(name, element());
    return elements.get(name);
  }
  const location = new URL(url ?? ('https://example.test/app/' + (id ? '?u=' + encodeURIComponent(id) : '')));
  const window = { ...element(), PMP_STATIC_MODE: true, location, history: { replaceState(_s, _t, next) { if (next) location.href = new URL(next, location.href).href; } }, scrollTo() {} };
  const document = {
    ...element(), visibilityState: 'visible', body: element(), getElementById: $, createElement: element,
    currentScript: { src: 'https://example.test/app.js?v=1234abcd' },
    querySelectorAll: () => [], querySelector: () => null,
  };
  const click = (name, dataset = {}) => $(name).fire('click', {
    target: {
      closest: (sel) => {
        const m = typeof sel === 'string' && sel.match(/^\[data-([a-z0-9-]+)\]$/i);
        if (m) {
          const camel = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return camel in dataset ? { dataset } : null;
        }
        return { dataset };
      },
    },
  });
  const page = {
    $, storage, messages, window, document, click,
    read: (uid = id) => JSON.parse(storage.get(key(uid)) || '{}'),
    async runTimers() {
      for (const [fn, ms] of [...timers]) {
        if (ms <= 1000 && timers.delete(fn)) fn();
      }
      await tick();
    },
    async practice() {
      await click('paper-grid', { id: '1', action: 'practice' });
      await tick();
    },
    async answer() {
      await this.practice();
      await click('options-list', { opt: 'B' });
      await tick();
      assert.equal(this.read().stats?.[1]?.total_attempts, 1, messages.join(','));
      assert.match($('sheet-grid').innerHTML, /is-wrong/, messages.join(','));
      await this.runTimers();
    },
    async reset() {
      await click('btn-user-profile');
      await click('btn-reset-user-data');
      await tick();
    },
    async connect(pin = '1234') {
      await click('btn-user-profile');
      $('user-pin-input').value = pin;
      await click('btn-cloud-connect');
      await tick();
    },
  };
  vm.runInNewContext(source, {
    window, document, URL, URLSearchParams, crypto, TextEncoder, confirm: () => true,
    Date: class extends Date { static now() { return Date.now() + skew; } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    setInterval(fn, ms) { page.interval = fn; }, clearInterval() {},
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: k => storage.delete(k),
    },
    async fetch(url, opts) {
      if (url === './data/bank.json') return reply(bankData);
      if (url === './cloud_sync.json') {
        await config?.();
        return reply({ url: 'https://example.test', anon_key: 'public' });
      }
      if (page.offline) throw Error('offline');
      if (opts.keepalive && Buffer.byteLength(opts.body) > 65536) throw Error('keepalive quota');
      return cloud.rpc(url.split('/').pop(), JSON.parse(opts.body));
    },
  });
  await tick();
  return page;
}

function assertEmpty(data) {
  assert.deepEqual(data.stats, {});
  assert.deepEqual(data.meta, {});
  assert.deepEqual(data.exams, []);
  assert.equal(data.next_exam_id, 1);
}

test('PC 10 minutes ahead, phone resets, both reload, no stale upload', async () => {
  const cloud = server();
  const pc = await device(cloud, { skew: 600000 });
  await pc.answer();
  const phone = await device(cloud);
  assert.equal(phone.read().stats[1].total_attempts, 1);
  await phone.reset();
  assertEmpty(cloud.rows.get('probe').payload);
  const reloaded = await device(cloud, { storage: phone.storage });
  assertEmpty(reloaded.read());
  const count = cloud.saves.length;
  await pc.connect();
  assertEmpty(pc.read());
  assert.equal(cloud.saves.length, count);
  assert.match(pc.$('paper-grid').innerHTML, /已练 0 \/ 1/);
  await reloaded.connect();
  assertEmpty(reloaded.read());
});

test('reset during startup before configuration resolves', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.answer();
  const gate = Promise.withResolvers();
  const phone = await device(cloud, { config: () => gate.promise, skew: -600000 });
  const reset = phone.reset();
  await tick();
  gate.resolve();
  await reset;
  assertEmpty(phone.read());
  assertEmpty(cloud.rows.get('probe').payload);
});

test('late pull cannot put pre-reset progress back', async () => {
  const cloud = server();
  const phone = await device(cloud, { skew: -600000 });
  await phone.answer();
  const gate = Promise.withResolvers();
  cloud.afterLoad = () => gate.promise;
  const pull = phone.connect();
  await tick();
  const reset = phone.reset();
  await tick();
  gate.resolve();
  await Promise.all([pull, reset]);
  assertEmpty(phone.read());
  assertEmpty(cloud.rows.get('probe').payload);
});

test('failed reset survives reload while cloud still holds the old row', async () => {
  const cloud = server();
  const phone = await device(cloud, { skew: -600000 });
  await phone.answer();
  phone.offline = true;
  await phone.reset();
  assertEmpty(phone.read());
  assert.ok(cloud.rows.get('probe').payload.stats[1]);
  const fresh = await device(cloud, { storage: phone.storage, skew: -600000 });
  assertEmpty(fresh.read());
  assertEmpty(cloud.rows.get('probe').payload);
});

test('wrong PIN cannot bind or overwrite records', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.answer();
  const phone = await device(cloud, { storage: new Map() });
  const count = cloud.saves.length;
  await phone.connect('4321');
  assert.equal(phone.storage.has(pinKey('probe')), false);
  assert.equal(phone.storage.has(key('probe')), false);
  assert.equal(cloud.saves.length, count);
  assert.match(phone.$('cloud-sync-detail').textContent, /PIN/);
});

test('offline edit uploads on reconnect even with slow phone clock', async () => {
  const cloud = server();
  const phone = await device(cloud, { skew: -600000 });
  phone.offline = true;
  await phone.answer();
  phone.offline = false;
  await phone.window.fire('online');
  await tick();
  assert.equal(cloud.rows.get('probe').payload.stats[1]?.total_attempts, 1);
});

test('refresh while reset save is still on the wire, then focus or visible PC applies reset', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.answer();
  assert.match(pc.$('sheet-grid').innerHTML, /is-wrong/);
  const phone = await device(cloud);
  const gate = Promise.withResolvers();
  cloud.beforeSave = () => {
    cloud.beforeSave = null;
    return gate.promise;
  };
  const pending = phone.reset();
  await tick();
  assertEmpty(phone.read());
  assert.equal(phone.read()._pending, 'reset');
  assert.ok(cloud.rows.get('probe').payload.stats[1]);
  const fresh = await device(cloud, { storage: phone.storage });
  assertEmpty(fresh.read());
  assertEmpty(cloud.rows.get('probe').payload);
  gate.resolve();
  await pending;
  await pc.window.fire('focus');
  await pc.document.fire('visibilitychange');
  await tick();
  assertEmpty(pc.read());
  assert.equal(pc.$('verdict-banner').hidden, true);
  assert.doesNotMatch(pc.$('sheet-grid').innerHTML, /is-wrong/);
  assert.equal(pc.$('stat-wrong').textContent, 0);
  assert.equal(fresh.read()._pending, undefined);
});

test('in-flight save followed by reset on same device is serialized', async () => {
  const cloud = server();
  const phone = await device(cloud);
  const gate = Promise.withResolvers();
  cloud.beforeSave = () => gate.promise;
  await phone.answer();
  const reset = phone.reset();
  await tick();
  await phone.window.fire('focus');
  await phone.window.fire('pagehide');
  assert.equal(cloud.saves.length, 1);
  gate.resolve();
  await reset;
  assertEmpty(cloud.rows.get('probe').payload);
  assertEmpty(phone.read());
  assert.equal(cloud.saves.length, 3);
});

test('an offline PC with an older reset ID cannot revive pre-clear data', async () => {
  const cloud = server();
  const phone = await device(cloud);
  await phone.reset();
  const pc = await device(cloud);
  pc.offline = true;
  await pc.answer();
  await phone.reset();
  pc.offline = false;
  await pc.window.fire('online');
  await tick();
  assertEmpty(pc.read());
  assertEmpty(cloud.rows.get('probe').payload);
  await pc.answer();
  assert.equal(cloud.rows.get('probe').payload.stats[1].total_attempts, 1);
  assert.equal(pc.read().reset_id, phone.read().reset_id);
});

test('a delayed write from another PC is rejected by the reset guard, PC reconciles on next pull', async () => {
  const cloud = server();
  const phone = await device(cloud);
  const pc = await device(cloud);
  const gate = Promise.withResolvers();
  cloud.beforeSave = payload => payload.stats[1] ? gate.promise : undefined;
  await pc.answer();
  await phone.reset();
  gate.resolve();
  await tick();
  assert.match(pc.$('cloud-sync-detail').textContent, /stale progress/);
  assertEmpty(cloud.rows.get('probe').payload);
  pc.interval();
  await tick();
  assertEmpty(pc.read());
});

test('clean cached legacy progress never wins over an existing empty object, even without timestamps', async () => {
  const cloud = server();
  cloud.rows.set('probe', { pin: '1234', payload: {} });
  const storage = new Map([
    [pinKey('probe'), '1234'],
    [key('probe'), JSON.stringify({ meta: { 1: { user_note: 'old' } }, client_updated_at: 9999999999999 })],
  ]);
  const pc = await device(cloud, { storage });
  assertEmpty(pc.read());
  assert.equal(cloud.saves.length, 0);
});

test('config failure is retried, pending reset persists until success', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.answer();
  let offline = true;
  const phone = await device(cloud, { config: () => { if (offline) throw Error('no config'); } });
  await phone.reset();
  assert.equal(phone.read()._pending, 'reset');
  assert.ok(cloud.rows.get('probe').payload.stats[1]);
  offline = false;
  await phone.window.fire('online');
  await tick();
  assertEmpty(cloud.rows.get('probe').payload);
  assert.equal(phone.read()._pending, undefined);
});

test('wrongbook and dashboard refresh when foreground polling sees a reset', async () => {
  const cloud = server();
  const phone = await device(cloud);
  await phone.answer();
  const pc = await device(cloud);
  await pc.click('stat-wrong-card');
  await tick();
  assert.equal(pc.$('wb-empty').hidden, true);
  assert.equal(pc.$('stat-wrong').textContent, 1);
  await phone.reset();
  pc.interval();
  await tick();
  assert.equal(pc.$('wb-empty').hidden, false);
  assert.equal(pc.$('nav-wrong-badge').hidden, true);
  assert.match(pc.$('paper-grid').innerHTML, /已练 0 \/ 1/);
});

test('special IDs round-trip, edited ID or PIN cannot reset the active profile', async () => {
  const cloud = server();
  const id = '__测 +&%#/"<>😀__';
  const phone = await device(cloud, { id });
  await phone.answer();
  await phone.click('btn-user-profile');
  assert.equal(phone.$('sync-build').textContent, '1234abcd');
  assert.equal(new URL(phone.$('user-share-url').textContent).searchParams.get('u'), id);
  assert.doesNotMatch(phone.$('user-local-list').innerHTML, /"<>/);
  phone.$('user-id-input').value = 'other';
  await phone.$('user-id-input').fire('input');
  assert.equal(phone.$('user-pin-input').value, '');
  await phone.click('btn-reset-user-data');
  await phone.click('btn-user-profile');
  phone.$('user-pin-input').value = '4321';
  await phone.click('btn-reset-user-data');
  assert.equal(phone.read().stats[1].total_attempts, 1);
  assert.equal(cloud.rows.size, 1);
  assert.equal(cloud.rows.get(id).payload.stats[1].total_attempts, 1);
});

test('a late response cannot restore a disconnected PIN or change another profile', async () => {
  const cloud = server();
  const pc = await device(cloud);
  const gate = Promise.withResolvers();
  cloud.afterLoad = () => gate.promise;
  const pull = pc.connect();
  await tick();
  await pc.click('btn-cloud-disconnect');
  pc.$('user-id-input').value = 'other';
  await pc.click('btn-switch-user');
  gate.resolve();
  await pull;
  assert.equal(pc.storage.has(pinKey('probe')), false);
  assert.equal(pc.$('user-pill-label').textContent, '用户中心');
  assert.match(pc.$('ai-status-text').textContent, /other/);
  assert.equal(pc.$('cloud-sync-badge').textContent, '未开启');
});

test('large notes flush without keepalive quota and delayed notes cannot undo reset', async () => {
  const cloud = server();
  const phone = await device(cloud);
  await phone.answer();
  const note = phone.$('q-note-input');
  note.value = '中'.repeat(24000);
  await note.fire('input');
  await tick();
  await phone.window.fire('pagehide');
  await tick();
  assert.equal(cloud.rows.get('probe').payload.meta[1].user_note, note.value);
  note.value = 'old';
  await note.fire('input');
  await phone.reset();
  await phone.runTimers();
  assertEmpty(phone.read());
  assertEmpty(cloud.rows.get('probe').payload);
});

test('reset success requires readback, not just an OK save response', async () => {
  const cloud = server();
  const phone = await device(cloud);
  await phone.answer();
  cloud.dropWrite = true;
  await phone.reset();
  assertEmpty(phone.read());
  assert.equal(phone.read()._pending, 'reset');
  assert.match(phone.$('cloud-sync-detail').textContent, /待上传/);
  cloud.dropWrite = false;
  await phone.window.fire('online');
  await tick();
  assertEmpty(cloud.rows.get('probe').payload);
  assert.equal(phone.read()._pending, undefined);
});

test('switch during debounce flushes only the outgoing ID and keeps the new ID active', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.practice();
  await pc.click('options-list', { opt: 'B' });
  await tick();
  await pc.click('btn-user-profile');
  pc.$('user-id-input').value = 'second';
  await pc.click('btn-switch-user');
  await pc.runTimers();
  assert.equal(cloud.rows.get('probe').payload.stats[1]?.total_attempts, 1);
  assert.equal(cloud.rows.has('second'), false);
  assert.equal(pc.$('user-pill-label').textContent, '用户中心');
  assert.match(pc.$('ai-status-text').textContent, /second/);
  assert.equal(pc.$('cloud-sync-badge').textContent, '未开启');
  assert.equal(pc.$('stat-practiced').textContent, 0);
});

test('fresh root URL visitor is locked in an empty mandatory login gate', async () => {
  const cloud = server();
  const visitor = await device(cloud, { id: null, url: 'https://example.test/app/', storage: new Map() });
  assert.equal(visitor.$('modal-user').hidden, false);
  assert.equal(visitor.$('modal-user').classList.contains('is-auth-gate'), true);
  assert.equal(visitor.$('btn-close-user-modal').hidden, true);
  assert.equal(visitor.$('user-gate-banner').hidden, false);
  assert.equal(visitor.$('user-auth-panel').hidden, false);
  assert.equal(visitor.$('user-account-card').hidden, true);
  assert.equal(visitor.$('user-logged-in-sections').hidden, true);
  assert.equal(visitor.$('user-id-input').value, '');
  assert.equal(visitor.$('user-pin-input').value, '');
  assert.equal(visitor.$('user-local-list').innerHTML, '');
  assert.equal(visitor.$('user-share-url').textContent, '—');
  assert.equal(visitor.$('stat-total-q').textContent, '—');
  // Backdrop click cannot dismiss mandatory login gate.
  await visitor.$('modal-user').fire('click', { target: visitor.$('modal-user') });
  assert.equal(visitor.$('modal-user').hidden, false);
  await visitor.click('btn-close-user-modal');
  assert.equal(visitor.$('modal-user').hidden, false);
});

test('login and register tabs are separate with auto username existence check and hidden password box after login', async () => {
  const cloud = server();
  const alice = await device(cloud, { id: null, url: 'https://example.test/app/', storage: new Map() });
  // Empty username is rejected.
  alice.$('user-id-input').value = '   ';
  alice.$('user-pin-input').value = '5678';
  await alice.click('btn-cloud-connect');
  await tick();
  assert.equal(alice.$('modal-user').hidden, false);
  assert.equal(cloud.rows.size, 0);

  // Default tab is login: nonexistent username must NOT auto-register.
  assert.equal(alice.$('tab-auth-login').classList.contains('is-active'), true);
  assert.equal(alice.$('btn-cloud-connect').textContent, '登录');
  alice.$('user-id-input').value = 'alice';
  alice.$('user-pin-input').value = '5678';
  await alice.click('btn-cloud-connect');
  await tick();
  assert.equal(alice.$('modal-user').hidden, false);
  assert.equal(cloud.rows.size, 0);
  assert.match(alice.$('cloud-sync-detail').textContent, /尚未注册/);

  // Switch to register tab: auto-check reports available username.
  await alice.click('tab-auth-register');
  await tick();
  assert.equal(alice.$('tab-auth-register').classList.contains('is-active'), true);
  assert.equal(alice.$('btn-cloud-connect').textContent, '注册并开始刷题');
  assert.equal(alice.$('user-id-check-hint').hidden, false);
  assert.equal(alice.$('user-id-check-text').textContent, '用户名可用');
  assert.equal(alice.$('btn-switch-to-login').hidden, true);
  assert.equal(alice.$('btn-cloud-connect').disabled, false);

  // Register alice + password creates cloud row and unlocks app.
  alice.$('user-pin-input').value = '5678';
  await alice.click('btn-cloud-connect');
  await tick();
  assert.equal(alice.$('modal-user').hidden, true);
  assert.equal(alice.$('user-pin-input').value, '');
  assert.equal(alice.storage.get(pinKey('alice')), '5678');
  assert.equal(alice.storage.get('pmp_active_user_id'), 'alice');
  assert.ok(cloud.rows.has('alice'));
  assert.match(alice.$('ai-status-text').textContent, /alice/);

  // Reopening User Center while logged in hides the password/auth panel completely.
  await alice.click('btn-user-profile');
  assert.equal(alice.$('user-pin-input').value, '');
  assert.equal(alice.$('modal-user').classList.contains('is-auth-gate'), false);
  assert.equal(alice.$('user-auth-panel').hidden, true);
  assert.equal(alice.$('user-account-card').hidden, false);
  assert.equal(alice.$('user-current-name').textContent, 'alice');
  assert.equal(alice.$('btn-close-user-modal').hidden, false);
  assert.equal(alice.$('user-logged-in-sections').hidden, false);

  // Second visitor switches to register tab and types existing username "alice".
  const other = await device(cloud, { id: null, url: 'https://example.test/app/', storage: new Map() });
  await other.click('tab-auth-register');
  other.$('user-id-input').value = 'alice';
  await other.$('user-id-input').fire('input');
  await other.runTimers();
  await tick();
  assert.equal(other.$('user-id-check-hint').hidden, false);
  assert.equal(other.$('user-id-check-text').textContent, '用户名已存在请更换用户名或直接登录');
  assert.equal(other.$('btn-switch-to-login').hidden, false);
  assert.equal(other.$('btn-cloud-connect').disabled, true);

  // Attempted register submit while username exists is blocked.
  other.$('user-pin-input').value = '9999';
  await other.click('btn-cloud-connect');
  await tick();
  assert.equal(other.$('modal-user').hidden, false);
  assert.equal(cloud.rows.get('alice').pin, '5678');

  // Click inline "去登录" switches to login tab keeping username "alice".
  await other.click('btn-switch-to-login');
  assert.equal(other.$('tab-auth-login').classList.contains('is-active'), true);
  assert.equal(other.$('user-id-input').value, 'alice');
  assert.equal(other.$('user-id-check-hint').hidden, true);
  assert.equal(other.$('btn-cloud-connect').disabled, false);

  // Wrong password stays locked with PIN error; right password logs in.
  other.$('user-pin-input').value = '9999';
  await other.click('btn-cloud-connect');
  await tick();
  assert.equal(other.$('modal-user').hidden, false);
  assert.equal(other.$('modal-user').classList.contains('is-auth-gate'), true);
  assert.equal(other.storage.has(pinKey('alice')), false);
  assert.match(other.$('cloud-sync-detail').textContent, /PIN/);

  other.$('user-pin-input').value = '5678';
  await other.click('btn-cloud-connect');
  await tick();
  assert.equal(other.$('modal-user').hidden, true);
  assert.equal(other.storage.get(pinKey('alice')), '5678');
});

test('logout clears saved PIN and active user and locks back to an empty login gate', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.answer();
  assert.equal(pc.storage.get(pinKey('probe')), '1234');
  await pc.click('btn-user-profile');
  assert.equal(pc.$('user-pin-input').value, '');
  await pc.click('btn-cloud-disconnect');
  await tick();
  assert.equal(pc.storage.has(pinKey('probe')), false);
  assert.equal(pc.storage.has('pmp_active_user_id'), false);
  assert.equal(pc.window.location.searchParams.has('u'), false);
  assert.equal(pc.$('modal-user').hidden, false);
  assert.equal(pc.$('modal-user').classList.contains('is-auth-gate'), true);
  assert.equal(pc.$('btn-close-user-modal').hidden, true);
  assert.equal(pc.$('user-auth-panel').hidden, false);
  assert.equal(pc.$('user-account-card').hidden, true);
  assert.equal(pc.$('user-logged-in-sections').hidden, true);
  assert.equal(pc.$('user-id-input').value, '');
  assert.equal(pc.$('user-pin-input').value, '');
  assert.equal(pc.$('stat-total-q').textContent, '—');
  assert.equal(pc.$('nav-wrong-badge').hidden, true);
});

test('recite mode shows answers, explanations, and saves notes without recording attempts', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.click('paper-grid', { id: '1', action: 'recite' });
  await tick();
  assert.equal(pc.$('verdict-banner').hidden, false);
  assert.equal(pc.$('study-panels').hidden, false);
  assert.match(pc.$('verdict-main').textContent, /正确答案：A/);
  assert.match(pc.$('options-list').innerHTML, /is-correct/);
  assert.equal(pc.read().stats[1], undefined);

  // Clicking option in recite mode does not submit an attempt
  await pc.click('options-list', { opt: 'B' });
  await tick();
  assert.equal(pc.read().stats[1], undefined);

  // Saving personal note works and syncs
  pc.$('q-note-input').value = '背题笔记：记住 A 选项';
  await pc.$('q-note-input').fire('input');
  await tick();
  await pc.runTimers();
  assert.equal(pc.read().meta[1].user_note, '背题笔记：记住 A 选项');
  assert.equal(cloud.rows.get('probe').payload.meta[1].user_note, '背题笔记：记住 A 选项');
});

test('wrongbook note button opens recite mode with note editor visible', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.answer();
  await pc.click('stat-wrong-card');
  await tick();
  assert.match(pc.$('wb-list').innerHTML, /data-wb-note="1"/);
  await pc.click('wb-list', { wbNote: '1' });
  await tick();
  assert.equal(pc.$('verdict-banner').hidden, false);
  assert.equal(pc.$('study-panels').hidden, false);
  assert.match(pc.$('study-mode-label').textContent, /错题记笔记/);
  assert.match(pc.$('verdict-main').textContent, /正确答案：A/);
  assert.match(pc.$('verdict-main').textContent, /上次错选：B/);
});

test('free notes create, edit, sync across devices, delete, and clear on reset', async () => {
  const cloud = server();
  const pc = await device(cloud);
  // Create free note via modal
  await pc.click('btn-new-free-note');
  pc.$('free-note-title').value = '变更控制';
  pc.$('free-note-content').value = '先评估影响再走 CCB';
  await pc.click('btn-save-free-note');
  await tick();
  await pc.runTimers();
  assert.equal(pc.$('modal-free-note').hidden, true);
  assert.equal(pc.read().free_notes.length, 1);
  assert.equal(cloud.rows.get('probe').payload.free_notes[0].title, '变更控制');
  assert.equal(pc.$('notes-free-count').textContent, 1);
  assert.match(pc.$('notes-free-list').innerHTML, /变更控制/);

  // Phone loads synced free note
  const phone = await device(cloud);
  assert.equal(phone.read().free_notes.length, 1);
  assert.equal(phone.read().free_notes[0].content, '先评估影响再走 CCB');

  // Edit free note on PC and verify sync
  await pc.click('notes-free-list', { editFreeNote: '1' });
  pc.$('free-note-content').value = '更新后：先分析影响，再提交变更请求';
  await pc.click('btn-save-free-note');
  await tick();
  await pc.runTimers();
  assert.equal(cloud.rows.get('probe').payload.free_notes[0].content, '更新后：先分析影响，再提交变更请求');

  // Delete free note on PC
  await pc.click('notes-free-list', { delFreeNote: '1' });
  await tick();
  await pc.runTimers();
  assert.equal(pc.read().free_notes.length, 0);
  assert.equal(cloud.rows.get('probe').payload.free_notes.length, 0);

  // Create again then verify reset clears free notes too
  await pc.click('btn-new-free-note');
  pc.$('free-note-title').value = '临时笔记';
  pc.$('free-note-content').value = '清空后应消失';
  await pc.click('btn-save-free-note');
  await tick();
  await pc.runTimers();
  assert.equal(cloud.rows.get('probe').payload.free_notes.length, 1);
  await pc.reset();
  assertEmpty(cloud.rows.get('probe').payload);
  assert.deepEqual(cloud.rows.get('probe').payload.free_notes, []);
});

test('repeated wrong answers accumulate wrong_count and wrongbook sorts desc/asc with toggle', async () => {
  const cloud = server();
  const twoQBank = {
    papers: [{ id: 1, title: '双题测试卷', question_count: 2 }],
    questions: [
      { id: 1, paper_id: 1, q_no: 1, stem: 'Q1_MARKER', options: { A: '甲', B: '乙' }, answer: ['A'] },
      { id: 2, paper_id: 1, q_no: 2, stem: 'Q2_MARKER', options: { A: '甲', B: '乙' }, answer: ['B'] },
    ],
  };
  const pc = await device(cloud, { bankData: twoQBank });

  // Answer Q1 wrongly twice across separate practice sessions, Q2 wrongly once.
  await pc.practice();
  await pc.click('options-list', { opt: 'B' });
  await tick();
  await pc.click('btn-next-q');
  await tick();
  await pc.click('options-list', { opt: 'A' });
  await tick();
  await pc.practice();
  await pc.click('options-list', { opt: 'B' });
  await tick();
  assert.equal(pc.read().stats[1].wrong_count, 2);
  assert.equal(pc.read().stats[2].wrong_count, 1);
  assert.match(pc.$('q-wrong-tag').textContent, /错 2 次/);

  // Open wrongbook: default sort is descending (Q1: 2 before Q2: 1).
  await pc.click('stat-wrong-card');
  await tick();
  assert.match(pc.$('btn-wb-sort').textContent, /倒序/);
  let html = pc.$('wb-list').innerHTML;
  assert.ok(html.indexOf('Q1_MARKER') < html.indexOf('Q2_MARKER'), 'expected Q1 before Q2 in desc order');

  // Toggle to ascending (Q2: 1 before Q1: 2).
  await pc.click('btn-wb-sort');
  await tick();
  assert.match(pc.$('btn-wb-sort').textContent, /顺序/);
  html = pc.$('wb-list').innerHTML;
  assert.ok(html.indexOf('Q2_MARKER') < html.indexOf('Q1_MARKER'), 'expected Q2 before Q1 in asc order');

  // Toggle back to descending.
  await pc.click('btn-wb-sort');
  await tick();
  assert.match(pc.$('btn-wb-sort').textContent, /倒序/);
  html = pc.$('wb-list').innerHTML;
  assert.ok(html.indexOf('Q1_MARKER') < html.indexOf('Q2_MARKER'), 'expected Q1 before Q2 again in desc order');
});

test('unfinished practice mode syncs checkpoint across PC and phone and prompts continue vs restart', async () => {
  const cloud = server();
  const twoQBank = {
    papers: [{ id: 1, title: '双题进度卷', question_count: 2 }],
    questions: [
      { id: 1, paper_id: 1, q_no: 1, stem: 'Q1_STEM', options: { A: '甲', B: '乙' }, answer: ['A'] },
      { id: 2, paper_id: 1, q_no: 2, stem: 'Q2_STEM', options: { A: '甲', B: '乙' }, answer: ['B'] },
    ],
  };
  const pc = await device(cloud, { bankData: twoQBank });

  // PC starts practice, answers Q1 only (1/2 unfinished), exits and syncs to cloud.
  await pc.practice();
  await pc.click('options-list', { opt: 'A' });
  await tick();
  assert.equal(pc.$('verdict-banner').hidden, false);
  await pc.click('btn-exit-study');
  await tick();
  await pc.runTimers();
  assert.ok(cloud.rows.get('probe').payload.checkpoints['practice:paper:1']);

  // Brand-new phone device (empty local cache except PIN) pulls checkpoint from Supabase.
  const phone = await device(cloud, { bankData: twoQBank });
  await phone.practice();
  assert.equal(phone.$('modal-resume-mode').hidden, false);
  assert.match(phone.$('resume-modal-title').textContent, /练习模式/);
  assert.match(phone.$('resume-modal-desc').textContent, /已答 1 \/ 2 题/);

  // Continue on phone restores Q1 answered result.
  await phone.click('btn-resume-continue');
  await tick();
  assert.equal(phone.$('modal-resume-mode').hidden, true);
  assert.equal(phone.$('verdict-banner').hidden, false);
  assert.equal(phone.$('q-stem').textContent, 'Q1_STEM');

  // Finish Q2 on phone (2/2 completed) -> checkpoint auto-clears in cloud.
  await phone.click('btn-next-q');
  await tick();
  await phone.click('options-list', { opt: 'B' });
  await tick();
  await phone.runTimers();
  assert.equal(cloud.rows.get('probe').payload.checkpoints['practice:paper:1'], undefined);
  await phone.click('btn-exit-study');
  await tick();
  await phone.practice();
  assert.equal(phone.$('modal-resume-mode').hidden, true);

  // Create partial progress, reopen, choose Restart -> starts clean at Q1 unanswered.
  await phone.click('options-list', { opt: 'A' });
  await tick();
  await phone.click('btn-exit-study');
  await tick();
  await phone.practice();
  assert.equal(phone.$('modal-resume-mode').hidden, false);
  await phone.click('btn-resume-restart');
  await tick();
  assert.equal(phone.$('modal-resume-mode').hidden, true);
  assert.equal(phone.$('q-stem').textContent, 'Q1_STEM');
  assert.equal(phone.$('verdict-banner').hidden, true);
});

test('unfinished recite and exam modes sync checkpoints across PC and phone and clear on reset', async () => {
  const cloud = server();
  const twoQBank = {
    papers: [{ id: 1, title: '双题综合卷', question_count: 2 }],
    questions: [
      { id: 1, paper_id: 1, q_no: 1, stem: 'Q1_STEM', options: { A: '甲', B: '乙' }, answer: ['A'] },
      { id: 2, paper_id: 1, q_no: 2, stem: 'Q2_STEM', options: { A: '甲', B: '乙' }, answer: ['B'] },
    ],
  };
  const pc = await device(cloud, { bankData: twoQBank });

  // Recite mode on PC: move to Q2, exit, sync -> brand-new phone resumes at Q2.
  await pc.click('paper-grid', { id: '1', action: 'recite' });
  await tick();
  await pc.click('btn-next-q');
  await tick();
  assert.match(pc.$('q-no-badge').textContent, /第 2 题/);
  await pc.click('btn-exit-study');
  await tick();
  await pc.runTimers();
  assert.ok(cloud.rows.get('probe').payload.checkpoints['recite:paper:1']);

  const phone = await device(cloud, { bankData: twoQBank });
  await phone.click('paper-grid', { id: '1', action: 'recite' });
  await tick();
  assert.equal(phone.$('modal-resume-mode').hidden, false);
  assert.match(phone.$('resume-modal-title').textContent, /背题模式/);
  await phone.click('btn-resume-continue');
  await tick();
  assert.match(phone.$('q-no-badge').textContent, /第 2 题/);

  // Exam mode on PC: start exam, pick option A on Q1, exit, sync -> phone resumes exam draft.
  await pc.click('paper-grid', { id: '1', action: 'exam', count: '2', title: '双题综合卷' });
  pc.$('exam-duration-min').value = '10';
  await pc.click('btn-confirm-start-exam');
  await tick();
  await pc.click('options-list', { opt: 'A' });
  await tick();
  assert.match(pc.$('options-list').innerHTML, /is-selected/);
  await pc.click('btn-exit-study');
  await tick();
  await pc.runTimers();
  assert.ok(cloud.rows.get('probe').payload.checkpoints['exam:paper:1']);

  const phone2 = await device(cloud, { bankData: twoQBank });
  await phone2.click('paper-grid', { id: '1', action: 'exam', count: '2', title: '双题综合卷' });
  await tick();
  assert.equal(phone2.$('modal-resume-mode').hidden, false);
  assert.match(phone2.$('resume-modal-title').textContent, /模拟考试/);
  assert.match(phone2.$('resume-modal-desc').textContent, /已答 1 \/ 2 题/);
  await phone2.click('btn-resume-continue');
  await tick();
  assert.match(phone2.$('options-list').innerHTML, /is-selected/);

  // Reset clears checkpoints in cloud too.
  await pc.reset();
  assertEmpty(cloud.rows.get('probe').payload);
  assert.deepEqual(cloud.rows.get('probe').payload.checkpoints, {});
});
