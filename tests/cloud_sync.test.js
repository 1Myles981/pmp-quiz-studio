const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const bank = {
  papers: [{ id: 1, title: '试卷', question_count: 1 }],
  questions: [{ id: 1, paper_id: 1, q_no: 1, options: { A: '甲', B: '乙' }, answer: ['A'] }],
};
const studyBank = {
  papers: [{ ...bank.papers[0], question_count: 2 }],
  questions: [
    { ...bank.questions[0], id: 2, answer: ['A', 'B'] },
    { ...bank.questions[0], id: 3, q_no: 2 },
  ],
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const key = id => 'pmp_studio_v1::user::' + id;
const pinKey = id => 'pmp_studio_v1::pin::' + id;
const reply = data => ({ ok: true, json: async () => data });

function reorderJsonb(value) {
  if (Array.isArray(value)) return value.map(reorderJsonb);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))) {
      out[k] = reorderJsonb(value[k]);
    }
    return out;
  }
  return value;
}

function server({ jsonb = false } = {}) {
  const rows = new Map();
  const saves = [];
  return {
    rows, saves,
    async rpc(fn, { p_user_id: id, p_pin: pin, p_payload: payload }) {
      const row = rows.get(id);
      if (row && row.pin !== pin) return reply({ ok: false, error: 'PIN 错误' });
      if (fn === 'sync_load') {
        const stored = row?.payload ? (jsonb ? reorderJsonb(row.payload) : row.payload) : row?.payload;
        const result = reply({ ok: true, exists: !!row, payload: stored, updated_at: row?.updated_at });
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
      rows.set(id, { pin, payload: jsonb ? reorderJsonb(payload) : payload, updated_at: new Date().toISOString() });
      return reply({ ok: true });
    },
  };
}

// Separate browser globals, clocks and storage. Only the simulated RPC server is shared.
async function device(cloud, {
  id = 'probe', url, bankData = bank, storage = id ? new Map([[pinKey(id), '1234']]) : new Map(),
  skew = 0, config, localApi, growthApi, clock,
} = {}) {
  const elements = new Map();
  let localGrowth = {};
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
      setAttribute() {}, focus() {}, scrollIntoView() {},
      addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
      fire(name, event) { return Promise.all((listeners[name] || []).map(fn => fn(event))); },
    };
  }
  function $(name) {
    if (!elements.has(name)) elements.set(name, { ...element(), id: name });
    return elements.get(name);
  }
  const confetti = [];
  $('confetti-layer').appendChild = piece => confetti.push(piece);
  const location = new URL(url ?? ('https://example.test/app/' + (id ? '?u=' + encodeURIComponent(id) : '')));
  const window = { ...element(), PMP_STATIC_MODE: !localApi, location, history: { replaceState(_s, _t, next) { if (next) location.href = new URL(next, location.href).href; } }, scrollTo() {} };
  $('folder-tab').dataset = { importTab: 'folder' };
  const document = {
    ...element(), visibilityState: 'visible', body: element(), getElementById: $, createElement: element,
    currentScript: { src: 'https://example.test/app.js?v=1234abcd' },
    querySelectorAll(sel) {
      if (sel === '.view') return [$('view-study'), $('view-dashboard')];
      if (sel === '[data-import-tab]') return [$('folder-tab')];
      return [];
    },
    querySelector: () => null,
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
    $, storage, messages, confetti, window, document, click,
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
    async startExam() {
      await click('paper-grid', { id: '1', action: 'exam', count: String(bankData.questions.length), title: '试卷' });
      await click('btn-confirm-start-exam');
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
    window, document, URL, URLSearchParams, crypto, TextEncoder, FormData, confirm: () => true,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [clock?.now ?? Date.now()])); }
      static now() { return (clock?.now ?? Date.now()) + skew; }
    },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    setInterval(fn, ms) {
      if (ms === 1000) page.examTimer = fn;
      else if (ms === 250) page.paceTimer = fn;
      else page.interval = fn;
      return fn;
    },
    clearInterval(fn) {
      if (page.examTimer === fn) page.examTimer = null;
      if (page.paceTimer === fn) page.paceTimer = null;
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: k => storage.delete(k),
    },
    async fetch(url, opts) {
      if (localApi) {
        if (url === '/api/growth') {
          if (growthApi) return growthApi(opts);
          if (opts.method === 'PUT') localGrowth = JSON.parse(opts.body).growth;
          return reply({ growth: localGrowth });
        }
        if (url === '/api/health' || url === '/api/exams') return reply({});
        if (url === '/api/papers') return reply({ papers: bankData.papers });
        if (url === '/api/papers/1') return reply({ paper: bankData.papers[0], questions: structuredClone(bankData.questions) });
        return localApi(url, opts);
      }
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
  if (data.growth) {
    assert.deepEqual(data.growth, {
      daily_log: {}, best_combo: 0, boss_clears: 0, sprints: [], reviews: {},
      goals: { daily_questions: 20, daily_cleared: 5 }, celebrated_day: '',
    });
  }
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

test('reset during study discards the checkpoint and pending exam draft', async () => {
  for (const mode of ['practice', 'exam']) {
    const cloud = server();
    const pc = await device(cloud, { bankData: studyBank });
    if (mode === 'exam') await pc.startExam();
    else await pc.practice();
    await pc.click('options-list', { opt: 'A' });
    assert.ok(pc.read().checkpoints[mode + ':paper:1']);
    await pc.reset();
    await pc.window.fire('pagehide');
    await pc.runTimers();
    assert.deepEqual(pc.read().checkpoints, {});
    assert.deepEqual(cloud.rows.get('probe').payload.checkpoints, {});
    assertEmpty(cloud.rows.get('probe').payload);
    assert.ok(pc.$('view-dashboard').classList.contains('is-active'));
    assert.ok(!pc.examTimer);
  }
});

test('remote reset clears active study and dismisses a dashboard resume prompt', async () => {
  const cloud = server();
  const pc = await device(cloud, { bankData: studyBank });
  await pc.practice();
  await pc.click('options-list', { opt: 'A' });
  await pc.runTimers();
  const phone = await device(cloud, { bankData: studyBank });
  await phone.practice();
  assert.equal(phone.$('modal-resume-mode').hidden, false);
  const other = await device(cloud);
  await other.reset();
  for (const page of [pc, phone]) {
    await page.window.fire('focus');
    await tick();
    assert.equal(page.$('modal-resume-mode').hidden, true);
    await page.click('btn-resume-continue');
    await tick();
    assert.ok(!page.$('view-study').classList.contains('is-active'));
    await page.window.fire('pagehide');
    await page.runTimers();
    assert.deepEqual(page.read().checkpoints, {});
  }
  assert.deepEqual(cloud.rows.get('probe').payload.checkpoints, {});
});

test('removal of the active checkpoint ends study even when other progress remains', async () => {
  const cloud = server();
  const pc = await device(cloud, { bankData: studyBank });
  await pc.practice();
  await pc.click('options-list', { opt: 'A' });
  await pc.runTimers();
  const remote = cloud.rows.get('probe').payload;
  remote.checkpoints = {};
  remote.meta[2] = { user_note: 'keep me' };
  await pc.window.fire('focus');
  await tick();
  assert.ok(pc.$('view-dashboard').classList.contains('is-active'));
  await pc.window.fire('pagehide');
  await pc.runTimers();
  assert.deepEqual(pc.read().checkpoints, {});
  assert.equal(pc.read().meta[2].user_note, 'keep me');
});

test('dashboard pagehide and visibilitychange cannot replace newer exam answers or flags', async () => {
  const cloud = server();
  const pc = await device(cloud);
  await pc.startExam();
  await pc.click('options-list', { opt: 'A' });
  await pc.click('btn-q-flag');
  await pc.click('btn-exit-study');
  await tick();
  await pc.runTimers();
  const exam = cloud.rows.get('probe').payload.exams[0];
  assert.deepEqual(exam.answers_draft, { 1: ['A'] });
  assert.deepEqual(exam.flagged, [1]);
  exam.answers_draft = { 1: ['B'] };
  exam.flagged = [];
  await pc.window.fire('focus');
  await tick();
  assert.deepEqual(pc.read().exams[0].answers_draft, { 1: ['B'] });
  pc.document.visibilityState = 'hidden';
  await pc.document.fire('visibilitychange');
  await pc.window.fire('pagehide');
  await pc.runTimers();
  assert.deepEqual(pc.read().exams[0].answers_draft, { 1: ['B'] });
  assert.deepEqual(cloud.rows.get('probe').payload.exams[0].flagged, []);
});

test('clearing the last selection or returning to the first recite question clears progress', async () => {
  const page = await device(server(), { bankData: studyBank });
  await page.practice();
  await page.click('options-list', { opt: 'A' });
  assert.ok(page.read().checkpoints['practice:paper:1']);
  await page.click('options-list', { opt: 'A' });
  assert.deepEqual(page.read().checkpoints, {});
  await page.click('btn-exit-study');
  await page.click('paper-grid', { id: '1', action: 'recite' });
  await tick();
  await page.click('btn-next-q');
  assert.ok(page.read().checkpoints['recite:paper:1']);
  await page.click('btn-prev-q');
  assert.deepEqual(page.read().checkpoints, {});
});

test('exam drafts use question IDs only and historical reports count unanswered as wrong', async () => {
  const page = await device(server(), { bankData: studyBank });
  await page.startExam();
  await page.click('options-list', { opt: 'A' });
  await page.click('options-list', { opt: 'B' });
  assert.equal(page.$('sheet-progress-mini').textContent, '1/2');
  await page.click('btn-next-q');
  assert.doesNotMatch(page.$('options-list').innerHTML, /is-selected/);
  await page.click('btn-submit-exam');
  await tick();
  const counts = () => ['correct', 'wrong', 'unanswered'].map(name => page.$('report-' + name).textContent);
  assert.deepEqual(counts(), [1, 1, 1]);
  await page.click('btn-report-back');
  await tick();
  page.$('report-items').innerHTML = '';
  await page.click('exam-history-list', { id: '1' });
  await tick();
  assert.equal(page.$('exam-report').hidden, false);
  assert.deepEqual(counts(), [1, 1, 1]);
  assert.match(page.$('report-items').innerHTML, /你的答案：未答/);
});

test('imported exam numbers are finite and cannot inject markup into recent exams', async () => {
  const page = await device(server());
  const bad = '<img src=x>';
  await page.click('btn-user-profile');
  page.$('import-sync-textarea').value = JSON.stringify({ exams: [
    { id: '7', paper_id: '1', status: 'submitted', correct_count: bad, total_questions: '10', elapsed_sec: 'Infinity', duration_sec: '120' },
    { id: bad, status: 'submitted', correct_count: '3', total_questions: bad },
  ] });
  await page.click('btn-import-sync-code');
  await tick();
  const [first, second] = page.read().exams;
  assert.deepEqual([first.id, first.paper_id, first.correct_count, first.total_questions, first.elapsed_sec, first.duration_sec], [7, 1, 0, 10, 0, 120]);
  assert.deepEqual([second.id, second.correct_count, second.total_questions], [0, 3, 0]);
  const html = page.$('exam-history-list').innerHTML;
  assert.doesNotMatch(html, /<img/);
  assert.ok(html.includes('0/10 (0%)') && html.includes('3/0 (0%)'));
});

test('failed submission restarts the exam timer only if time remains', async () => {
  const page = await device(null, { localApi(url) {
    if (url === '/api/exams/start') return reply({
      session: { id: 1, duration_sec: 1, status: 'in_progress' }, questions: bank.questions,
    });
    throw Error('offline');
  } });
  await page.startExam();
  const first = page.examTimer;
  assert.ok(first);
  await page.click('btn-submit-exam');
  await tick();
  assert.ok(page.examTimer && page.examTimer !== first);
  page.examTimer();
  await tick();
  assert.equal(page.examTimer, null);
  assert.equal(page.messages.filter(msg => msg.includes('交卷失败')).length, 2);
});

test('temporary resume failure preserves exam progress, 404 clears it and offers restart', async () => {
  const sessions = 'pmp_local_sessions_v1';
  const checkpoint = JSON.stringify({ 'exam:paper:1': { mode: 'exam', totalCount: 1, examSessionId: 42 } });
  let attempts = 0;
  const page = await device(null, { storage: new Map([[sessions, checkpoint]]), localApi() {
    if (++attempts === 1) throw Error('offline');
    return { ...reply({ error: 'missing' }), ok: false, status: 404 };
  } });
  for (const missing of [false, true]) {
    await page.click('paper-grid', { id: '1', action: 'exam', count: '1' });
    assert.equal(page.$('modal-resume-mode').hidden, false);
    await page.click('btn-resume-continue');
    await tick();
    assert.equal(page.storage.get(sessions), missing ? undefined : checkpoint);
    assert.equal(page.$('modal-exam-config').hidden, !missing);
    assert.match(page.messages.at(-1), missing ? /missing/ : /offline/);
  }
});

test('local practice ignores duplicate clicks in flight and allows retry after failure', async () => {
  const gate = Promise.withResolvers();
  const posts = [];
  const page = await device(null, { localApi(url, opts) {
    posts.push([url, opts.method, JSON.parse(opts.body).question_id]);
    if (posts.length === 1) return gate.promise;
    return reply({ selected: ['B'], correct_answer: ['A'], is_correct: false, question: { stats: { wrong_count: 1 } } });
  } });
  await page.practice();
  await page.click('options-list', { opt: 'B' });
  await page.click('options-list', { opt: 'B' });
  assert.deepEqual(posts, [['/api/practice/submit', 'POST', 1]]);
  gate.reject(Error('offline'));
  await tick();
  await page.click('options-list', { opt: 'B' });
  await tick();
  assert.equal(posts.length, 2);
  assert.match(page.$('sheet-grid').innerHTML, /is-wrong/);
});

test('late AI success or failure cannot touch another question or its pending request', async () => {
  for (const fail of [false, true]) {
    const first = Promise.withResolvers();
    const next = Promise.withResolvers();
    const page = await device(null, { bankData: studyBank, localApi: url =>
      url === '/api/questions/2/ai-explain' ? first.promise : next.promise });
    await page.click('paper-grid', { id: '1', action: 'recite' });
    await tick();
    await page.click('btn-ai-explain');
    await page.click('btn-next-q');
    assert.equal(page.$('btn-ai-explain').disabled, false);
    await page.click('btn-ai-explain');
    page.$('q-note-input').value = 'new draft';
    if (fail) first.reject(Error('offline'));
    else first.resolve(reply({ question: { ai_explanation: 'stale', user_note: 'old note' } }));
    await tick();
    assert.equal(page.$('q-note-input').value, 'new draft');
    assert.equal(page.$('ai-error-state').hidden, true);
    assert.equal(page.$('ai-loading-state').hidden, false);
    assert.equal(page.$('btn-ai-explain').disabled, true);
    next.resolve(reply({ question: { ai_explanation: 'second' } }));
    await tick();
    assert.match(page.$('ai-explain-body').innerHTML, /second/);
    assert.equal(page.$('btn-ai-explain').disabled, false);
  }
});

test('star and flag flush local note edits and keep the draft visible while saving', async () => {
  for (const action of ['star', 'flag']) {
    const gate = Promise.withResolvers();
    const patches = [];
    const page = await device(null, { localApi(url, opts) {
      const body = JSON.parse(opts.body);
      patches.push(body);
      return 'user_note' in body ? gate.promise : reply({ question: body });
    } });
    await page.click('paper-grid', { id: '1', action: 'recite' });
    await tick();
    page.$('q-note-input').value = 'draft';
    await page.$('q-note-input').fire('input');
    await page.click('btn-q-' + action);
    assert.equal(page.$('q-note-input').value, 'draft');
    assert.deepEqual(patches[0], { user_note: 'draft' });
    gate.resolve(reply({ question: patches[0] }));
    await page.runTimers();
    if (action === 'star') {
      assert.equal(patches.length, 2);
    } else {
      assert.equal(patches.length, 1);
      assert.equal(page.$('btn-q-flag').classList.contains('is-flagged'), true);
    }
  }
});

test('study keyboard skips modified shortcuts and excluded answers', async () => {
  const page = await device(server());
  await page.practice();
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    await page.document.fire('keydown', { key: 'a', [modifier]: true, preventDefault: () => assert.fail(modifier) });
  }
  await page.$('options-list').fire('contextmenu', {
    target: { closest: () => ({ dataset: { opt: 'A' } }) }, preventDefault() {},
  });
  await page.document.fire('keydown', { key: 'a', preventDefault() {} });
  await tick();
  assert.match(page.messages.at(-1), /选项 A 已排除/);
  assert.deepEqual(page.read().stats, {});
  await page.document.fire('keydown', { key: 'b', preventDefault() {} });
  await tick();
  assert.equal(page.read().stats[1].wrong_count, 1);
});

test('wrongbook and notes ignore earlier responses that arrive last', async () => {
  for (const [filter, list] of [['wb-paper-filter', 'wb-list'], ['notes-paper-filter', 'notes-question-list']]) {
    const gate = Promise.withResolvers();
    const result = stem => {
      const questions = [{ ...bank.questions[0], stem, user_note: 'note' }];
      return reply({ items: questions, question_notes: questions });
    };
    const page = await device(null, { localApi: url => url.includes('paper_id=1') ? result('latest') : gate.promise });
    const old = page.$(filter).fire('change');
    page.$(filter).value = '1';
    await page.$(filter).fire('change');
    assert.match(page.$(list).innerHTML, /latest/);
    gate.resolve(result('stale'));
    await old;
    assert.match(page.$(list).innerHTML, /latest/);
  }
});

test('switching auth tabs invalidates in-flight login or registration without accepting a late result', async () => {
  for (const mode of ['login', 'register']) {
    const cloud = server();
    if (mode === 'login') cloud.rows.set('alice', { pin: '1234', payload: {} });
    const page = await device(cloud, { id: null });
    await page.click('tab-auth-' + mode);
    page.$('user-id-input').value = 'alice';
    page.$('user-pin-input').value = '1234';
    const gate = Promise.withResolvers();
    cloud.afterLoad = () => gate.promise;
    const request = page.click('btn-cloud-connect');
    await tick();
    assert.equal(page.$('btn-cloud-connect').disabled, true);
    await page.click(mode === 'login' ? 'tab-auth-register' : 'tab-auth-login');
    await tick();
    assert.equal(page.$('btn-cloud-connect').disabled, true);
    gate.resolve();
    await request;
    assert.equal(page.$('modal-user').hidden, false);
    assert.equal(page.storage.has(pinKey('alice')), false);
    assert.equal(page.storage.has('pmp_active_user_id'), false);
    assert.equal(cloud.saves.length, 0);
    assert.equal(page.$('btn-cloud-connect').disabled, mode === 'login');
    await page.click('tab-auth-login');
    assert.equal(page.$('btn-cloud-connect').disabled, false);
  }
});

test('folder scan failure cannot reuse a previous PDF or its images', async () => {
  let scans = 0;
  const previews = [];
  const page = await device(null, { localApi(url, opts) {
    if (url === '/api/import/scan-folder') {
      if (++scans === 2) throw Error('unreadable');
      return reply({ pdfs: [{ path: 'paper.pdf' }], images: [{ path: 'answer.png' }] });
    }
    previews.push(JSON.parse(opts.body));
    return reply({ questions: [] });
  } });
  await page.click('folder-tab');
  await page.click('btn-scan-folder');
  await page.click('btn-scan-folder');
  assert.match(page.$('scan-results').innerHTML, /unreadable/);
  await page.click('btn-run-preview');
  assert.equal(previews.length, 0);
  assert.match(page.messages.at(-1), /请先扫描/);
  await page.click('scan-results', { scanPdf: 'new.pdf' });
  await page.click('btn-run-preview');
  assert.deepEqual(previews[0].answer_paths, []);
});

test('preview rejects empty and whitespace option values even with two other options', async () => {
  const page = await device(null, { localApi: url => url === '/api/import/scan-folder'
    ? reply({ pdfs: [{ path: 'paper.pdf' }] })
    : reply({ questions: [
      { q_no: 1, options: { A: 'one', B: '' }, answer: ['B'] },
      { q_no: 2, options: { A: 'x', B: 'y', C: '   ' }, answer: ['A'] },
      { q_no: 3, options: { A: 'x', B: 'y' }, answer: ['B'] },
    ] }) });
  await page.click('folder-tab');
  await page.click('btn-scan-folder');
  await page.click('btn-run-preview');
  assert.match(page.$('validation-pills').innerHTML, /选项不完整：1, 2/);
  assert.match(page.$('commit-summary-preview').textContent, /核验通过 1 题/);
});

test('note detail saves changes before recite, keeps failed drafts open and skips unchanged notes', async () => {
  const patches = [];
  const gate = Promise.withResolvers();
  const page = await device(null, { localApi(url, opts) {
    if (url.startsWith('/api/notes?')) return reply({ question_notes: [{ ...bank.questions[0], user_note: 'old' }] });
    patches.push([url, opts.method, JSON.parse(opts.body)]);
    if (patches.length === 1) throw Error('offline');
    return gate.promise;
  } });
  await page.$('notes-paper-filter').fire('change');
  await page.click('notes-question-list', { openQNote: '1' });
  page.$('q-note-detail-input').value = 'new';
  await page.click('btn-q-note-open-recite');
  assert.equal(page.$('modal-q-note-detail').hidden, false);
  assert.equal(page.$('q-note-detail-input').value, 'new');
  assert.match(page.messages.at(-1), /offline/);
  const retry = page.click('btn-q-note-open-recite');
  assert.equal(page.$('modal-q-note-detail').hidden, false);
  gate.resolve(reply({ question: { user_note: 'new' } }));
  await retry;
  assert.deepEqual(patches[1], ['/api/questions/1', 'PATCH', { user_note: 'new' }]);
  assert.equal(page.$('modal-q-note-detail').hidden, true);
  assert.equal(page.$('q-note-input').value, 'new');
  await page.click('btn-exit-study');
  await tick();
  await page.click('notes-question-list', { openQNote: '1' });
  await page.click('btn-q-note-open-recite');
  assert.equal(patches.length, 2);
});

test('hides star and wrong count before answering and resets doubt flag after session ends', async () => {
  const cloud = server();
  const twoQBank = {
    papers: [{ id: 1, title: '双题隐藏卷', question_count: 2 }],
    questions: [
      { id: 1, paper_id: 1, q_no: 1, stem: 'Q1_STEM', options: { A: '甲', B: '乙' }, answer: ['A'] },
      { id: 2, paper_id: 1, q_no: 2, stem: 'Q2_STEM', options: { A: '甲', B: '乙' }, answer: ['B'] },
    ],
  };
  const page = await device(cloud, { bankData: twoQBank });

  // First session: answer Q1 wrongly, star it, and flag it.
  await page.practice();
  assert.equal(page.$('btn-q-star').hidden, true);
  assert.equal(page.$('q-wrong-tag').hidden, true);
  await page.click('options-list', { opt: 'B' });
  await tick();
  assert.equal(page.$('btn-q-star').hidden, false);
  assert.equal(page.$('q-wrong-tag').hidden, false);
  assert.match(page.$('q-wrong-tag').textContent, /错 1 次/);
  await page.click('btn-q-star');
  await tick();
  assert.equal(page.$('btn-q-star').classList.contains('is-starred'), true);
  await page.click('btn-q-flag');
  await tick();
  assert.equal(page.$('btn-q-flag').classList.contains('is-flagged'), true);
  assert.match(page.$('sheet-grid').innerHTML, /is-flagged/);
  assert.equal(page.read().meta[1]?.is_flagged, undefined);

  // Finish session (answer Q2) then start a fresh practice session on Q1.
  await page.click('btn-next-q');
  await tick();
  await page.click('options-list', { opt: 'B' });
  await tick();
  await page.click('btn-exit-study');
  await tick();

  await page.practice();
  // Before answering: star & wrong count are hidden, S shortcut is ignored, doubt flag is cleared.
  assert.equal(page.$('btn-q-star').hidden, true);
  assert.equal(page.$('q-wrong-tag').hidden, true);
  assert.equal(page.$('btn-q-flag').classList.contains('is-flagged'), false);
  assert.doesNotMatch(page.$('sheet-grid').innerHTML, /is-flagged/);
  await page.document.fire('keydown', { key: 's', preventDefault() {} });
  await tick();
  assert.equal(page.read().meta[1].is_starred, true);

  // After answering: both star (active) and updated wrong count appear.
  await page.click('options-list', { opt: 'B' });
  await tick();
  assert.equal(page.$('btn-q-star').hidden, false);
  assert.equal(page.$('btn-q-star').classList.contains('is-starred'), true);
  assert.equal(page.$('q-wrong-tag').hidden, false);
  assert.match(page.$('q-wrong-tag').textContent, /错 2 次/);

  // Recite mode shows both star and wrong count immediately; exam mode hides both.
  await page.click('btn-exit-study');
  await tick();
  await page.click('paper-grid', { id: '1', action: 'recite' });
  await tick();
  assert.equal(page.$('btn-q-star').hidden, false);
  assert.equal(page.$('q-wrong-tag').hidden, false);

  await page.click('btn-exit-study');
  await tick();
  await page.startExam();
  assert.equal(page.$('btn-q-star').hidden, true);
  assert.equal(page.$('q-wrong-tag').hidden, true);
});

function practiceBank(count) {
  return {
    papers: [{ ...bank.papers[0], question_count: count }],
    questions: Array.from({ length: count }, (_, i) => ({
      ...bank.questions[0], id: i + 1, q_no: i + 1, stem: `单选题 ${i + 1}`,
    })),
  };
}

function seededCloud(payload) {
  const cloud = server();
  cloud.rows.set('probe', { pin: '1234', payload });
  return cloud;
}

async function choose(page, opt = 'A') {
  await page.click('options-list', { opt });
  await tick();
}

async function changeSetting(page, id, value) {
  page.$(id).value = value;
  await page.$(id).fire('change', { target: page.$(id) });
  await tick();
}

test('combo resets on a miss and best combo survives reload and cloud pull', async () => {
  const cloud = server();
  const bankData = practiceBank(4);
  const pc = await device(cloud, { bankData });
  await pc.practice();
  for (let i = 1; i <= 3; i++) {
    await choose(pc);
    assert.equal(pc.$('combo-pill').hidden, i < 2);
    assert.equal(pc.$('combo-pill').textContent, `${i} 连击`);
    await pc.click('btn-next-q');
  }
  await choose(pc, 'B');
  assert.equal(pc.$('combo-pill').hidden, true);
  assert.equal(pc.read().growth.best_combo, 3);
  assert.equal(cloud.saves.length, 1);
  await pc.runTimers();
  assert.equal(cloud.saves.length, 2);
  for (const storage of [pc.storage, undefined]) {
    const next = await device(cloud, { bankData, storage });
    assert.equal(next.read().growth.best_combo, 3);
    assert.equal(Number(next.$('growth-best-combo').textContent), 3);
  }
});

test('daily rings, streak across yesterday and settings persist without syncing device preferences', async () => {
  const clock = { now: new Date(2026, 11, 28, 0, 5).getTime() };
  const cloud = seededCloud({ growth: { daily_log: {
    '2026-12-24': { answered: 4 }, '2026-12-26': { answered: 5 }, '2026-12-27': { answered: 20 },
  } } });
  const page = await device(cloud, { bankData: practiceBank(2), clock });
  assert.equal(page.$('growth-streak').textContent, '2 天');
  await page.click('btn-settings');
  assert.equal(page.$('setting-daily-goal').value, '20');
  assert.equal(page.$('setting-sound-haptics').checked, true);
  await changeSetting(page, 'setting-daily-goal', '30');
  await changeSetting(page, 'setting-pace-sec', '75');
  page.$('setting-sound-haptics').checked = false;
  await page.$('setting-sound-haptics').fire('change');
  assert.equal(page.storage.get('pmp_sound_haptics'), '0');
  assert.equal(page.storage.get('pmp_pace_sec'), '75');
  await page.practice();
  await choose(page);
  await page.click('btn-next-q');
  await choose(page, 'B');
  await page.click('btn-exit-study');
  await page.runTimers();
  const payload = cloud.rows.get('probe').payload;
  assert.deepEqual(payload.growth.daily_log['2026-12-28'], { answered: 2, correct: 1, wrong_cleared: 0 });
  assert.equal(payload.growth.goals.daily_questions, 30);
  assert.doesNotMatch(JSON.stringify(payload), /pmp_pace_sec|pmp_sound_haptics/);
  const phone = await device(cloud, { clock });
  assert.equal(phone.$('growth-streak').textContent, '3 天');
  assert.equal(phone.$('ring-answered-text').textContent, '2/30');
  assert.equal((phone.$('growth-heatmap').innerHTML.match(/heatmap-cell/g) || []).length, 30);
  assert.match(phone.$('growth-heatmap').innerHTML, /lvl-4" title="2026-12-27: 20 题/);
  await phone.click('btn-settings');
  assert.equal(phone.$('setting-daily-goal').value, '30');
  assert.equal(phone.$('setting-pace-sec').value, '0');
  assert.equal(phone.$('setting-sound-haptics').checked, true);
});

test('readiness thresholds, career ranks, all six milestones and session trend use the full history', async () => {
  const clock = { now: new Date(2026, 11, 28, 12).getTime() };
  for (const [total, correct, band, rank] of [
    [9, 9, '样本积累中', '项目新人'], [10, 5, 'NI · 需加强', '项目新人'],
    [100, 55, 'BT · 接近目标', '项目协调员'], [100, 60, 'BT · 接近目标', '敏捷实践者'],
    [250, 175, 'T · 达到目标', '高级项目经理'], [500, 415, 'AT · 高于目标', '项目集总监'],
    [800, 680, 'AT · 高于目标', '3A 准持证人'],
  ]) {
    const cloud = seededCloud({
      stats: { 1: { total_attempts: total, correct_count: correct } },
      exams: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1, correct_count: i === 11 ? 8 : 5, total_questions: 10, status: 'submitted',
        submitted_at: `2026-12-${27 - i}T10:00:00Z`,
      })),
      growth: {
        best_combo: 10, boss_clears: 1,
        sprints: [{ mode: 'sprint', accuracy: 90, finished_at: '2026-12-28T01:00:00Z' }],
        daily_log: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`2026-12-${22 + i}`, { answered: 1 }])),
      },
    });
    const page = await device(cloud, { clock });
    assert.equal(page.$('growth-pmp-band').textContent, band);
    assert.equal(page.$('growth-rank').textContent, rank);
    const badges = page.$('growth-badges').innerHTML;
    assert.equal((badges.match(/is-unlocked/g) || []).length, total < 10 ? 5 : 6);
    assert.equal((badges.match(/badge-chip/g) || []).length, 6);
    const chart = page.$('growth-trend-chart').innerHTML;
    assert.equal((chart.match(/<circle/g) || []).length, 10);
    assert.match(chart, /90%<\/title><\/circle>\s*<\/svg>/);
  }
});

test('wrong resets the schedule, correct answers advance +1, +3, +7 days and graduate through due review', async () => {
  const clock = { now: new Date(2026, 11, 28, 12).getTime() };
  const cloud = seededCloud({ growth: { reviews: {
    1: { stage: 3, next_review_at: '2026-12-29' },
    99: { stage: 1, next_review_at: '2026-12-25' },
  } } });
  const page = await device(cloud, { clock });
  assert.equal(page.$('btn-start-due-review').hidden, true);
  await page.practice();
  await choose(page, 'B');
  const entry = () => page.read().growth.reviews[1];
  assert.deepEqual(entry(), { stage: 0, next_review_at: '', blindspot_count: 1 });
  await page.click('btn-exit-study');
  await tick();
  await page.practice();
  await choose(page);
  assert.deepEqual(entry(), { stage: 1, next_review_at: '2026-12-29', blindspot_count: 1 });
  await page.click('btn-exit-study');
  await tick();
  for (const [day, stage, next] of [
    ['2026-12-29', 2, '2027-01-01'], ['2027-01-01', 3, '2027-01-08'], ['2027-01-08', 4, ''],
  ]) {
    assert.equal(page.$('btn-start-due-review').hidden, true);
    clock.now = new Date(day + 'T12:00:00').getTime();
    await page.click('btn-refresh-dashboard');
    await tick();
    assert.equal(page.$('btn-start-due-review').hidden, false);
    assert.equal(Number(page.$('due-review-count').textContent), 1);
    await page.click('btn-start-due-review');
    assert.match(page.$('study-mode-label').textContent, /间隔复习/);
    assert.equal(page.$('q-wrong-tag').hidden, true);
    assert.equal(page.$('btn-q-star').hidden, true);
    await choose(page);
    assert.deepEqual(entry(), { stage, next_review_at: next, blindspot_count: 1 });
    assert.equal(page.read().growth.daily_log[day].wrong_cleared, 1);
    assert.equal(page.read().growth.sprints.at(-1).mode, 'review');
    assert.equal(page.$('challenge-report').hidden, false);
    await page.click('btn-challenge-back');
    await tick();
  }
  assert.equal(page.$('btn-start-due-review').hidden, true);
});

test('confidence resets per question, marks lucky answers and only counts confident misses as blindspots', async () => {
  const page = await device(server(), { bankData: practiceBank(3) });
  await page.practice();
  await page.click('btn-q-guess');
  await page.click('btn-q-flag');
  assert.equal(page.$('btn-q-guess').classList.contains('is-active'), true);
  await choose(page);
  assert.match(page.$('verdict-main').textContent, /蒙对了！建议加入错题本巩固/);
  assert.equal(page.$('btn-q-wrongbook').classList.contains('is-emphasis'), true);
  assert.equal(page.$('btn-q-guess').hidden, true);
  await page.click('btn-q-wrongbook');
  assert.equal(page.read().stats[1].in_wrongbook, true);
  await page.click('btn-next-q');
  assert.equal(page.$('btn-q-guess').classList.contains('is-active'), false);
  assert.equal(page.$('btn-q-wrongbook').classList.contains('is-emphasis'), false);
  assert.equal(page.$('btn-q-star').hidden, true);
  assert.equal(page.$('q-wrong-tag').hidden, true);
  await choose(page, 'B');
  assert.match(page.$('verdict-main').textContent, /思维盲区/);
  assert.equal(page.read().growth.reviews[2].blindspot_count, 1);
  await page.click('btn-next-q');
  await page.click('btn-q-guess');
  await choose(page, 'B');
  assert.doesNotMatch(page.$('verdict-main').textContent, /思维盲区/);
  assert.equal(page.read().growth.reviews[3].blindspot_count, 0);
});

test('sprint picks due, active mistakes then least practiced across papers, caps at ten and celebrates once', async () => {
  const clock = { now: new Date(2026, 11, 28, 12).getTime() };
  const bankData = practiceBank(13);
  bankData.papers[0].question_count = 8;
  bankData.papers.push({ id: 2, title: '第二套', question_count: 5 });
  for (const q of bankData.questions.slice(8)) q.paper_id = 2;
  const cloud = seededCloud({
    stats: {
      1: { total_attempts: 9 }, 2: { total_attempts: 3, in_wrongbook: true, wrong_count: 2 },
      9: { total_attempts: 5, in_wrongbook: true, wrong_count: 5 },
      12: { total_attempts: 6, in_wrongbook: true, wrong_count: 1 },
    },
    growth: {
      goals: { daily_questions: 10 },
      reviews: { 12: { stage: 1, next_review_at: '2026-12-28' } },
      sprints: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, mode: 'sprint' })),
    },
  });
  const page = await device(cloud, { bankData, clock });
  await page.click('btn-start-sprint');
  assert.match(page.$('study-mode-label').textContent, /速刷/);
  const expected = [12, 9, 2, 3, 4, 5, 6, 7, 8, 10];
  for (const [i, id] of expected.entries()) {
    assert.equal(page.$('q-stem').textContent, `单选题 ${id}`);
    assert.equal(page.$('btn-q-star').hidden, true);
    assert.equal(page.$('q-wrong-tag').hidden, true);
    clock.now += 5000;
    await choose(page, i === 2 ? 'B' : 'A');
    assert.deepEqual(page.read().checkpoints, {});
    if (i < 9) await page.click('btn-next-q');
  }
  const growth = page.read().growth;
  assert.equal(growth.sprints.length, 30);
  assert.equal(growth.sprints[0].id, 2);
  assert.deepEqual(growth.sprints.at(-1), {
    id: 31, mode: 'sprint', total: 10, correct: 9, accuracy: 90, elapsed_sec: 50,
    max_combo: 7, finished_at: new Date(clock.now).toISOString(),
  });
  assert.equal(growth.celebrated_day, '2026-12-28');
  assert.equal(page.$('challenge-report').hidden, false);
  assert.equal(page.$('workbench-grid').hidden, true);
  assert.equal(page.$('challenge-report-accuracy').textContent, '90%');
  assert.match(page.$('challenge-report-band').textContent, /^AT/);
  assert.equal((page.$('challenge-report-items').innerHTML.match(/class="report-item"/g) || []).length, 10);
  await page.click('btn-challenge-retry');
  await choose(page);
  assert.equal(page.messages.filter(m => m === '今日备考圆环已闭合！继续保持').length, 1);
  await page.click('btn-exit-study');
  assert.deepEqual(page.read().checkpoints, {});
});

test('boss starts in wrong-count order, stops on the third miss, and retry increments clears exactly once', async () => {
  const cloud = seededCloud({ stats: Object.fromEntries([1, 2, 3, 4].map(i => [
    i, { total_attempts: i, wrong_count: i, in_wrongbook: true },
  ])) });
  const page = await device(cloud, { bankData: practiceBank(4) });
  await page.click('stat-wrong-card');
  await tick();
  await page.click('btn-wb-boss');
  assert.equal(page.$('q-stem').textContent, '单选题 4');
  assert.equal(page.$('boss-hearts').hidden, false);
  assert.equal(page.$('boss-hearts').textContent, '❤️❤️❤️');
  for (let i = 1; i <= 3; i++) {
    assert.equal(page.$('q-wrong-tag').hidden, true);
    assert.equal(page.$('btn-q-star').hidden, true);
    await choose(page, 'B');
    assert.equal(page.$('boss-hearts').textContent, '❤️'.repeat(3 - i) + '🤍'.repeat(i));
    if (i < 3) await page.click('btn-next-q');
  }
  assert.equal(page.$('challenge-report').hidden, false);
  assert.match(page.$('challenge-report-title').textContent, /生命值耗尽/);
  assert.match(page.$('challenge-report-subtitle').textContent, /3 \/ 4/);
  assert.equal(page.read().growth.boss_clears, 0);
  await page.document.fire('keydown', { key: 'ArrowRight', preventDefault() {} });
  assert.equal(page.$('q-stem').textContent, '单选题 2');
  await page.click('btn-challenge-retry');
  assert.equal(page.$('challenge-report').hidden, true);
  assert.equal(page.$('boss-hearts').textContent, '❤️❤️❤️');
  for (let i = 0; i < 4; i++) {
    await choose(page);
    if (i < 3) await page.click('btn-next-q');
  }
  assert.equal(page.$('challenge-report').hidden, false);
  assert.match(page.$('challenge-report-title').textContent, /清剿成功/);
  assert.equal(page.read().growth.boss_clears, 1);
  assert.deepEqual(page.read().checkpoints, {});
  await page.click('btn-challenge-back');
  await tick();
  assert.equal(page.$('boss-hearts').hidden, true);
  assert.match(page.$('growth-badges').innerHTML, /is-unlocked" data-badge="boss1"/);
});

test('250ms pace clock resets combo without submitting, survives rerenders and stops on navigation', async () => {
  const clock = { now: new Date(2026, 11, 28, 12).getTime() };
  const page = await device(server(), { bankData: practiceBank(5), clock });
  await page.practice();
  assert.equal(page.$('pace-bar-wrap').hidden, true);
  await page.click('btn-settings');
  await changeSetting(page, 'setting-pace-sec', '60');
  assert.equal(typeof page.paceTimer, 'function');
  assert.ok(!page.examTimer);
  for (let i = 0; i < 2; i++) {
    await choose(page);
    assert.equal(page.paceTimer, null);
    await page.click('btn-next-q');
  }
  assert.equal(page.$('combo-pill').hidden, false);
  const timer = page.paceTimer;
  clock.now += 51000;
  timer();
  assert.equal(page.$('pace-bar-fill').classList.contains('is-warn'), true);
  await page.click('btn-q-flag');
  assert.equal(page.paceTimer, timer);
  clock.now += 9000;
  timer();
  assert.equal(page.$('pace-text').textContent, '已超时');
  assert.equal(page.$('pace-bar-fill').classList.contains('is-overtime'), true);
  assert.equal(page.$('combo-pill').hidden, true);
  assert.equal(page.read().stats[3], undefined);
  await choose(page);
  assert.equal(page.read().stats[3].correct_count, 1);
  assert.equal(page.read().checkpoints['practice:paper:1'].practiceResults[3].overtime, true);
  assert.equal(page.$('pace-bar-wrap').hidden, true);
  await page.click('btn-next-q');
  await choose(page);
  assert.equal(page.$('combo-pill').hidden, true);
  await page.click('btn-next-q');
  assert.equal(typeof page.paceTimer, 'function');
  await page.click('btn-exit-study');
  assert.equal(page.paceTimer, null);
  assert.equal(page.$('pace-bar-wrap').hidden, true);
  await page.startExam();
  assert.ok(page.examTimer && !page.paceTimer);
  assert.equal(page.$('btn-q-guess').hidden, true);
});

test('a boss victory that closes the daily ring celebrates once and respects reduced motion', async () => {
  for (const reduce of [false, true]) {
    const clock = { now: new Date(2026, 11, 28, 12).getTime() };
    const cloud = seededCloud({
      stats: { 1: { total_attempts: 1, in_wrongbook: true, wrong_count: 1 } },
      growth: { daily_log: { '2026-12-28': { answered: 19 } } },
    });
    const page = await device(cloud, { clock });
    page.window.matchMedia = () => ({ matches: reduce });
    await page.click('btn-start-boss-quick');
    await choose(page);
    assert.equal(page.read().growth.boss_clears, 1);
    assert.equal(page.read().growth.celebrated_day, '2026-12-28');
    assert.equal(page.confetti.length, reduce ? 0 : 32);
    assert.equal(page.messages.filter(m => m === '今日备考圆环已闭合！继续保持').length, 1);
  }
});

test('reset removes all growth including goals from this device, cloud and other devices', async () => {
  const cloud = seededCloud({ growth: {
    best_combo: 10, boss_clears: 3, daily_log: { '2026-12-27': { answered: 10 } },
    reviews: { 1: { stage: 1, next_review_at: '2026-12-28' } },
    sprints: [{ mode: 'sprint', total: 10 }], goals: { daily_questions: 50 }, celebrated_day: '2026-12-27',
  } });
  const pc = await device(cloud);
  const phone = await device(cloud);
  assert.equal(phone.read().growth.best_combo, 10);
  await phone.reset();
  await pc.window.fire('focus');
  await tick();
  for (const data of [phone.read(), cloud.rows.get('probe').payload, pc.read()]) {
    assert.ok(data.growth);
    assertEmpty(data);
  }
  assert.equal(pc.$('ring-answered-text').textContent, '0/20');
  assert.equal(phone.$('btn-start-due-review').hidden, true);
  await phone.click('btn-cloud-disconnect');
  assert.equal(phone.$('growth-hub').hidden, true);
});

test('growth-only imports normalize malformed fields, dates, modes, and preserve the latest 30 sessions', async () => {
  const page = await device(server());
  await page.click('btn-user-profile');
  page.$('import-sync-textarea').value = JSON.stringify({ growth: {
    daily_log: { '2026-02-29': {}, '2024-02-29': { answered: 3, correct: -4 }, x: {} },
    best_combo: -1, boss_clears: true, celebrated_day: '2026-13-01',
    reviews: { 12: { stage: 8, next_review_at: 'bad', blindspot_count: -1 }, bad: {}, 4: false },
    sprints: [...Array.from({ length: 31 }, (_, i) => ({ mode: 'boss', id: i + 1 })), null, { mode: 'bad' }],
    goals: { daily_questions: 40, daily_cleared: 200 },
  } });
  await page.click('btn-import-sync-code');
  await tick();
  const growth = page.read().growth;
  assert.deepEqual(growth.daily_log, { '2024-02-29': { answered: 3, correct: 0, wrong_cleared: 0 } });
  assert.equal(growth.best_combo, 0);
  assert.equal(growth.boss_clears, 0);
  assert.equal(growth.celebrated_day, '');
  assert.deepEqual(growth.reviews, { 12: { stage: 4, next_review_at: '', blindspot_count: 0 } });
  assert.deepEqual(growth.goals, { daily_questions: 20, daily_cleared: 5 });
  assert.equal(growth.sprints.length, 30);
  assert.equal(growth.sprints[0].id, 2);
});

test('local grading and verdict survive unavailable or malformed growth responses', async () => {
  for (const malformed of [true, false]) {
    const calls = [];
    const page = await device(null, {
      growthApi(opts) {
        calls.push(opts.method || 'GET');
        if (malformed && !opts.method) return reply(null);
        throw Error('growth offline');
      },
      localApi: () => reply({ is_correct: true, selected: ['A'], correct_answer: ['A'], question: {} }),
    });
    assert.equal(page.$('ring-answered-text').textContent, '0/20');
    await page.practice();
    await choose(page);
    assert.match(page.$('verdict-main').textContent, /回答正确/);
    assert.deepEqual(calls, ['GET', 'PUT']);
    assert.deepEqual(page.messages, []);
  }
});

test('late local grading after leaving a sprint records the answer without reopening or completing the challenge', async () => {
  const gate = Promise.withResolvers();
  const page = await device(null, { localApi: () => gate.promise });
  await page.click('btn-start-sprint');
  await page.click('options-list', { opt: 'A' });
  await page.click('btn-exit-study');
  await tick();
  gate.resolve(reply({ is_correct: true, selected: ['A'], correct_answer: ['A'], question: {} }));
  await tick();
  assert.equal(page.$('ring-answered-text').textContent, '1/20');
  assert.equal(page.$('challenge-report').hidden, true);
  assert.equal(page.$('pace-bar-wrap').hidden, true);
  assert.doesNotMatch(page.$('growth-trend-chart').innerHTML, /<polyline/);
});

test('multi-select preserves a guess until submission and a resumed session does not restore doubt flags', async () => {
  const page = await device(server(), { bankData: studyBank });
  await page.practice();
  await page.click('btn-q-guess');
  await page.click('btn-q-flag');
  await choose(page);
  await choose(page, 'B');
  assert.equal(page.$('btn-q-guess').classList.contains('is-active'), true);
  await page.click('btn-multi-submit');
  await tick();
  assert.match(page.$('verdict-main').textContent, /蒙对了/);
  await page.click('btn-exit-study');
  await page.practice();
  await page.click('btn-resume-continue');
  await tick();
  assert.equal(page.$('btn-q-flag').classList.contains('is-flagged'), false);
  assert.match(page.$('verdict-main').textContent, /蒙对了/);
});

test('jsonb key reordering during auto-pull does not kick sprint, boss, review or wrongbook back to dashboard', async () => {
  const clock = { now: new Date(2026, 11, 28, 12).getTime() };
  const bankData = practiceBank(3);
  const seed = () => ({
    stats: {
      1: { total_attempts: 2, wrong_count: 2, consecutive_correct: 0, in_wrongbook: true, last_practiced_at: '2026-12-27T10:00:00Z' },
      2: { total_attempts: 1, wrong_count: 1, consecutive_correct: 0, in_wrongbook: true, last_practiced_at: '2026-12-27T09:00:00Z' },
    },
    meta: { 1: { user_note: 'keep note' } },
    growth: { reviews: { 1: { stage: 1, next_review_at: '2026-12-28', blindspot_count: 1 } } },
  });
  for (const mode of ['sprint', 'boss', 'review', 'wrongbook']) {
    const cloud = server({ jsonb: true });
    cloud.rows.set('probe', { pin: '1234', payload: seed(), updated_at: '2026-12-28T00:00:00Z' });
    const page = await device(cloud, { bankData, clock });
    if (mode === 'sprint') {
      await page.click('btn-start-sprint');
    } else if (mode === 'boss') {
      await page.click('btn-start-boss-quick');
    } else if (mode === 'review') {
      await page.click('btn-start-due-review');
    } else {
      await page.click('stat-wrong-card');
      await tick();
      await page.click('btn-practice-filtered');
    }
    await tick();
    assert.ok(page.$('view-study').classList.contains('is-active'), `${mode} should enter study`);
    await choose(page, 'A');
    await page.runTimers();
    assert.equal(page.$('verdict-banner').hidden, false, `${mode} verdict should stay visible`);
    // Trigger both focus and 30s interval auto-pull with jsonb key reordering
    await page.window.fire('focus');
    await tick();
    assert.ok(page.$('view-study').classList.contains('is-active'), `${mode} must stay in study after focus`);
    assert.ok(!page.$('view-dashboard').classList.contains('is-active'), `${mode} must not jump to dashboard`);
    if (page.interval) {
      await page.interval();
      await tick();
      assert.ok(page.$('view-study').classList.contains('is-active'), `${mode} must stay in study after 30s poll`);
    }
    assert.equal(page.$('verdict-banner').hidden, false, `${mode} answered result must not be cleared`);
    assert.equal(page.$('sheet-progress-mini').textContent.startsWith('1/'), true, `${mode} progress must remain`);
    if (mode === 'sprint') {
      await page.click('btn-next-q');
      await choose(page, 'A');
      await page.click('btn-next-q');
      await choose(page, 'A');
      assert.equal(page.$('challenge-report').hidden, false);
      assert.equal(Number(page.$('challenge-report-correct').textContent), 3);
    }
  }
});

test('non-clearing remote updates preserve active sprint progress and challenge report', async () => {
  const clock = { now: new Date(2026, 11, 28, 12).getTime() };
  const bankData = practiceBank(2);
  const cloud = server({ jsonb: true });
  const pc = await device(cloud, { bankData, clock });
  const phone = await device(cloud, { bankData, clock });

  await pc.click('btn-start-sprint');
  await tick();
  await choose(pc, 'A');
  await pc.runTimers();
  assert.ok(pc.$('view-study').classList.contains('is-active'));
  assert.equal(pc.$('sheet-progress-mini').textContent, '1/2');

  // Another device adds a free note (non-clearing remote update)
  await phone.window.fire('focus');
  await tick();
  await phone.click('btn-new-free-note');
  phone.$('free-note-title').value = '其他设备笔记';
  phone.$('free-note-content').value = '测试并发同步';
  await phone.click('btn-save-free-note');
  await tick();
  await phone.runTimers();

  await pc.window.fire('focus');
  await tick();
  assert.ok(pc.$('view-study').classList.contains('is-active'));
  assert.equal(pc.$('verdict-banner').hidden, false);
  assert.equal(pc.$('sheet-progress-mini').textContent, '1/2');
  assert.equal(pc.read().free_notes[0].title, '其他设备笔记');

  // Complete sprint to show challenge report, then receive another remote note update
  await pc.click('btn-next-q');
  await choose(pc, 'A');
  await pc.runTimers();
  assert.equal(pc.$('challenge-report').hidden, false);

  await phone.click('btn-new-free-note');
  phone.$('free-note-title').value = '结算页期间笔记';
  phone.$('free-note-content').value = '不应打断报告';
  await phone.click('btn-save-free-note');
  await tick();
  await phone.runTimers();

  await pc.window.fire('focus');
  await tick();
  assert.ok(pc.$('view-study').classList.contains('is-active'));
  assert.equal(pc.$('challenge-report').hidden, false);
  assert.equal(pc.$('workbench-grid').hidden, true);
  assert.equal(pc.read().free_notes[0].title, '结算页期间笔记');
});

test('remote reset still exits an active sprint back to dashboard', async () => {
  const cloud = server({ jsonb: true });
  const bankData = practiceBank(2);
  const pc = await device(cloud, { bankData });
  await pc.click('btn-start-sprint');
  await tick();
  await choose(pc, 'A');
  await pc.runTimers();
  assert.ok(pc.$('view-study').classList.contains('is-active'));

  const other = await device(cloud, { bankData });
  await other.reset();
  await pc.window.fire('focus');
  await tick();
  assert.ok(pc.$('view-dashboard').classList.contains('is-active'));
  assert.ok(!pc.$('view-study').classList.contains('is-active'));
});
