/* ============================================================
   PMP 刷题工坊 — Frontend Application Logic
   Vanilla JS SPA, XSS-safe rendering, LAN & mobile friendly
   ============================================================ */

(() => {
  'use strict';

  const IS_STATIC = !!window.PMP_STATIC_MODE;
  const build = document.currentScript?.src && new URL(document.currentScript.src).searchParams.get('v');
  const STATIC_USERS_KEY = 'pmp_studio_v1::users';
  const STATIC_ACTIVE_USER_KEY = 'pmp_active_user_id';
  const STATIC_USER_PREFIX = 'pmp_studio_v1::user::';
  const STATIC_PIN_PREFIX = 'pmp_studio_v1::pin::';
  const STATIC_SESSION_PREFIX = 'pmp_studio_v1::sessions::';
  const LOCAL_SESSION_KEY = 'pmp_local_sessions_v1';
  let staticBankPromise = null;
  let cloudConfigPromise = null;
  let cloudPushTimer = null;
  const syncQueues = new Map();
  let syncSession = 0;
  let pendingUrlUser = '';
  let authMode = 'login';
  let authInFlight = false;
  let usernameCheckTimer = null;
  let usernameCheckSeq = 0;
  let usernameCheckState = { uid: '', status: 'idle' };

  const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
  const CHALLENGE_MODES = ['sprint', 'boss', 'review'];
  const PRACTICE_MODES = ['practice', 'wrongbook', ...CHALLENGE_MODES];
  const AI_PRESETS = {
    'flash-fast': { model: 'deepseek-flash', thinking: false, reasoning_effort: 'none', label: 'Flash 极速' },
    'flash-think': { model: 'deepseek-flash', thinking: true, reasoning_effort: 'low', label: 'Flash 深度思考' },
    'v4-pro': { model: 'deepseek-v4-pro', thinking: true, reasoning_effort: 'high', label: 'V4 Pro 强推理' },
  };

  const state = {
    view: 'dashboard',
    health: null,
    papers: [],
    summary: null,
    exams: [],

    // Import studio
    importTab: 'upload',
    pdfFile: null,
    answerFiles: [],
    scanData: null,
    selectedScanPdf: null,
    selectedScanImages: new Set(),
    preview: null,
    editingCellQNo: null,
    previewAllExpanded: false,

    // Study / Exam workbench
    mode: 'practice',
    growth: emptyGrowth(),
    combo: 0,
    sessionMaxCombo: 0,
    bossHearts: 3,
    bossGameOver: false,
    challengeStartedAt: 0,
    challengeReport: null,
    currentGuessed: false,
    displayedQuestionId: null,
    paceTimer: null,
    paceQuestionId: null,
    paceStartedAt: 0,
    paceOvertime: false,
    studyTitle: '',
    studyReturnView: 'dashboard',
    studyModeCustomLabel: '',
    studyCheckpointKey: null,
    pendingResume: null,
    studyPaperId: null,
    questions: [],
    currentIndex: 0,
    practiceResults: {}, // qId -> { selected, is_correct, correct_answer }
    submittingPracticeIds: new Set(),
    multiSelections: {}, // qId -> Set(letters)
    eliminated: {}, // qId -> Set(letters) excluded by long-press / right-click
    sessionFlagged: new Set(), // temporary doubt flags for current practice/wrongbook/recite session
    examSession: null,
    examDraft: {}, // qId -> array of letters
    examFlagged: new Set(),
    examTimerId: null,
    examRemainingSec: 0,
    examElapsedSec: 0,
    examFlagFilter: false,
    examReport: null,
    examReportFilter: 'all',
    examConfigPaper: null,
    noteSaveTimer: null,
    noteSavePendingFn: null,

    // Wrongbook
    wbTab: 'wrong',
    wbSort: 'wrong_desc', // 'wrong_desc' | 'wrong_asc'
    wbItems: [],

    // Notes module
    notesTab: 'question', // 'question' | 'free'
    questionNotes: [],
    freeNotes: [],
    activeQNoteDetail: null,
    editingFreeNoteId: null,

    // Static mode user & cloud sync
    userId: '',
    cloudConfig: null,
    cloudStatus: 'off', // 'off' | 'syncing' | 'synced' | 'error'
    cloudLastAt: '',
    cloudError: '',

    // Batch AI modal
    batchAiPaper: null,
    batchAiQuestions: [],
    batchAiRunning: false,
    batchAiStopRequested: false,

    // Question editor
    editingQuestion: null,
    editingQuestionDraft: null,
  };

  // ==================== DOM Helpers ====================
  const $ = (id) => document.getElementById(id);
  const qs = (sel, root = document) => root.querySelector(sel);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function toast(msg, type = 'info', ms = 2600) {
    const el = document.createElement('div');
    el.className = `toast ${type === 'error' ? 'is-error' : type === 'success' ? 'is-success' : ''}`;
    el.textContent = msg;
    $('toast-stack')?.appendChild?.(el);
    setTimeout(() => el.remove(), ms);
  }

  // ==================== Growth & review schedule ====================
  function emptyGrowth() {
    return {
      daily_log: {}, best_combo: 0, boss_clears: 0, sprints: [], reviews: {},
      goals: { daily_questions: 20, daily_cleared: 5 }, celebrated_day: '',
    };
  }

  function localDateStr(d = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function addDaysStr(dateStr, days) {
    const date = new Date(`${dateStr}T12:00:00`);
    date.setDate(date.getDate() + days);
    return localDateStr(date);
  }

  function validDay(day) {
    if (typeof day !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(day) || day.startsWith('0000')) return '';
    const date = new Date(day + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : '';
  }

  function normalizeGrowth(raw) {
    const obj = v => v && typeof v === 'object' && !Array.isArray(v);
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
    const growth = emptyGrowth();
    if (!obj(raw)) return growth;
    growth.best_combo = count(raw.best_combo);
    growth.boss_clears = count(raw.boss_clears);
    growth.celebrated_day = validDay(raw.celebrated_day);
    const questions = raw.goals?.daily_questions;
    const cleared = count(raw.goals?.daily_cleared);
    if ([10, 20, 30, 50].includes(questions)) growth.goals.daily_questions = questions;
    if (cleared >= 1 && cleared <= 100) growth.goals.daily_cleared = cleared;
    for (const [day, log] of Object.entries(obj(raw.daily_log) ? raw.daily_log : {})) {
      if (!validDay(day) || !obj(log)) continue;
      growth.daily_log[day] = {
        answered: count(log.answered), correct: count(log.correct), wrong_cleared: count(log.wrong_cleared),
      };
    }
    for (const [id, entry] of Object.entries(obj(raw.reviews) ? raw.reviews : {})) {
      if (!/^[1-9]\d{0,15}$/.test(id) || !count(Number(id)) || !obj(entry)) continue;
      growth.reviews[id] = {
        stage: Math.min(4, count(entry.stage)), next_review_at: validDay(entry.next_review_at),
        blindspot_count: count(entry.blindspot_count),
      };
    }
    if (Array.isArray(raw.sprints)) {
      growth.sprints = raw.sprints.filter(s => obj(s) && CHALLENGE_MODES.includes(s.mode)).slice(-30).map(s => {
        const time = s.finished_at;
        return {
          id: count(s.id), mode: s.mode, total: count(s.total), correct: count(s.correct),
          accuracy: Number.isFinite(s.accuracy) && s.accuracy >= 0 && s.accuracy <= 100 ? s.accuracy : 0,
          elapsed_sec: count(s.elapsed_sec), max_combo: count(s.max_combo),
          finished_at: typeof time === 'string' && validDay(time.slice(0, 10)) && time[10] === 'T'
            && Number.isFinite(Date.parse(time)) ? time : '',
        };
      });
    }
    return growth;
  }

  function computeStreak(dailyLog, todayStr = localDateStr()) {
    let day = dailyLog[todayStr]?.answered > 0 ? todayStr : addDaysStr(todayStr, -1);
    let streak = 0;
    while (dailyLog[day]?.answered > 0) {
      streak++;
      day = addDaysStr(day, -1);
    }
    return streak;
  }

  function computePmpBand(totalAttempts, accuracy) {
    if (totalAttempts < 10) return { code: '样本积累中', label: '样本积累中', cls: 'is-muted' };
    if (accuracy < 55) return { code: 'NI', label: 'NI · 需加强', cls: 'is-danger' };
    if (accuracy < 70) return { code: 'BT', label: 'BT · 接近目标', cls: 'is-warn' };
    if (accuracy < 83) return { code: 'T', label: 'T · 达到目标', cls: 'is-primary' };
    return { code: 'AT', label: 'AT · 高于目标', cls: 'is-success' };
  }

  function computeCareerRank(totalAttempts, accuracy, bestExamAcc) {
    if (totalAttempts >= 800 && accuracy >= 85 && bestExamAcc >= 80) return '3A 准持证人';
    if (totalAttempts >= 500 && accuracy >= 78) return '项目集总监';
    if (totalAttempts >= 250 && accuracy >= 70) return '高级项目经理';
    if (totalAttempts >= 100 && accuracy >= 60) return '敏捷实践者';
    if (totalAttempts >= 30) return '项目协调员';
    return '项目新人';
  }

  function computeMilestones(growth, totalAttempts, bestExamAcc, streak) {
    return [
      { id: 'first10', icon: '✦', label: '初试锋芒', desc: '累计作答 10 题', unlocked: totalAttempts >= 10 },
      { id: 'combo5', icon: '⚡', label: '五连斩', desc: '连续答对 5 题', unlocked: growth.best_combo >= 5 },
      { id: 'combo10', icon: '🔥', label: '十连神话', desc: '连续答对 10 题', unlocked: growth.best_combo >= 10 },
      { id: 'boss1', icon: '🛡️', label: '错题克星', desc: '通过一次 BOSS 战', unlocked: growth.boss_clears >= 1 },
      { id: 'streak7', icon: '🗓️', label: '七日坚持', desc: '连续练习 7 天', unlocked: streak >= 7 },
      { id: 'exam80', icon: '🏆', label: '模考大师', desc: '模考正确率达到 80%', unlocked: bestExamAcc >= 80 },
    ];
  }

  function getDueReviewIds(growth, validIdsSet, todayStr = localDateStr()) {
    return Object.entries(growth.reviews)
      .filter(([id, r]) => r.stage >= 1 && r.stage <= 3 && r.next_review_at && r.next_review_at <= todayStr
        && (!validIdsSet || validIdsSet.has(Number(id))))
      .map(([id]) => Number(id));
  }

  // ==================== Static Mode Storage (Per-User Isolation) ====================
  function sanitizeUserId(raw) {
    // IDs are storage keys and JSON strings, not filenames. Keep distinct IDs
    // distinct and drop a lone surrogate if maxlength cuts through an emoji.
    const cleaned = String(raw ?? '').trim().slice(0, 32).replace(/[\uD800-\uDFFF]/gu, '').trim();
    return cleaned || 'default';
  }

  function getKnownUsers() {
    try {
      const arr = JSON.parse(localStorage.getItem(STATIC_USERS_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && u) : [];
    } catch {
      return [];
    }
  }

  function saveKnownUser(uid) {
    const users = getKnownUsers();
    if (!users.includes(uid)) {
      users.push(uid);
      localStorage.setItem(STATIC_USERS_KEY, JSON.stringify(users));
    }
  }

  function isStaticAuthenticated() {
    return Boolean(state.userId && getSavedPin(state.userId));
  }

  function initStaticUser() {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('u');
    const saved = localStorage.getItem(STATIC_ACTIVE_USER_KEY);
    pendingUrlUser = '';
    if (fromUrl) {
      const urlUser = sanitizeUserId(fromUrl);
      if (getSavedPin(urlUser)) {
        state.userId = urlUser;
        localStorage.setItem(STATIC_ACTIVE_USER_KEY, state.userId);
        saveKnownUser(state.userId);
      } else {
        state.userId = '';
        pendingUrlUser = urlUser;
      }
    } else if (saved) {
      const savedUser = sanitizeUserId(saved);
      if (getSavedPin(savedUser)) {
        state.userId = savedUser;
        saveKnownUser(state.userId);
      } else {
        state.userId = '';
      }
    } else {
      state.userId = '';
    }
    updateUserPill();
  }

  function updateUserPill() {
    const pill = $('btn-user-profile');
    if (!pill) return;
    pill.hidden = !IS_STATIC;
    $('user-pill-label').textContent = '用户中心';
    pill.classList.toggle('is-synced', state.cloudStatus === 'synced');
    const aiPill = $('ai-status-pill');
    const aiText = $('ai-status-text');
    if (IS_STATIC && aiPill && aiText) {
      if (!state.userId) {
        aiPill.classList.remove('is-ok');
        aiPill.classList.add('is-warn');
        aiText.textContent = '未登录 · 点此登录或注册';
      } else if (state.cloudStatus === 'synced') {
        aiPill.classList.remove('is-warn');
        aiPill.classList.add('is-ok');
        aiText.textContent = `用户名：${state.userId} · 已云端同步`;
      } else if (state.cloudStatus === 'syncing') {
        aiPill.classList.remove('is-warn');
        aiPill.classList.add('is-ok');
        aiText.textContent = `用户名：${state.userId} · 同步中...`;
      } else if (state.cloudStatus === 'error') {
        aiPill.classList.remove('is-ok');
        aiPill.classList.add('is-warn');
        aiText.textContent = `用户名：${state.userId} · 同步异常`;
      } else {
        aiPill.classList.remove('is-ok');
        aiPill.classList.add('is-warn');
        aiText.textContent = `用户名：${state.userId} · 点此登录同步`;
      }
    }
    updateCloudModalUI();
  }

  function pinStorageKey(uid = state.userId) {
    return `${STATIC_PIN_PREFIX}${uid}`;
  }

  function getSavedPin(uid = state.userId) {
    if (!uid) return '';
    return localStorage.getItem(pinStorageKey(uid)) || '';
  }

  function setSavedPin(pin, uid = state.userId) {
    if (!uid) return;
    if (pin) localStorage.setItem(pinStorageKey(uid), pin);
    else localStorage.removeItem(pinStorageKey(uid));
  }

  function hasStoreData(store) {
    if (!store || typeof store !== 'object') return false;
    const g = normalizeGrowth(store.growth);
    return (
      Object.keys(g.daily_log).length > 0 || g.best_combo > 0 || g.boss_clears > 0 ||
      g.sprints.length > 0 || Object.keys(g.reviews).length > 0 || !!g.celebrated_day ||
      g.goals.daily_questions !== 20 || g.goals.daily_cleared !== 5 ||
      Object.keys(store.stats || {}).length > 0 ||
      Object.keys(store.meta || {}).length > 0 ||
      (store.exams || []).length > 0 ||
      (store.free_notes || []).length > 0 ||
      Object.keys(store.checkpoints || {}).length > 0
    );
  }

  async function loadCloudConfig() {
    if (!IS_STATIC) return null;
    if (!cloudConfigPromise) {
      cloudConfigPromise = fetch('./cloud_sync.json', { cache: 'no-store' })
        .then(async (res) => {
          if (!res.ok) return null;
          const cfg = await res.json();
          return cfg && cfg.url && cfg.anon_key ? cfg : null;
        })
        .catch(() => null);
    }
    state.cloudConfig = await cloudConfigPromise;
    if (!state.cloudConfig) cloudConfigPromise = null;
    return state.cloudConfig;
  }

  async function callSupabaseRpc(fnName, payload) {
    const cfg = state.cloudConfig || (await loadCloudConfig());
    if (!cfg) throw new Error('云同步服务未配置');
    const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: {
        apikey: cfg.anon_key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `云同步请求失败 (${res.status})`);
    if (data?.ok !== true) throw new Error(data?.error || '云同步响应异常');
    return data;
  }

  function normalizeFreeNotes(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((n) => n && typeof n === 'object' && Number.isInteger(Number(n.id)) && Number(n.id) > 0)
      .map((n) => ({
        id: Number(n.id),
        title: typeof n.title === 'string' ? n.title : '',
        content: typeof n.content === 'string' ? n.content : '',
        created_at: typeof n.created_at === 'string' ? n.created_at : '',
        updated_at: typeof n.updated_at === 'string' ? n.updated_at : '',
      }));
  }

  function normalizeExams(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => s && typeof s === 'object' && !Array.isArray(s))
      .map((s) => {
        const exam = { ...s };
        for (const key of ['id', 'paper_id', 'duration_sec', 'elapsed_sec', 'correct_count', 'total_questions']) {
          const value = typeof s[key] === 'string' ? Number(s[key]) : s[key];
          exam[key] = Number.isFinite(value) ? value : 0;
        }
        return exam;
      });
  }

  function normalizeCheckpoints(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    Object.entries(raw).forEach(([k, v]) => {
      if (k && v && typeof v === 'object' && !Array.isArray(v)) out[k] = v;
    });
    return out;
  }

  function normalizeStorePayload(raw) {
    if (!raw || typeof raw !== 'object') return emptyUserStore();
    const freeNotes = normalizeFreeNotes(raw.free_notes);
    const maxNoteId = freeNotes.reduce((m, n) => Math.max(m, n.id), 0);
    const nextFreeId = Number.isInteger(raw.next_free_note_id) && raw.next_free_note_id > maxNoteId
      ? raw.next_free_note_id
      : maxNoteId + 1;
    return {
      stats: raw.stats && typeof raw.stats === 'object' ? raw.stats : {},
      meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
      exams: normalizeExams(raw.exams),
      next_exam_id: Number.isInteger(raw.next_exam_id) && raw.next_exam_id > 0 ? raw.next_exam_id : 1,
      free_notes: freeNotes,
      next_free_note_id: nextFreeId,
      checkpoints: normalizeCheckpoints(raw.checkpoints),
      growth: normalizeGrowth(raw.growth),
      client_updated_at: Number.isFinite(Number(raw.client_updated_at)) ? Number(raw.client_updated_at) : 0,
      reset_id: typeof raw.reset_id === 'string' ? raw.reset_id : '',
    };
  }

  function canonicalJson(value) {
    if (Array.isArray(value)) {
      return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
    }
    if (value && typeof value === 'object') {
      const entries = Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
      return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function timeNowShort() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function updateCloudModalUI() {
    const block = $('cloud-sync-block');
    if (!block) return;
    const badge = $('cloud-sync-badge');
    const detail = $('cloud-sync-detail');
    const disBtn = $('btn-cloud-disconnect');
    const pin = getSavedPin();
    $('btn-reset-user-data').textContent = pin ? '清空当前用户数据（含云端）' : '仅清空本设备数据';

    if (state.cloudStatus === 'synced') {
      badge.className = 'chip is-success';
      badge.textContent = '已开启云同步';
      detail.textContent = `最近同步：${state.cloudLastAt || '刚刚'}（自动保存）`;
      disBtn.hidden = false;
    } else if (state.cloudStatus === 'syncing') {
      badge.className = 'chip is-primary';
      badge.textContent = '同步中...';
      detail.textContent = '正在与 Supabase 云端同步数据...';
      disBtn.hidden = !pin;
    } else if (state.cloudStatus === 'error') {
      badge.className = 'chip is-danger';
      badge.textContent = '同步异常';
      detail.textContent = state.cloudError || '请检查网络或密码';
      if (pin && readUserStore()._pending) detail.textContent += '（本地更改待上传，联网后自动重试）';
      disBtn.hidden = !pin;
    } else {
      badge.className = 'chip';
      badge.textContent = '未开启';
      detail.textContent = state.userId
        ? '尚未在本设备登录（仅保存在当前浏览器）'
        : '请输入用户名和密码以创建或登录账号';
      disBtn.hidden = true;
    }
  }

  // Serialize requests per profile. Read the latest durable snapshot when a job starts.
  function syncProgress(uid, pin, interactive = false, mode = 'auto') {
    if (!IS_STATIC || !pin) return Promise.resolve(false);
    const session = syncSession;
    const previous = syncQueues.get(uid) || Promise.resolve();
    const job = previous.then(() => syncOnce(uid, pin, interactive, session, mode));
    syncQueues.set(uid, job);
    return job.finally(() => {
      if (syncQueues.get(uid) === job) syncQueues.delete(uid);
    });
  }

  async function checkUsernameExists(uid) {
    const cfg = state.cloudConfig || (await loadCloudConfig());
    if (!cfg) return { status: 'unknown' };
    try {
      const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/rest/v1/rpc/sync_load`, {
        method: 'POST',
        headers: {
          apikey: cfg.anon_key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_user_id: uid, p_pin: '__probe_check_only__' }),
      });
      if (!res.ok) return { status: 'unknown' };
      const data = await res.json().catch(() => ({}));
      if (data?.ok === true && data?.exists === false) return { status: 'available' };
      if (data?.exists === true || (data?.ok === false && /PIN|口令|密码/i.test(data?.error || ''))) {
        return { status: 'exists' };
      }
      return { status: 'unknown' };
    } catch {
      return { status: 'unknown' };
    }
  }

  async function syncOnce(uid, pin, interactive, session, mode = 'auto') {
    const key = userStorageKey(uid);
    const savedPin = getSavedPin(uid);
    if (!interactive && savedPin !== pin) return false;
    try {
      const before = localStorage.getItem(key);
      const local = readUserStore(uid);
      // After a switch, only finish queued writes for the original saved profile.
      const cancelled = () => session !== syncSession && (interactive || !local._pending);
      const changed = () => cancelled() || savedPin !== getSavedPin(uid) || before !== localStorage.getItem(key);
      if (cancelled()) return false;
      if (session === syncSession) {
        state.cloudStatus = 'syncing';
        state.cloudError = '';
        updateUserPill();
      }
      const auth = { p_user_id: uid, p_pin: pin };
      const res = await callSupabaseRpc('sync_load', auth);
      if (changed()) return false;
      if (typeof res.exists !== 'boolean' || (res.exists && (!res.payload || typeof res.payload !== 'object'))) {
        throw new Error('云端档案格式异常，已暂停同步');
      }
      if (mode === 'register' && res.exists) {
        usernameCheckState = { uid, status: 'exists' };
        renderUsernameCheckHint();
        throw new Error('用户名已存在请更换用户名或直接登录');
      }
      if (mode === 'login' && !res.exists) {
        throw new Error('该用户名尚未注册，请先切换到「注册」');
      }

      const remote = normalizeStorePayload(res.payload);
      // A clock cannot establish whether this device edited an old copy. Only
      // explicit local changes may upload, and a reset invalidates earlier edits.
      const resetting = local._pending === 'reset';
      const obsolete = res.exists && remote.reset_id !== local.reset_id && local._pending === 'edit';
      const alreadyCleared = resetting && remote.reset_id === local.reset_id && !hasStoreData(local);
      const upload = !res.exists || (local._pending && !obsolete && !alreadyCleared);
      let next = remote;
      if (upload) {
        next = normalizeStorePayload(local);
        if (local._pending === 'import') next.reset_id = remote.reset_id;
        const payload = resetting ? { ...next, reset_from: remote.reset_id } : next;
        await callSupabaseRpc('sync_save', { ...auth, p_payload: payload });
        if (changed()) return false;
        if (resetting) {
          const check = await callSupabaseRpc('sync_load', auth);
          if (changed()) return false;
          if (!check.exists || check.payload?.reset_id !== next.reset_id ||
              (!hasStoreData(next) && hasStoreData(check.payload))) {
            throw new Error('云端未确认清空');
          }
        }
      }
      const switched = uid !== state.userId;
      const remoteChanged = !upload && canonicalJson(normalizeStorePayload(local)) !== canonicalJson(next);
      if (interactive) setSavedPin(pin, uid);
      const updated = JSON.stringify(next);
      if (updated !== before) localStorage.setItem(key, updated);
      if (session !== syncSession) return true;
      if (switched) activateStaticUser(uid);
      state.cloudStatus = 'synced';
      state.cloudLastAt = timeNowShort();
      state.cloudError = '';
      updateUserPill();
      if (!switched && remoteChanged) refreshProgressView(next);
      if (obsolete) toast('其他设备已清空记录，已丢弃清空前的待上传进度', 'info');
      else if (interactive) toast(hasStoreData(next) ? '进度同步成功' : '已同步，当前记录为空', 'success');
      return true;
    } catch (err) {
      if (session !== syncSession) return false;
      let msg = err.message || '连接云端失败';
      if (mode === 'register' && /PIN|口令|密码/i.test(msg)) {
        msg = '用户名已存在请更换用户名或直接登录';
        usernameCheckState = { uid, status: 'exists' };
        renderUsernameCheckHint();
      }
      state.cloudStatus = 'error';
      state.cloudError = msg;
      updateUserPill();
      if (interactive) toast(mode === 'register' && /用户名已存在/.test(msg) ? msg : '云同步失败：' + msg, 'error');
      return false;
    }
  }

  function syncCurrentUser() {
    clearTimeout(cloudPushTimer);
    cloudPushTimer = null;
    return syncProgress(state.userId, getSavedPin());
  }

  function scheduleCloudPush() {
    clearTimeout(cloudPushTimer);
    state.cloudStatus = 'syncing';
    updateUserPill();
    cloudPushTimer = setTimeout(syncCurrentUser, 600);
  }

  function refreshProgressView(store) {
    state.growth = normalizeGrowth(store.growth);
    const stale = !hasStoreData(store) ||
      (state.studyCheckpointKey && !store.checkpoints[state.studyCheckpointKey]) ||
      (state.pendingResume && !store.checkpoints[state.pendingResume.key]);
    if (stale) clearStudyProgress();
    if (state.view === 'study' && (stale || state.examReport || state.mode === 'exam')) {
      switchView('dashboard', { skipCheckpointSave: true });
      return;
    }
    loadDashboard();
    if (state.view === 'wrongbook') loadWrongbook();
    if (state.view === 'notes') loadNotes();
    if (state.view !== 'study' || state.challengeReport) return;
    state.questions = state.questions.map(q => {
      const next = mergeStaticQuestion(q, store);
      if (!CHALLENGE_MODES.includes(state.mode) && (!next.stats.total_attempts || q.stats?.last_practiced_at !== next.stats.last_practiced_at)) {
        delete state.practiceResults[q.id];
      }
      return next;
    });
    renderCurrentQuestion();
    renderAnswerSheet();
  }

  function userStorageKey(uid = state.userId) {
    return `${STATIC_USER_PREFIX}${uid}`;
  }

  function emptyUserStore() {
    return {
      stats: {},
      meta: {},
      exams: [],
      next_exam_id: 1,
      free_notes: [],
      next_free_note_id: 1,
      checkpoints: {},
      growth: emptyGrowth(),
      client_updated_at: 0,
      reset_id: '',
    };
  }

  function readUserStore(uid = state.userId) {
    try {
      const raw = JSON.parse(localStorage.getItem(userStorageKey(uid)) || 'null');
      const store = normalizeStorePayload(raw);
      if (raw?._pending) store._pending = raw._pending;
      return store;
    } catch {
      return emptyUserStore();
    }
  }

  function writeUserStore(store, action = 'edit') {
    const next = { ...normalizeStorePayload(store), client_updated_at: Date.now() };
    const bound = !!getSavedPin();
    if (bound) {
      // Keep the intent and payload in the same atomic localStorage write.
      next._pending = action === 'edit' ? store._pending || 'edit' : action;
      if (action === 'reset') next.reset_id = crypto.randomUUID();
    }
    localStorage.setItem(userStorageKey(), JSON.stringify(next));
    saveKnownUser(state.userId);
    if (bound && action === 'edit') scheduleCloudPush();
  }

  async function getStaticBank() {
    if (!staticBankPromise) {
      staticBankPromise = fetch('./data/bank.json', { cache: 'no-store' }).then(async (res) => {
        if (!res.ok) throw new Error(`题库加载失败 (${res.status})`);
        return res.json();
      }).catch(err => {
        staticBankPromise = null;
        throw err;
      });
    }
    return staticBankPromise;
  }

  function mergeStaticQuestion(q, store) {
    const st = store.stats[String(q.id)] || {};
    const m = store.meta[String(q.id)] || {};
    return {
      ...q,
      user_note: m.user_note ?? '',
      is_starred: !!m.is_starred,
      is_flagged: !!m.is_flagged,
      stats: {
        total_attempts: st.total_attempts || 0,
        correct_count: st.correct_count || 0,
        wrong_count: st.wrong_count || 0,
        consecutive_correct: st.consecutive_correct || 0,
        in_wrongbook: !!st.in_wrongbook,
        last_selected: Array.isArray(st.last_selected) ? st.last_selected : [],
        last_is_correct: st.last_is_correct ?? null,
        last_practiced_at: st.last_practiced_at ?? null,
      },
    };
  }

  function recordStaticAttempt(store, q, selected) {
    const ans = [...(q.answer || [])].sort();
    const sel = Array.from(new Set(selected || [])).sort();
    const isCorrect = sel.length > 0 && sel.join(',') === ans.join(',');
    const key = String(q.id);
    const prev = store.stats[key] || {
      total_attempts: 0,
      correct_count: 0,
      wrong_count: 0,
      consecutive_correct: 0,
      in_wrongbook: false,
      last_selected: [],
      last_is_correct: null,
      last_practiced_at: null,
    };
    const nextConsec = isCorrect ? (prev.consecutive_correct || 0) + 1 : 0;
    const nextInWrong = !isCorrect ? true : nextConsec >= 2 ? false : !!prev.in_wrongbook;
    store.stats[key] = {
      total_attempts: (prev.total_attempts || 0) + 1,
      correct_count: (prev.correct_count || 0) + (isCorrect ? 1 : 0),
      wrong_count: (prev.wrong_count || 0) + (isCorrect ? 0 : 1),
      consecutive_correct: nextConsec,
      in_wrongbook: nextInWrong,
      last_selected: sel,
      last_is_correct: isCorrect,
      last_practiced_at: new Date().toISOString(),
    };
    return isCorrect;
  }

  function pct100(correct, total) {
    return total > 0 ? Math.round((10000 * correct) / total) / 100 : 0;
  }

  async function staticApi(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body && typeof opts.body === 'object' ? opts.body : {};
    const parsed = new URL(url, window.location.href);
    const path = parsed.pathname;

    if (path === '/api/health') {
      return {
        ok: true,
        static_mode: true,
        deepseek_configured: false,
        default_model: 'deepseek-flash',
        models: [],
        ocr_engine: '静态版（本地导入）',
        lan_urls: [window.location.href.split('?')[0]],
        default_scan_dir: '',
      };
    }

    if (path === '/api/growth' && (method === 'GET' || method === 'PUT')) {
      const store = readUserStore();
      if (method === 'PUT') {
        store.growth = normalizeGrowth(body.growth || body);
        writeUserStore(store);
      }
      return { growth: store.growth };
    }

    const uid = state.userId;
    const bank = await getStaticBank();
    if (uid !== state.userId) throw new Error('用户已切换');
    const store = readUserStore();

    if (path === '/api/papers' && method === 'GET') {
      let totalPracticed = 0;
      let totalAttempts = 0;
      let totalCorrect = 0;
      let totalWrong = 0;
      let totalStarred = 0;
      const papers = (bank.papers || []).map((p) => {
        const qs = (bank.questions || []).filter((q) => q.paper_id === p.id).map((q) => mergeStaticQuestion(q, store));
        const practiced = qs.filter((q) => q.stats.total_attempts > 0).length;
        const attempts = qs.reduce((a, q) => a + q.stats.total_attempts, 0);
        const correct = qs.reduce((a, q) => a + q.stats.correct_count, 0);
        const wrong = qs.filter((q) => q.stats.in_wrongbook).length;
        const starred = qs.filter((q) => q.is_starred).length;
        const aiCount = qs.filter((q) => !!q.ai_explanation).length;
        const lastExam = store.exams.find((ex) => ex.paper_id === p.id && ex.status === 'submitted');
        totalPracticed += practiced;
        totalAttempts += attempts;
        totalCorrect += correct;
        totalWrong += wrong;
        totalStarred += starred;
        return {
          ...p,
          practiced_questions: practiced,
          total_attempts: attempts,
          correct_count: correct,
          wrongbook_count: wrong,
          starred_count: starred,
          ai_explained_count: aiCount,
          last_exam_accuracy: lastExam ? pct100(lastExam.correct_count, lastExam.total_questions) : null,
          accuracy: pct100(correct, attempts),
        };
      });
      return {
        papers,
        summary: {
          total_papers: papers.length,
          total_questions: papers.reduce((a, p) => a + (p.question_count || 0), 0),
          practiced_questions: totalPracticed,
          total_attempts: totalAttempts,
          accuracy: pct100(totalCorrect, totalAttempts),
          wrongbook_count: totalWrong,
          starred_count: totalStarred,
        },
      };
    }

    let m = path.match(/^\/api\/papers\/(\d+)$/);
    if (m && method === 'GET') {
      const pid = Number(m[1]);
      const paper = (bank.papers || []).find((p) => p.id === pid);
      if (!paper) throw new Error('试卷不存在');
      const questions = (bank.questions || [])
        .filter((q) => q.paper_id === pid)
        .sort((a, b) => a.q_no - b.q_no)
        .map((q) => mergeStaticQuestion(q, store));
      return { paper, questions };
    }

    if (path === '/api/practice/submit' && method === 'POST') {
      if (!PRACTICE_MODES.includes(body.mode ?? 'practice')) throw new Error('练习模式无效');
      const qRaw = (bank.questions || []).find((q) => q.id === Number(body.question_id));
      if (!qRaw) throw new Error('题目不存在');
      const sel = Array.from(new Set((body.selected || []).map((s) => String(s).toUpperCase()))).sort();
      const isCorrect = recordStaticAttempt(store, qRaw, sel);
      writeUserStore(store);
      const q = mergeStaticQuestion(qRaw, store);
      return { is_correct: isCorrect, correct_answer: q.answer, selected: sel, question: q, stats: q.stats };
    }

    m = path.match(/^\/api\/questions\/(\d+)$/);
    if (m && method === 'PATCH') {
      const qid = Number(m[1]);
      const qRaw = (bank.questions || []).find((q) => q.id === qid);
      if (!qRaw) throw new Error('题目不存在');
      const key = String(qid);
      if (!store.meta[key]) store.meta[key] = {};
      if ('user_note' in body) store.meta[key].user_note = String(body.user_note || '');
      if ('is_starred' in body) store.meta[key].is_starred = !!body.is_starred;
      if ('is_flagged' in body) store.meta[key].is_flagged = !!body.is_flagged;
      if ('in_wrongbook' in body) {
        if (!store.stats[key]) {
          store.stats[key] = { total_attempts: 0, correct_count: 0, wrong_count: 0, consecutive_correct: 0, in_wrongbook: false, last_selected: [], last_is_correct: null, last_practiced_at: null };
        }
        store.stats[key].in_wrongbook = !!body.in_wrongbook;
      }
      writeUserStore(store);
      return { question: mergeStaticQuestion(qRaw, store) };
    }

    if (path === '/api/wrongbook' && method === 'GET') {
      const paperId = parsed.searchParams.get('paper_id');
      const starredOnly = ['1', 'true', 'yes'].includes((parsed.searchParams.get('starred_only') || '').toLowerCase());
      const includeMastered = ['1', 'true', 'yes'].includes((parsed.searchParams.get('include_mastered') || '').toLowerCase());
      const sort = parsed.searchParams.get('sort') || 'wrong_desc';
      const kw = (parsed.searchParams.get('q') || '').trim().toLowerCase();
      const items = (bank.questions || [])
        .map((q) => mergeStaticQuestion(q, store))
        .filter((q) => {
          if (paperId && q.paper_id !== Number(paperId)) return false;
          if (starredOnly && !q.is_starred) return false;
          if (!includeMastered && !q.stats.in_wrongbook) return false;
          if (kw) {
            const blob = `${q.stem} ${Object.values(q.options || {}).join(' ')} ${q.user_note || ''}`.toLowerCase();
            if (!blob.includes(kw)) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const wa = a.stats?.wrong_count || 0;
          const wb = b.stats?.wrong_count || 0;
          if (wa !== wb) return sort === 'wrong_asc' ? wa - wb : wb - wa;
          const ta = String(a.stats?.last_practiced_at || '');
          const tb = String(b.stats?.last_practiced_at || '');
          if (ta !== tb) return tb.localeCompare(ta);
          return a.id - b.id;
        });
      return { items, total: items.length };
    }

    if (path === '/api/exams' && method === 'GET') {
      const paperId = parsed.searchParams.get('paper_id');
      const list = store.exams.filter((s) => !paperId || s.paper_id === Number(paperId));
      return { sessions: list };
    }

    if (path === '/api/exams/start' && method === 'POST') {
      const pid = Number(body.paper_id);
      const paper = (bank.papers || []).find((p) => p.id === pid);
      if (!paper) throw new Error('试卷不存在');
      const qs = (bank.questions || []).filter((q) => q.paper_id === pid).sort((a, b) => a.q_no - b.q_no).map((q) => mergeStaticQuestion(q, store));
      const session = {
        id: store.next_exam_id++,
        paper_id: pid,
        duration_sec: Number(body.duration_sec) || paper.question_count * 77 || 2400,
        elapsed_sec: 0,
        total_questions: qs.length,
        correct_count: 0,
        status: 'in_progress',
        answers_draft: {},
        flagged: [],
        started_at: new Date().toISOString(),
        submitted_at: null,
      };
      store.exams.unshift(session);
      if (store.exams.length > 50) store.exams.length = 50;
      writeUserStore(store);
      return { session, questions: qs };
    }

    m = path.match(/^\/api\/exams\/(\d+)$/);
    if (m && method === 'GET') {
      const sid = Number(m[1]);
      const session = store.exams.find((s) => s.id === sid);
      if (!session) throw Object.assign(new Error('考试记录不存在'), { status: 404 });
      const paper = (bank.papers || []).find((p) => p.id === session.paper_id);
      const qs = (bank.questions || []).filter((q) => q.paper_id === session.paper_id).sort((a, b) => a.q_no - b.q_no).map((q) => mergeStaticQuestion(q, store));
      return { session, paper, questions: qs, attempts: [] };
    }

    if (m && method === 'PATCH') {
      const sid = Number(m[1]);
      const session = store.exams.find((s) => s.id === sid);
      if (!session || session.status !== 'in_progress') throw new Error('考试不存在或已提交');
      if (body.answers_draft) session.answers_draft = body.answers_draft;
      if (body.flagged) session.flagged = body.flagged;
      if (typeof body.elapsed_sec === 'number') session.elapsed_sec = body.elapsed_sec;
      writeUserStore(store);
      return { session };
    }

    m = path.match(/^\/api\/exams\/(\d+)\/submit$/);
    if (m && method === 'POST') {
      const sid = Number(m[1]);
      const session = store.exams.find((s) => s.id === sid);
      if (!session || session.status !== 'in_progress') throw new Error('考试不存在或已提交');
      const draft = body.answers_draft || session.answers_draft || {};
      const flagged = body.flagged || session.flagged || [];
      const elapsed = typeof body.elapsed_sec === 'number' ? body.elapsed_sec : session.elapsed_sec || 0;
      const qsRaw = (bank.questions || []).filter((q) => q.paper_id === session.paper_id).sort((a, b) => a.q_no - b.q_no);
      const items = qsRaw.map((q) => {
        const sel = Array.isArray(draft[String(q.id)]) ? draft[String(q.id)] : [];
        const ok = recordStaticAttempt(store, q, sel);
        return { question_id: q.id, q_no: q.q_no, selected: sel, correct_answer: q.answer, is_correct: ok };
      });
      const correct = items.filter((i) => i.is_correct).length;
      const answered = items.filter((i) => i.selected.length > 0).length;
      const total = items.length;
      session.answers_draft = draft;
      session.flagged = flagged;
      session.elapsed_sec = elapsed;
      session.correct_count = correct;
      session.status = 'submitted';
      session.submitted_at = new Date().toISOString();
      writeUserStore(store);
      items.forEach((it, idx) => {
        it.question = mergeStaticQuestion(qsRaw[idx], store);
      });
      return {
        session,
        summary: {
          total_questions: total,
          answered_count: answered,
          correct_count: correct,
          wrong_count: total - correct,
          unanswered_count: total - answered,
          accuracy: pct100(correct, total),
          elapsed_sec: elapsed,
        },
        items,
      };
    }

    if (path === '/api/notes' && method === 'GET') {
      const paperId = parsed.searchParams.get('paper_id');
      const kw = (parsed.searchParams.get('q') || '').trim().toLowerCase();
      const questionNotes = (bank.questions || [])
        .map((q) => mergeStaticQuestion(q, store))
        .filter((q) => {
          if (!String(q.user_note || '').trim()) return false;
          if (paperId && q.paper_id !== Number(paperId)) return false;
          if (kw) {
            const blob = `${q.stem} ${Object.values(q.options || {}).join(' ')} ${q.official_explanation || ''} ${q.ai_explanation || ''} ${q.user_note || ''}`.toLowerCase();
            if (!blob.includes(kw)) return false;
          }
          return true;
        })
        .sort((a, b) => (b.paper_id - a.paper_id) || (a.q_no - b.q_no));
      const freeNotes = (store.free_notes || [])
        .filter((n) => {
          if (!kw) return true;
          return `${n.title || ''} ${n.content || ''}`.toLowerCase().includes(kw);
        })
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || (b.id - a.id));
      return { question_notes: questionNotes, free_notes: freeNotes };
    }

    if (path === '/api/free-notes' && method === 'POST') {
      const title = String(body.title ?? '').trim();
      const content = String(body.content ?? '').trim();
      if (!title && !content) throw new Error('笔记标题和内容不能同时为空');
      const ts = new Date().toISOString();
      const note = { id: store.next_free_note_id++, title, content, created_at: ts, updated_at: ts };
      store.free_notes.unshift(note);
      writeUserStore(store);
      return { note };
    }

    m = path.match(/^\/api\/free-notes\/(\d+)$/);
    if (m && method === 'PATCH') {
      const nid = Number(m[1]);
      const note = (store.free_notes || []).find((n) => n.id === nid);
      if (!note) throw new Error('笔记不存在');
      const title = 'title' in body ? String(body.title ?? '').trim() : note.title;
      const content = 'content' in body ? String(body.content ?? '').trim() : note.content;
      if (!title && !content) throw new Error('笔记标题和内容不能同时为空');
      note.title = title;
      note.content = content;
      note.updated_at = new Date().toISOString();
      writeUserStore(store);
      return { note };
    }

    if (m && method === 'DELETE') {
      const nid = Number(m[1]);
      const idx = (store.free_notes || []).findIndex((n) => n.id === nid);
      if (idx < 0) throw new Error('笔记不存在');
      store.free_notes.splice(idx, 1);
      writeUserStore(store);
      return { ok: true };
    }

    throw new Error('静态托管版不支持此操作');
  }

  function encodeSyncPayload(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'PMP1:' + btoa(bin);
  }

  function decodeSyncPayload(raw) {
    const text = String(raw || '').trim();
    if (!text) throw new Error('请粘贴同步码或 JSON');
    let jsonStr = text;
    if (text.startsWith('PMP1:')) {
      const bin = atob(text.slice(5).trim());
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      jsonStr = new TextDecoder().decode(bytes);
    }
    const parsed = JSON.parse(jsonStr);
    const data = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    if (!data || typeof data !== 'object' || (!data.stats && !data.meta && !data.exams && !data.free_notes && !data.checkpoints && !data.growth)) {
      throw new Error('同步数据格式无效');
    }
    return normalizeStorePayload(data);
  }

  function renderUsernameCheckHint() {
    const hint = $('user-id-check-hint');
    const text = $('user-id-check-text');
    const link = $('btn-switch-to-login');
    const submitBtn = $('btn-cloud-connect');
    if (!hint || !text || !link || !submitBtn) return;

    const rawId = ($('user-id-input')?.value || '').trim();
    const uid = rawId ? sanitizeUserId(rawId) : '';
    const show = authMode === 'register' && rawId && usernameCheckState.uid === uid && usernameCheckState.status !== 'idle' && usernameCheckState.status !== 'unknown';
    submitBtn.disabled = authInFlight || (!!show && usernameCheckState.status === 'exists');
    if (!show) {
      hint.hidden = true;
      hint.className = 'auth-check-hint';
      text.textContent = '';
      link.hidden = true;
      return;
    }
    hint.hidden = false;
    if (usernameCheckState.status === 'checking') {
      hint.className = 'auth-check-hint is-checking';
      text.textContent = '正在检测用户名...';
      link.hidden = true;
    } else if (usernameCheckState.status === 'available') {
      hint.className = 'auth-check-hint is-available';
      text.textContent = '用户名可用';
      link.hidden = true;
    } else if (usernameCheckState.status === 'exists') {
      hint.className = 'auth-check-hint is-taken';
      text.textContent = '用户名已存在请更换用户名或直接登录';
      link.hidden = false;
    }
  }

  function scheduleUsernameCheck(immediate = false) {
    clearTimeout(usernameCheckTimer);
    usernameCheckTimer = null;
    if (!IS_STATIC || isStaticAuthenticated() || authMode !== 'register') {
      usernameCheckState = { uid: '', status: 'idle' };
      renderUsernameCheckHint();
      return;
    }
    const rawId = ($('user-id-input')?.value || '').trim();
    if (!rawId) {
      usernameCheckSeq++;
      usernameCheckState = { uid: '', status: 'idle' };
      renderUsernameCheckHint();
      return;
    }
    const uid = sanitizeUserId(rawId);
    if (usernameCheckState.uid === uid && (usernameCheckState.status === 'available' || usernameCheckState.status === 'exists')) {
      renderUsernameCheckHint();
      return;
    }
    const seq = ++usernameCheckSeq;
    const run = async () => {
      if (seq !== usernameCheckSeq || authMode !== 'register') return;
      usernameCheckState = { uid, status: 'checking' };
      renderUsernameCheckHint();
      const result = await checkUsernameExists(uid);
      const currentRaw = ($('user-id-input')?.value || '').trim();
      if (seq !== usernameCheckSeq || authMode !== 'register' || sanitizeUserId(currentRaw) !== uid || !currentRaw) return;
      usernameCheckState = { uid, status: result.status };
      renderUsernameCheckHint();
    };
    if (immediate) {
      run();
    } else {
      usernameCheckTimer = setTimeout(run, 350);
    }
  }

  function setAuthMode(mode, { keepUsername = true } = {}) {
    if (!isStaticAuthenticated()) syncSession++;
    authMode = mode === 'register' ? 'register' : 'login';
    const isReg = authMode === 'register';
    const loginTab = $('tab-auth-login');
    const regTab = $('tab-auth-register');
    if (loginTab) {
      loginTab.classList.toggle('is-active', !isReg);
      loginTab.setAttribute('aria-selected', String(!isReg));
    }
    if (regTab) {
      regTab.classList.toggle('is-active', isReg);
      regTab.setAttribute('aria-selected', String(isReg));
    }
    if ($('user-gate-title')) $('user-gate-title').textContent = isReg ? '注册新账号' : '登录账号';
    if ($('user-gate-desc')) {
      $('user-gate-desc').textContent = isReg
        ? '创建独立用户名和 4~32 位密码，跨设备自动同步进度。'
        : '输入已注册的用户名和密码，同步你的刷题进度。';
    }
    if (!keepUsername && $('user-id-input')) $('user-id-input').value = '';
    if ($('user-id-input')) $('user-id-input').placeholder = isReg ? '创建新用户名（如：zhangsan）' : '输入已注册的用户名';
    if ($('user-pin-input')) {
      $('user-pin-input').value = '';
      $('user-pin-input').placeholder = isReg ? '设置 4~32 位密码' : '输入登录密码';
      $('user-pin-input').setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
    }
    if ($('btn-cloud-connect')) $('btn-cloud-connect').textContent = isReg ? '注册并开始刷题' : '登录';
    if (state.cloudStatus === 'error' || (authInFlight && !isStaticAuthenticated())) {
      state.cloudStatus = 'off';
      state.cloudError = '';
      updateCloudModalUI();
    }
    clearTimeout(usernameCheckTimer);
    usernameCheckTimer = null;
    if (isReg && ($('user-id-input')?.value || '').trim()) {
      scheduleUsernameCheck(true);
    } else {
      usernameCheckSeq++;
      usernameCheckState = { uid: '', status: 'idle' };
      renderUsernameCheckHint();
    }
  }

  function renderBuildVersion() {
    if ($('sync-build')) $('sync-build').textContent = build || '本地开发版';
  }

  function openUserModal({ forceGate = false, mode } = {}) {
    const gate = IS_STATIC && (forceGate || !isStaticAuthenticated());
    $('user-id-input').value = state.userId || pendingUrlUser || '';
    $('user-pin-input').value = '';
    const base = window.location.href.split('?')[0].split('#')[0];
    $('user-share-url').textContent = state.userId ? `${base}?u=${encodeURIComponent(state.userId)}` : '—';
    $('user-local-list').innerHTML = '';
    $('import-sync-textarea').value = '';
    const modal = $('modal-user');
    modal.classList.toggle('is-auth-gate', gate);
    if ($('btn-close-user-modal')) $('btn-close-user-modal').hidden = gate;
    if ($('user-gate-banner')) $('user-gate-banner').hidden = !gate;
    if ($('user-auth-panel')) $('user-auth-panel').hidden = !gate;
    if ($('user-account-card')) $('user-account-card').hidden = gate;
    if ($('user-current-name')) $('user-current-name').textContent = state.userId || '—';
    if ($('user-logged-in-sections')) $('user-logged-in-sections').hidden = gate;
    if (gate) {
      setAuthMode(mode || 'login', { keepUsername: true });
    } else {
      clearTimeout(usernameCheckTimer);
      usernameCheckTimer = null;
      usernameCheckSeq++;
      usernameCheckState = { uid: '', status: 'idle' };
      renderUsernameCheckHint();
    }
    updateCloudModalUI();
    openModal('modal-user');
  }

  function getPaceLimitSec() {
    const value = localStorage.getItem('pmp_pace_sec');
    return value === '60' || value === '75' ? Number(value) : 0;
  }

  function setPaceLimitSec(sec) {
    localStorage.setItem('pmp_pace_sec', ['60', '75'].includes(String(sec)) ? String(sec) : '0');
  }

  function isSoundHapticsEnabled() {
    return localStorage.getItem('pmp_sound_haptics') !== '0';
  }

  function setSoundHapticsEnabled(on) {
    localStorage.setItem('pmp_sound_haptics', on ? '1' : '0');
  }

  let audioContext;
  function playFeedbackSound(kind) {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (typeof Audio !== 'function' || !isSoundHapticsEnabled()) return;
    try {
      audioContext ??= new Audio();
      if (audioContext.state === 'suspended') audioContext.resume()?.catch(() => {});
      const tones = { correct: [740], wrong: [260, 196], combo: [740, 988], celebrate: [660, 880, 1108] };
      tones[kind].forEach((hz, i) => {
        const start = audioContext.currentTime + i * .09;
        const osc = audioContext.createOscillator();
        const gain = audioContext.createGain();
        osc.frequency.value = hz;
        gain.gain.setValueAtTime(.045, start);
        gain.gain.exponentialRampToValueAtTime(.0001, start + .18);
        osc.connect(gain);
        gain.connect(audioContext.destination);
        osc.start(start);
        osc.stop(start + .19);
      });
    } catch { /* Audio can be blocked by device policy. */ }
  }

  function triggerHaptic(pattern) {
    if (!isSoundHapticsEnabled() || typeof navigator === 'undefined') return;
    try { navigator.vibrate?.(pattern); } catch { /* Optional device feedback. */ }
  }

  function triggerConfetti() {
    const layer = $('confetti-layer');
    if (typeof layer?.appendChild !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const colors = ['#30b0ff', '#34c759', '#ff9f0a', '#ff375f', '#af52de'];
    for (let i = 0; i < 32; i++) {
      const piece = document.createElement('span');
      piece.className = 'confetti-piece';
      piece.style.cssText = `left:${Math.random() * 100}%;background:${colors[i % colors.length]};animation-delay:${Math.random() * .5}s;--drift:${Math.random() * 140 - 70}px`;
      layer.appendChild(piece);
      setTimeout(() => piece.remove?.(), 2200);
    }
  }

  function renderCombo() {
    const pill = $('combo-pill');
    pill.hidden = !PRACTICE_MODES.includes(state.mode) || state.combo < 2;
    pill.textContent = `${state.combo} 连击${state.combo >= 5 ? ' 🔥' : ''}`;
  }

  function stopPaceTimer() {
    clearInterval(state.paceTimer);
    state.paceTimer = null;
    state.paceQuestionId = null;
    state.paceStartedAt = 0;
    state.paceOvertime = false;
    $('pace-bar-wrap').hidden = true;
  }

  function startPaceTimerForQuestion(q) {
    if (state.paceQuestionId === q.id) return;
    stopPaceTimer();
    const limit = getPaceLimitSec();
    state.paceQuestionId = q.id;
    state.paceStartedAt = Date.now();
    $('pace-bar-wrap').hidden = false;
    const fill = $('pace-bar-fill');
    function update() {
      const left = Math.max(0, limit - (Date.now() - state.paceStartedAt) / 1000);
      fill.style.width = left ? `${100 * left / limit}%` : '100%';
      fill.classList.toggle('is-warn', left > 0 && left <= 10);
      fill.classList.toggle('is-overtime', !left);
      $('pace-text').textContent = left ? formatDuration(Math.ceil(left)) : '已超时';
      if (!left) {
        state.paceOvertime = true;
        state.combo = 0;
        renderCombo();
        clearInterval(state.paceTimer);
        state.paceTimer = null;
      }
    }
    state.paceTimer = setInterval(update, 250);
    update();
  }

  function cancelStudyTimers() {
    stopPaceTimer();
    clearTimeout(state.noteSaveTimer);
    state.noteSaveTimer = null;
    state.noteSavePendingFn = null;
    clearTimeout(examSyncTimer);
    stopExamTimer();
  }

  function resetChallengeState() {
    state.submittingPracticeIds = new Set();
    state.combo = 0;
    state.sessionMaxCombo = 0;
    state.bossHearts = 3;
    state.bossGameOver = false;
    state.challengeStartedAt = 0;
    state.challengeReport = null;
    state.currentGuessed = false;
    state.displayedQuestionId = null;
    for (const id of ['challenge-report', 'combo-pill', 'boss-hearts', 'btn-q-guess']) $(id).hidden = true;
    $('btn-open-sheet').hidden = false;
    if ($('confetti-layer')) $('confetti-layer').innerHTML = '';
  }

  function clearStudyProgress() {
    cancelStudyTimers();
    resetChallengeState();
    state.studyCheckpointKey = null;
    state.pendingResume = null;
    closeModal('modal-resume-mode');
    state.questions = [];
    state.practiceResults = {};
    state.multiSelections = {};
    state.eliminated = {};
    state.sessionFlagged = new Set();
    state.examSession = null;
    state.examDraft = {};
    state.examFlagged = new Set();
    state.examReport = null;
    $('verdict-banner').hidden = true;
    $('sheet-grid').innerHTML = '';
  }

  function activateStaticUser(next) {
    if (cloudPushTimer) syncCurrentUser();
    syncSession++;
    clearStudyProgress();
    state.userId = next;
    state.growth = readUserStore(next).growth;
    localStorage.setItem(STATIC_ACTIVE_USER_KEY, next);
    saveKnownUser(next);
    state.cloudStatus = getSavedPin(next) ? 'syncing' : 'off';
    state.cloudLastAt = '';
    state.cloudError = '';
    updateUserPill();
    const url = new URL(window.location.href);
    url.searchParams.set('u', next);
    window.history.replaceState({}, '', url.toString());
    closeModal('modal-user');
    switchView('dashboard');
  }

  function switchStaticUser(rawId) {
    const next = sanitizeUserId(rawId);
    activateStaticUser(next);
    toast('已切换到用户：' + next, 'success');
    syncCurrentUser();
  }

  async function replaceProgress(store, action) {
    const uid = state.userId;
    const pin = getSavedPin(uid);
    const typedPin = $('user-pin-input').value.trim();
    if (!uid || $('user-id-input').value !== uid || (typedPin && typedPin !== pin)) {
      return toast('请先切换到目标用户名，并确认密码', 'error');
    }
    const reset = action === 'reset';
    const verb = reset ? '清空' : '用导入的数据覆盖';
    const scope = pin ? '本设备及云端' : '仅本设备';
    if (!confirm('确定' + verb + '用户「' + uid + '」的全部进度（' + scope + '）吗？')) return;
    const btn = $(reset ? 'btn-reset-user-data' : 'btn-import-sync-code');
    btn.disabled = true;
    try {
      writeUserStore(store, action);
      if (reset) clearAllCheckpoints(uid);
      clearStudyProgress();
      switchView('dashboard', { skipCheckpointSave: true });
      const ok = !pin || await syncCurrentUser();
      if (state.userId !== uid) return;
      const done = reset ? '已清空' : '已导入';
      if (ok) {
        closeModal('modal-user');
        toast(scope + done, 'success');
      } else {
        toast('本地' + done + '，云端尚未确认，请检查网络和密码', 'error');
      }
    } finally {
      btn.disabled = false;
    }
  }

  async function api(url, opts = {}) {
    if (IS_STATIC) return staticApi(url, opts);
    const config = { ...opts };
    if (config.body && !(config.body instanceof FormData) && typeof config.body === 'object') {
      config.headers = { 'Content-Type': 'application/json', ...(config.headers || {}) };
      config.body = JSON.stringify(config.body);
    }
    const res = await fetch(url, config);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || data.message || `请求失败 (${res.status})`);
      err.status = res.status;
      err.code = data.code;
      err.data = data;
      throw err;
    }
    return data;
  }

  // Safe lightweight Markdown renderer (escapes HTML first!)
  function renderMarkdown(md) {
    const src = escapeHtml(String(md || '').replace(/\r\n/g, '\n'));
    const lines = src.split('\n');
    const out = [];
    let inList = null; // 'ul' | 'ol'

    const closeList = () => {
      if (inList) {
        out.push(`</${inList}>`);
        inList = null;
      }
    };

    const inline = (text) =>
      text
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

    for (const raw of lines) {
      const line = raw.trimEnd();
      const trimmed = line.trim();
      if (!trimmed) {
        closeList();
        continue;
      }
      if (trimmed.startsWith('### ')) {
        closeList();
        out.push(`<h3>${inline(trimmed.slice(4))}</h3>`);
      } else if (trimmed.startsWith('## ')) {
        closeList();
        out.push(`<h3>${inline(trimmed.slice(3))}</h3>`);
      } else if (trimmed.startsWith('# ')) {
        closeList();
        out.push(`<h3>${inline(trimmed.slice(2))}</h3>`);
      } else if (trimmed.startsWith('#### ')) {
        closeList();
        out.push(`<h4>${inline(trimmed.slice(5))}</h4>`);
      } else if (trimmed.startsWith('&gt; ')) {
        closeList();
        out.push(`<blockquote>${inline(trimmed.slice(5))}</blockquote>`);
      } else if (/^[-*+]\s+/.test(trimmed)) {
        if (inList !== 'ul') {
          closeList();
          out.push('<ul>');
          inList = 'ul';
        }
        out.push(`<li>${inline(trimmed.replace(/^[-*+]\s+/, ''))}</li>`);
      } else if (/^\d+\.\s+/.test(trimmed)) {
        if (inList !== 'ol') {
          closeList();
          out.push('<ol>');
          inList = 'ol';
        }
        out.push(`<li>${inline(trimmed.replace(/^\d+\.\s+/, ''))}</li>`);
      } else {
        closeList();
        out.push(`<p>${inline(trimmed)}</p>`);
      }
    }
    closeList();
    return out.join('');
  }

  function getDefaultAiPresetKey() {
    const saved = localStorage.getItem('pmp_ai_preset');
    return AI_PRESETS[saved] ? saved : 'flash-fast';
  }

  function openModal(id) {
    $(id).hidden = false;
  }

  function closeModal(id) {
    if (id === 'modal-user' && IS_STATIC && !isStaticAuthenticated()) return;
    $(id).hidden = true;
  }

  function openLightbox(src) {
    if (!src) return;
    $('lightbox-img').src = src;
    $('lightbox').hidden = false;
  }

  function closeLightbox() {
    $('lightbox').hidden = true;
    $('lightbox-img').src = '';
  }

  async function copyText(text, label = '已复制') {
    try {
      await navigator.clipboard.writeText(text);
      toast(label, 'success');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body?.appendChild?.(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(label, 'success');
    }
  }

  // ==================== Unfinished Mode Checkpoints ====================
  function sessionStorageKey(uid = state.userId) {
    if (IS_STATIC) return uid ? `${STATIC_SESSION_PREFIX}${uid}` : '';
    return LOCAL_SESSION_KEY;
  }

  function readCheckpoints(uid = state.userId) {
    if (IS_STATIC) {
      if (!uid) return {};
      return normalizeCheckpoints(readUserStore(uid).checkpoints);
    }
    const key = sessionStorageKey(uid);
    if (!key) return {};
    try {
      const raw = JSON.parse(localStorage.getItem(key) || '{}');
      return normalizeCheckpoints(raw);
    } catch {
      return {};
    }
  }

  function writeCheckpoints(map, uid = state.userId) {
    const nextMap = normalizeCheckpoints(map);
    if (IS_STATIC) {
      if (!uid || uid !== state.userId) return;
      const store = readUserStore(uid);
      if (JSON.stringify(store.checkpoints || {}) === JSON.stringify(nextMap)) return;
      store.checkpoints = nextMap;
      writeUserStore(store);
      localStorage.removeItem(`${STATIC_SESSION_PREFIX}${uid}`);
      return;
    }
    const key = sessionStorageKey(uid);
    if (!key) return;
    try {
      if (Object.keys(nextMap).length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(nextMap));
    } catch {
      // ignore quota errors for ephemeral session checkpoints
    }
  }

  function getCheckpoint(scopeKey) {
    if (!scopeKey) return null;
    const map = readCheckpoints();
    return map[scopeKey] || null;
  }

  function clearCheckpoint(scopeKey) {
    if (!scopeKey) return;
    const map = readCheckpoints();
    if (scopeKey in map) {
      delete map[scopeKey];
      writeCheckpoints(map);
    }
  }

  function clearAllCheckpoints(uid = state.userId) {
    const key = sessionStorageKey(uid);
    if (key) localStorage.removeItem(key);
  }

  function clearPaperCheckpoints(paperId) {
    const map = readCheckpoints();
    const suffix = `:paper:${paperId}`;
    let changed = false;
    Object.keys(map).forEach((k) => {
      if (k.endsWith(suffix)) {
        delete map[k];
        changed = true;
      }
    });
    if (changed) writeCheckpoints(map);
  }

  function serializeSetMap(obj) {
    const out = {};
    Object.entries(obj || {}).forEach(([k, v]) => {
      if (v instanceof Set && v.size > 0) out[k] = Array.from(v);
    });
    return out;
  }

  function deserializeSetMap(obj, validIdSet) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    Object.entries(obj).forEach(([k, arr]) => {
      if ((!validIdSet || validIdSet.has(Number(k))) && Array.isArray(arr) && arr.length > 0) {
        out[k] = new Set(arr);
      }
    });
    return out;
  }

  function hasAnySetValues(obj) {
    return Object.values(obj || {}).some((v) => v instanceof Set && v.size > 0);
  }

  function saveActiveCheckpoint() {
    if (CHALLENGE_MODES.includes(state.mode)) return;
    if (state.view !== 'study' || !state.studyCheckpointKey || !state.questions.length || state.examReport) return;
    const key = state.studyCheckpointKey;
    const total = state.questions.length;

    if (state.mode === 'exam') {
      if (!state.examSession || state.examSession.status !== 'in_progress' || state.examRemainingSec <= 0) {
        clearCheckpoint(key);
        return;
      }
      const answeredCount = state.questions.filter((q) => getExamDraftFor(q).length > 0).length;
      const map = readCheckpoints();
      map[key] = {
        key,
        mode: 'exam',
        title: state.studyTitle,
        paperId: state.studyPaperId,
        questionIds: state.questions.map((q) => q.id),
        currentIndex: state.currentIndex,
        totalCount: total,
        answeredCount,
        examSessionId: state.examSession.id,
        examDraft: { ...state.examDraft },
        examFlagged: Array.from(state.examFlagged),
        examRemainingSec: state.examRemainingSec,
        examElapsedSec: state.examElapsedSec,
        eliminated: serializeSetMap(state.eliminated),
        updatedAt: new Date().toISOString(),
      };
      writeCheckpoints(map);
      return;
    }

    if (state.mode === 'recite') {
      if (total <= 1 || state.currentIndex <= 0) return clearCheckpoint(key);
      const map = readCheckpoints();
      map[key] = {
        key,
        mode: 'recite',
        title: state.studyTitle,
        paperId: state.studyPaperId,
        questionIds: state.questions.map((q) => q.id),
        currentIndex: state.currentIndex,
        totalCount: total,
        answeredCount: state.currentIndex + 1,
        updatedAt: new Date().toISOString(),
      };
      writeCheckpoints(map);
      return;
    }

    // practice / wrongbook
    const answeredCount = Object.keys(state.practiceResults).length;
    if (answeredCount >= total) {
      clearCheckpoint(key);
      return;
    }
    const meaningful =
      answeredCount > 0 ||
      state.currentIndex > 0 ||
      hasAnySetValues(state.multiSelections) ||
      hasAnySetValues(state.eliminated);
    if (!meaningful) return clearCheckpoint(key);

    const map = readCheckpoints();
    map[key] = {
      key,
      mode: state.mode,
      title: state.studyTitle,
      paperId: state.studyPaperId,
      questionIds: state.questions.map((q) => q.id),
      currentIndex: state.currentIndex,
      totalCount: total,
      answeredCount,
      practiceResults: { ...state.practiceResults },
      multiSelections: serializeSetMap(state.multiSelections),
      eliminated: serializeSetMap(state.eliminated),
      updatedAt: new Date().toISOString(),
    };
    writeCheckpoints(map);
  }

  function applyCheckpointToWorkbench(cp, questions) {
    const validIds = new Set(questions.map((q) => q.id));
    if (cp.practiceResults && typeof cp.practiceResults === 'object') {
      const restored = {};
      Object.entries(cp.practiceResults).forEach(([k, v]) => {
        if (validIds.has(Number(k)) && v && typeof v === 'object') restored[k] = v;
      });
      state.practiceResults = restored;
    }
    state.multiSelections = deserializeSetMap(cp.multiSelections, validIds);
    state.eliminated = deserializeSetMap(cp.eliminated, validIds);
    state.sessionFlagged = new Set();

    let nextIdx = 0;
    if (Array.isArray(cp.questionIds) && cp.questionIds[cp.currentIndex] !== undefined) {
      const targetId = cp.questionIds[cp.currentIndex];
      const found = questions.findIndex((q) => q.id === targetId);
      if (found >= 0) nextIdx = found;
      else nextIdx = Math.max(0, Math.min(Number(cp.currentIndex) || 0, questions.length - 1));
    } else {
      nextIdx = Math.max(0, Math.min(Number(cp.currentIndex) || 0, questions.length - 1));
    }
    state.currentIndex = nextIdx;
  }

  function formatResumeDesc(cp) {
    const total = cp.totalCount || (cp.questionIds ? cp.questionIds.length : 0);
    const curNo = Math.min((Number(cp.currentIndex) || 0) + 1, Math.max(1, total));
    const savedAt = cp.updatedAt ? String(cp.updatedAt).slice(11, 16) : '';
    const parts = [];
    if (cp.mode === 'exam') {
      parts.push(`已答 ${cp.answeredCount || 0} / ${total} 题`);
      parts.push(`停留在第 ${curNo} 题`);
      if (cp.examRemainingSec > 0) parts.push(`剩余 ${formatDuration(cp.examRemainingSec)}`);
    } else if (cp.mode === 'recite') {
      parts.push(`上次看到第 ${curNo} / ${total} 题`);
    } else {
      parts.push(`已答 ${cp.answeredCount || 0} / ${total} 题`);
      parts.push(`停留在第 ${curNo} 题`);
    }
    if (savedAt) parts.push(`保存于 ${savedAt}`);
    return parts.join(' · ');
  }

  function promptResumeOrStart({ key, title, modeLabel, onContinue, onRestart }) {
    const cp = getCheckpoint(key);
    if (!cp || !(cp.totalCount > 0)) {
      onRestart();
      return;
    }
    if ($('resume-modal-title')) $('resume-modal-title').textContent = `发现未完成的${modeLabel}`;
    if ($('resume-modal-subtitle')) $('resume-modal-subtitle').textContent = cp.title || title;
    if ($('resume-modal-desc')) $('resume-modal-desc').textContent = formatResumeDesc(cp);
    state.pendingResume = { key, cp, onContinue, onRestart };
    openModal('modal-resume-mode');
  }

  // ==================== Navigation ====================
  function switchView(name, { skipCheckpointSave = false } = {}) {
    if (state.view === 'study' && name !== 'study') {
      if (!skipCheckpointSave) {
        flushPendingNoteSave();
        saveActiveCheckpoint();
        if (state.mode === 'exam' && !state.examReport) syncExamDraft();
      }
      clearTimeout(examSyncTimer);
      examSyncTimer = null;
      stopExamTimer();
      stopPaceTimer();
      resetChallengeState();
      state.sessionFlagged = new Set();
      state.examSession = null;
      state.examDraft = {};
      state.examFlagged = new Set();
      state.studyCheckpointKey = null;
      closeSheetDrawer();
    }
    if (name === 'import' && IS_STATIC) return switchView('dashboard');
    state.view = name;
    qsa('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${name}`));
    qsa('.nav-tab').forEach((b) => b.classList.toggle('is-active', b.dataset.view === name));
    window.scrollTo({ top: 0, behavior: 'instant' });

    if (name === 'dashboard') loadDashboard();
    if (name === 'wrongbook') loadWrongbook();
    if (name === 'notes') loadNotes();
    if (name === 'import') {
      if (state.health?.default_scan_dir && !$('input-scan-dir').value) {
        $('input-scan-dir').value = state.health.default_scan_dir;
      }
      if (state.health?.ocr_engine) {
        $('import-ocr-hint').textContent = `离线 OCR 引擎：${state.health.ocr_engine}`;
      }
    }
  }

  // ==================== Health & Settings ====================
  async function loadHealth() {
    try {
      const h = await api('/api/health');
      state.health = h;
      const ok = !!h.deepseek_configured;
      const pill = $('ai-status-pill');
      if (IS_STATIC) {
        pill.classList.add('static-badge-readonly');
        $('settings-lan-block').hidden = true;
        $('settings-ai-block').hidden = true;
        $('settings-ai-default-block').hidden = true;
        $('settings-env-block').hidden = true;
        $('settings-static-block').hidden = false;
        updateUserPill();
        return;
      }
      pill.classList.toggle('is-ok', ok);
      pill.classList.toggle('is-warn', !ok);
      $('ai-status-text').textContent = ok ? 'DeepSeek AI 已就绪' : 'DeepSeek 未配置 Key';

      const modalPill = $('modal-ai-pill');
      modalPill.classList.toggle('is-ok', ok);
      modalPill.classList.toggle('is-warn', !ok);
      $('modal-ai-status').textContent = ok ? '已检测到 DEEPSEEK_API_KEY' : '未检测到 DEEPSEEK_API_KEY';

      $('modal-ocr-engine').textContent = h.ocr_engine || 'RapidOCR';
      $('modal-scan-dir').textContent = h.default_scan_dir || '—';

      const urls = h.lan_urls && h.lan_urls.length ? h.lan_urls : [window.location.origin];
      $('lan-url-list').innerHTML = urls
        .map(
          (u) => `
          <div class="lan-url-row">
            <code>${escapeHtml(u)}</code>
            <button class="btn btn-secondary btn-sm" data-copy="${escapeHtml(u)}" type="button">复制地址</button>
          </div>`
        )
        .join('');
    } catch (e) {
      $('ai-status-text').textContent = '后端连接异常';
    }
  }

  // ==================== Dashboard ====================
  let dashboardRequest = 0;
  let growthSave = Promise.resolve();

  async function loadGrowth() {
    try {
      if (!IS_STATIC) await growthSave;
      const data = await api('/api/growth');
      return normalizeGrowth(data?.growth);
    } catch {
      return emptyGrowth();
    }
  }

  function saveGrowth() {
    const growth = state.growth;
    const put = () => api('/api/growth', { method: 'PUT', body: { growth } }).catch(() => {});
    // Static writes share the attempt's cloud debounce. Serialize local HTTP snapshots.
    if (IS_STATIC) return put();
    growthSave = growthSave.then(put);
    return growthSave;
  }

  async function loadAllQuestionsWithStats(papers) {
    if (IS_STATIC) {
      const bank = await getStaticBank();
      const store = readUserStore();
      return (bank.questions || []).map(q => mergeStaticQuestion(q, store));
    }
    const list = papers || (await api('/api/papers')).papers || [];
    const details = await Promise.all(list.map(p => api(`/api/papers/${p.id}`)));
    return details.flatMap(p => p.questions || []);
  }

  function renderBand(id, attempts, accuracy) {
    const band = computePmpBand(attempts, accuracy);
    $(id).className = `chip ${band.cls}`;
    $(id).textContent = band.label;
  }

  function renderGrowthHub(dash, exams, allQuestions) {
    const growth = state.growth;
    const today = localDateStr();
    const log = growth.daily_log[today] || { answered: 0, correct: 0, wrong_cleared: 0 };
    const goals = growth.goals;
    $('growth-hub').hidden = false;
    function ring(name, radius, value, goal) {
      const circle = $(`ring-${name}-fg`);
      const length = 2 * Math.PI * radius;
      circle.style.strokeDasharray = length;
      circle.style.strokeDashoffset = length * (1 - Math.min(1, value / goal));
      $(`ring-${name}-text`).textContent = `${value}/${goal}`;
    }
    ring('answered', 52, log.answered, goals.daily_questions);
    ring('cleared', 38, log.wrong_cleared, goals.daily_cleared);
    $('ring-percent').textContent = `${Math.min(100, Math.floor(100 * log.answered / goals.daily_questions))}%`;
    qs('.ring-svg')?.classList.toggle('is-closed', log.answered >= goals.daily_questions);

    const finished = exams.filter(s => s.status === 'submitted').map(s => ({
      accuracy: Number.isFinite(s.accuracy) ? s.accuracy : pct100(s.correct_count, s.total_questions),
      finished_at: s.submitted_at,
    }));
    const bestExam = finished.reduce((best, s) => Math.max(best, s.accuracy), 0);
    const streak = computeStreak(growth.daily_log, today);
    const { total_attempts: attempts = 0, accuracy = 0 } = dash;
    $('growth-streak').textContent = `${streak} 天`;
    $('growth-rank').textContent = computeCareerRank(attempts, accuracy, bestExam);
    renderBand('growth-pmp-band', attempts, accuracy);
    $('growth-best-combo').textContent = growth.best_combo;
    const validIds = new Set(allQuestions.map(q => q.id));
    const due = getDueReviewIds(growth, validIds, today);
    $('btn-start-due-review').hidden = !due.length;
    $('due-review-count').textContent = due.length;
    $('btn-start-boss-quick').disabled = dash.wrongbook_count === 0;

    const sessions = [...finished, ...growth.sprints]
      .filter(s => typeof s.finished_at === 'string' && Number.isFinite(Date.parse(s.finished_at)))
      .sort((a, b) => Date.parse(a.finished_at) - Date.parse(b.finished_at)).slice(-10);
    const points = sessions.map((s, i) => {
      const x = sessions.length === 1 ? 120 : 6 + 228 * i / (sessions.length - 1);
      const y = 56 - Math.min(100, Math.max(0, s.accuracy)) / 2;
      return { x, y, label: `${localDateStr(new Date(s.finished_at))} · ${s.accuracy}%` };
    });
    $('growth-trend-chart').innerHTML = points.length ? `
      <svg class="trend-svg" viewBox="0 0 240 62" role="img" aria-label="正确率趋势，最近一场 ${sessions.at(-1).accuracy}%">
        <path d="M6 6H234 M6 31H234 M6 56H234" stroke="var(--border)" stroke-dasharray="3 4"/>
        <polyline points="${points.map(p => `${p.x},${p.y}`).join(' ')}" stroke="currentColor" stroke-linejoin="round" stroke-width="2.5" fill="none"/>
        ${points.map(p => `<circle cx="${p.x}" cy="${p.y}" r="3.5" fill="currentColor"><title>${p.label}</title></circle>`).join('')}
      </svg>` : '完成模考或速刷后查看趋势';
    const badges = computeMilestones(growth, attempts, bestExam, streak);
    $('growth-badge-count').textContent = `${badges.filter(b => b.unlocked).length}/6`;
    $('growth-badges').innerHTML = badges.map(b => `
      <span class="badge-chip ${b.unlocked ? 'is-unlocked' : 'is-locked'}" data-badge="${b.id}"
        title="${b.desc}" aria-label="${b.label}，${b.unlocked ? '已解锁' : '未解锁'}，${b.desc}">${b.icon} ${b.label}</span>`).join('');
    $('growth-heatmap').innerHTML = Array.from({ length: 30 }, (_, i) => {
      const day = addDaysStr(today, i - 29);
      const count = growth.daily_log[day]?.answered || 0;
      const level = count >= 20 ? 4 : count >= 10 ? 3 : count >= 5 ? 2 : count > 0 ? 1 : 0;
      return `<span class="heatmap-cell lvl-${level}" title="${day}: ${count} 题"></span>`;
    }).join('');
  }

  function resetLoggedOutDashboard() {
    $('growth-hub').hidden = true;
    $('stat-total-q').textContent = '—';
    $('stat-total-papers').textContent = '登录后查看试卷';
    $('stat-practiced').textContent = '—';
    $('stat-attempts').textContent = '累计作答 —';
    $('stat-accuracy').textContent = '—';
    $('stat-wrong').textContent = '—';
    $('stat-starred').textContent = '收藏 —';
    $('nav-wrong-badge').hidden = true;
    $('paper-grid').innerHTML = '';
    $('dashboard-empty').hidden = true;
    $('recent-exams-section').hidden = true;
    $('exam-history-list').innerHTML = '';
  }

  async function loadDashboard() {
    const request = ++dashboardRequest;
    if (IS_STATIC && !state.userId) {
      resetLoggedOutDashboard();
      return;
    }
    try {
      const [paperRes, examRes, growth] = await Promise.all([
        api('/api/papers'),
        api('/api/exams').catch(() => ({ sessions: [] })),
        loadGrowth(),
      ]);
      if (request !== dashboardRequest) return;
      state.growth = growth;
      const exams = examRes.sessions || examRes.exams || [];
      state.papers = paperRes.papers || [];
      state.summary = paperRes.summary || {};
      state.exams = exams.slice(0, 6);

      const s = state.summary;
      $('stat-total-q').textContent = s.total_questions ?? 0;
      $('stat-total-papers').textContent = `${s.total_papers ?? state.papers.length} 套试卷`;
      $('stat-practiced').textContent = s.practiced_questions ?? 0;
      $('stat-attempts').textContent = `累计作答 ${s.total_attempts ?? 0} 次`;
      $('stat-accuracy').textContent = s.total_attempts > 0 ? `${Math.round(s.accuracy ?? 0)}%` : '—';
      $('stat-wrong').textContent = s.wrongbook_count ?? 0;
      $('stat-starred').textContent = `收藏 ${s.starred_count ?? 0} 题 · 点击复习`;

      const badge = $('nav-wrong-badge');
      badge.textContent = s.wrongbook_count ?? 0;
      badge.hidden = !(s.wrongbook_count > 0);

      renderPaperGrid();
      renderPaperFilterOptions();
      renderRecentExams();
      const questions = getDueReviewIds(growth).length
        ? await loadAllQuestionsWithStats(state.papers).catch(() => []) : [];
      if (request === dashboardRequest) renderGrowthHub(s, exams, questions);
    } catch (e) {
      toast(`加载总览失败：${e.message}`, 'error');
    }
  }

  function renderPaperGrid() {
    const grid = $('paper-grid');
    const empty = $('dashboard-empty');
    if (!state.papers.length) {
      grid.innerHTML = '';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    grid.innerHTML = state.papers
      .map((p) => {
        const total = p.question_count || 0;
        const practiced = p.practiced_questions ?? p.practiced_count ?? 0;
        const pct = total > 0 ? Math.min(100, Math.round((practiced / total) * 100)) : 0;
        const wrong = p.wrongbook_count ?? p.wrong_count ?? 0;
        const acc = p.accuracy != null && (p.total_attempts ?? practiced) > 0 ? `${Math.round(p.accuracy)}%` : null;
        return `
          <article class="paper-card" data-paper-id="${p.id}">
            <div class="paper-card-head">
              <div>
                <h3 class="paper-card-title">${escapeHtml(p.title)}</h3>
                <div class="paper-card-meta">${escapeHtml(p.source_pdf_name || '本地题库')} · ${total} 题</div>
              </div>
              ${IS_STATIC ? '' : `<button class="btn btn-danger-ghost btn-sm" data-action="delete-paper" data-id="${p.id}" data-title="${escapeHtml(p.title)}" type="button">删除</button>`}
            </div>

            <div class="paper-progress-wrap">
              <div class="paper-progress-labels">
                <span>已练 ${practiced} / ${total}</span>
                <span>${pct}%</span>
              </div>
              <div class="progress-bar"><i style="width:${pct}%"></i></div>
            </div>

            <div class="paper-tags">
              ${acc ? `<span class="chip is-success">正确率 ${acc}</span>` : '<span class="chip">未开始</span>'}
              ${wrong > 0 ? `<span class="chip is-danger">错题 ${wrong}</span>` : ''}
              ${p.ai_explained_count ? `<span class="chip is-primary">AI解析 ${p.ai_explained_count}/${total}</span>` : ''}
              ${p.last_exam_accuracy != null ? `<span class="chip is-warn">最近模考 ${Math.round(p.last_exam_accuracy)}%</span>` : ''}
            </div>

            <div class="paper-card-actions">
              <button class="btn btn-primary btn-sm" data-action="practice" data-id="${p.id}" type="button">${practiced > 0 && practiced < total ? '继续刷题' : '练习模式'}</button>
              <button class="btn btn-secondary btn-sm" data-action="recite" data-id="${p.id}" type="button">背题模式</button>
              <button class="btn btn-secondary btn-sm" data-action="exam" data-id="${p.id}" data-count="${total}" data-title="${escapeHtml(p.title)}" type="button">模拟考试</button>
              ${wrong > 0 ? `<button class="btn btn-ghost btn-sm" data-action="wrong" data-id="${p.id}" type="button">仅刷错题</button>` : ''}
              ${IS_STATIC ? '' : `<button class="btn btn-ghost btn-sm" data-action="batch-ai" data-id="${p.id}" data-title="${escapeHtml(p.title)}" type="button">批量生成 AI 解析</button>`}
            </div>
          </article>`;
      })
      .join('');
  }

  function renderPaperFilterOptions() {
    const html =
      '<option value="">全部套卷</option>' +
      state.papers.map((p) => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('');
    ['wb-paper-filter', 'notes-paper-filter'].forEach((id) => {
      const sel = $(id);
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = html;
      sel.value = prev;
    });
  }

  function renderRecentExams() {
    const wrap = $('recent-exams-section');
    const list = $('exam-history-list');
    const submitted = state.exams.filter((x) => x.status === 'submitted');
    if (!submitted.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    list.innerHTML = submitted
      .map((s) => {
        const correct = Number(s.correct_count) || 0;
        const total = Number(s.total_questions) || 0;
        const acc = total > 0 ? Math.round((correct / total) * 100) : 0;
        const paper = state.papers.find((p) => p.id === s.paper_id);
        return `
          <div class="exam-history-row">
            <div>
              <strong>${escapeHtml(paper?.title || s.paper_title || `套卷 #${s.paper_id}`)}</strong>
              <div class="muted-text">${escapeHtml((s.submitted_at || '').slice(0, 16).replace('T', ' '))} · 用时 ${formatDuration(s.elapsed_sec)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="chip ${acc >= 70 ? 'is-success' : 'is-warn'}">${correct}/${total} (${acc}%)</span>
              <button class="btn btn-ghost btn-sm" data-action="view-exam" data-id="${s.id}" type="button">查看复盘</button>
            </div>
          </div>`;
      })
      .join('');
  }

  // ==================== Import Studio ====================
  function setImportTab(tab) {
    state.importTab = tab;
    qsa('[data-import-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.importTab === tab));
    $('import-panel-upload').hidden = tab !== 'upload';
    $('import-panel-folder').hidden = tab !== 'folder';
  }

  function bindDropzone(zoneId, inputId, onFiles) {
    const zone = $(zoneId);
    const input = $(inputId);
    input.addEventListener('change', () => onFiles(Array.from(input.files || [])));
    ['dragenter', 'dragover'].forEach((ev) =>
      zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.add('is-dragover');
      })
    );
    ['dragleave', 'drop'].forEach((ev) =>
      zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.remove('is-dragover');
      })
    );
    zone.addEventListener('drop', (e) => {
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length) onFiles(files);
    });
  }

  async function scanFolder() {
    const folder = $('input-scan-dir').value.trim();
    const box = $('scan-results');
    box.innerHTML = '<p class="muted-text">正在扫描...</p>';
    try {
      const data = await api('/api/import/scan-folder', {
        method: 'POST',
        body: { folder },
      });
      state.scanData = data;
      state.selectedScanPdf = data.pdfs?.[0]?.path || null;
      state.selectedScanImages = new Set((data.images || []).map((i) => i.path));
      renderScanResults();
    } catch (e) {
      state.scanData = null;
      state.selectedScanPdf = null;
      state.selectedScanImages.clear();
      box.innerHTML = `<p class="text-danger">${escapeHtml(e.message)}</p>`;
    }
  }

  function renderScanResults() {
    const box = $('scan-results');
    const data = state.scanData;
    if (!data || (!data.pdfs?.length && !data.images?.length)) {
      box.innerHTML = '<p class="muted-text">该文件夹下未找到 PDF 或答案图片。</p>';
      return;
    }

    const pdfHtml = data.pdfs?.length
      ? data.pdfs
          .map(
            (f) => `
        <div class="scan-item ${state.selectedScanPdf === f.path ? 'is-selected' : ''}" data-scan-pdf="${escapeHtml(f.path)}">
          <label>
            <input type="radio" name="scan-pdf" ${state.selectedScanPdf === f.path ? 'checked' : ''}>
            <span class="scan-item-name">${escapeHtml(f.name)}</span>
          </label>
          <span class="muted-text">${formatBytes(f.size)}</span>
        </div>`
          )
          .join('')
      : '<p class="muted-text">无 PDF 文件</p>';

    const imgHtml = data.images?.length
      ? data.images
          .map(
            (f) => `
        <div class="scan-item ${state.selectedScanImages.has(f.path) ? 'is-selected' : ''}" data-scan-img="${escapeHtml(f.path)}">
          <label>
            <input type="checkbox" ${state.selectedScanImages.has(f.path) ? 'checked' : ''}>
            <span class="scan-item-name">${escapeHtml(f.name)}</span>
          </label>
          <span class="muted-text">${formatBytes(f.size)}</span>
        </div>`
          )
          .join('')
      : '<p class="muted-text">无图片文件</p>';

    box.innerHTML = `
      <div>
        <div class="scan-group-title">题目 PDF（单选）</div>
        <div class="scan-item-list">${pdfHtml}</div>
      </div>
      <div>
        <div class="scan-group-title">答案图片（可多选）</div>
        <div class="scan-item-list">${imgHtml}</div>
      </div>`;
  }

  async function runImportPreview() {
    const btn = $('btn-run-preview');
    const mode = $('import-answer-mode').value;
    const title = $('import-title').value.trim();
    const answerText = $('import-answer-text').value.trim();

    btn.disabled = true;
    const oldText = btn.innerHTML;
    btn.innerHTML = '<span class="spinner"></span> 正在解析 PDF 与识别答案...';

    try {
      let data;
      if (state.importTab === 'upload') {
        if (!state.pdfFile) throw new Error('请先选择题目 PDF 文件');
        const fd = new FormData();
        fd.append('pdf_file', state.pdfFile);
        state.answerFiles.forEach((f) => fd.append('answer_files', f));
        fd.append('answer_mode', mode);
        if (title) fd.append('title', title);
        if (answerText) fd.append('answer_text', answerText);
        data = await api('/api/import/preview', { method: 'POST', body: fd });
      } else {
        if (!state.selectedScanPdf) throw new Error('请先扫描并选择一份题目 PDF');
        data = await api('/api/import/preview', {
          method: 'POST',
          body: {
            pdf_path: state.selectedScanPdf,
            answer_paths: Array.from(state.selectedScanImages),
            answer_mode: mode,
            title,
            answer_text: answerText,
          },
        });
      }

      state.preview = data;
      state.previewAllExpanded = false;
      renderImportPreview();
      $('import-preview-area').hidden = false;
      $('import-preview-area')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      toast(`解析完成：共 ${data.questions?.length || 0} 题`, 'success');
    } catch (e) {
      toast(`解析失败：${e.message}`, 'error', 4200);
    } finally {
      btn.disabled = false;
      btn.innerHTML = oldText;
    }
  }

  function recomputePreviewValidation() {
    const p = state.preview;
    if (!p) return null;
    const qsList = p.questions || [];
    const missing = [];
    const incomplete = [];
    const invalid = [];
    let ok = 0;

    qsList.forEach((q) => {
      const opts = Object.keys(q.options || {});
      const filled = opts.filter((key) => String(q.options[key] || '').trim());
      const complete = filled.length >= 2 && filled.length === opts.length;
      if (!complete) incomplete.push(q.q_no);
      const ans = q.answer || [];
      if (!ans.length) {
        missing.push(q.q_no);
      } else if (ans.some((a) => !filled.includes(a))) {
        invalid.push(q.q_no);
      } else if (complete) {
        ok += 1;
      }
    });
    return {
      ok_count: ok,
      total_questions: qsList.length,
      total_answers: qsList.filter((q) => (q.answer || []).length > 0).length,
      missing_answers: missing,
      incomplete_options: incomplete,
      invalid_answers: invalid,
    };
  }

  function renderImportPreview() {
    const p = state.preview;
    if (!p) return;

    const val = recomputePreviewValidation();
    $('preview-meta').textContent = `模式：${p.mode_used || 'auto'} · 引擎：${p.ocr_engine || 'OCR'}`;
    $('preview-q-count').textContent = val.total_questions;
    $('commit-title-preview').textContent = p.title || '未命名套卷';
    $('commit-summary-preview').textContent = `共 ${val.total_questions} 题 · 已匹配答案 ${val.total_answers} 题 · 核验通过 ${val.ok_count} 题`;

    const pills = [];
    pills.push(
      val.ok_count === val.total_questions && val.total_questions > 0
        ? `<span class="chip is-success">全部 ${val.total_questions} 题校验通过</span>`
        : `<span class="chip is-primary">已通过 ${val.ok_count} / ${val.total_questions} 题</span>`
    );
    if (val.missing_answers.length) {
      pills.push(`<span class="chip is-danger">缺失答案：${val.missing_answers.join(', ')}</span>`);
    }
    if (val.incomplete_options.length) {
      pills.push(`<span class="chip is-warn">选项不完整：${val.incomplete_options.join(', ')}</span>`);
    }
    if (val.invalid_answers.length) {
      pills.push(`<span class="chip is-danger">答案不在选项内：${val.invalid_answers.join(', ')}</span>`);
    }
    const multiCount = (p.questions || []).filter((q) => q.question_type === 'multi').length;
    if (multiCount > 0) pills.push(`<span class="chip is-warn">多选题 ${multiCount} 道</span>`);
    const figCount = (p.questions || []).reduce((acc, q) => acc + (q.stem_images?.length || 0), 0);
    if (figCount > 0) pills.push(`<span class="chip is-primary">提取配图 ${figCount} 张</span>`);
    $('validation-pills').innerHTML = pills.join('');

    const warns = p.warnings || [];
    const warnBox = $('validation-warnings');
    if (warns.length) {
      warnBox.hidden = false;
      warnBox.innerHTML = warns.map((w) => `<div>• ${escapeHtml(w)}</div>`).join('');
    } else {
      warnBox.hidden = true;
    }

    // Answer original images stacked directly above grid
    const imgWrap = $('preview-answer-images-wrap');
    const imgList = $('preview-answer-images');
    const ansImgs = p.answer_images || [];
    if (ansImgs.length) {
      imgWrap.hidden = false;
      imgList.innerHTML = ansImgs
        .map((url) => `<img src="${escapeHtml(url)}" alt="答案原图" data-zoom="${escapeHtml(url)}">`)
        .join('');
    } else {
      imgWrap.hidden = true;
      imgList.innerHTML = '';
    }

    // Interactive 10-column answer grid
    $('answer-check-grid').innerHTML = (p.questions || [])
      .map((q) => {
        const ans = (q.answer || []).join('');
        const cls = !ans ? 'is-missing' : q.answer.length >= 2 ? 'is-multi' : '';
        return `
          <button class="ans-cell ${cls}" type="button" data-cell-qno="${q.q_no}">
            <span class="ans-cell-no">${q.q_no}</span>
            <span class="ans-cell-val">${ans || '?'}</span>
          </button>`;
      })
      .join('');

    // Question Inspector list
    $('preview-question-list').innerHTML = (p.questions || [])
      .map((q, idx) => {
        const opts = q.options || {};
        const ansStr = (q.answer || []).join('') || '未填';
        const figHtml = (q.stem_images || []).length
          ? `<div class="pq-figs">${q.stem_images
              .map((u) => `<img src="${escapeHtml(u)}" alt="题干配图" data-zoom="${escapeHtml(u)}">`)
              .join('')}</div>`
          : '';
        return `
          <details class="pq-item" ${state.previewAllExpanded ? 'open' : ''} data-pq-idx="${idx}">
            <summary class="pq-summary">
              <span class="q-no-badge">${q.q_no}.</span>
              <span class="type-badge ${q.question_type === 'multi' ? 'is-multi' : ''}">${q.question_type === 'multi' ? '多选' : '单选'}</span>
              <span class="pq-stem-snippet">${escapeHtml(q.stem)}</span>
              <span class="chip ${ansStr === '未填' ? 'is-danger' : 'is-success'}">${escapeHtml(ansStr)}</span>
            </summary>
            <div class="pq-body">
              <div class="field">
                <label class="field-label">题干</label>
                <textarea class="textarea" rows="2" data-pq-field="stem" data-pq-idx="${idx}">${escapeHtml(q.stem)}</textarea>
              </div>
              <div class="import-options-grid">
                <div class="field">
                  <label class="field-label">题型</label>
                  <select class="input" data-pq-field="question_type" data-pq-idx="${idx}">
                    <option value="single" ${q.question_type !== 'multi' ? 'selected' : ''}>单选题</option>
                    <option value="multi" ${q.question_type === 'multi' ? 'selected' : ''}>多选题</option>
                  </select>
                </div>
                <div class="field">
                  <label class="field-label">答案（逗号或连续字母，如 AC）</label>
                  <input class="input" type="text" value="${escapeHtml((q.answer || []).join(''))}" data-pq-field="answer" data-pq-idx="${idx}">
                </div>
              </div>
              ${figHtml}
              <div class="field">
                <label class="field-label">选项</label>
                ${LETTERS.filter((k) => k in opts || ['A', 'B', 'C', 'D'].includes(k))
                  .map(
                    (k) => `
                  <div class="pq-opt-row">
                    <span class="pq-opt-key">${k}</span>
                    <input class="input" type="text" value="${escapeHtml(opts[k] || '')}" data-pq-opt="${k}" data-pq-idx="${idx}">
                  </div>`
                  )
                  .join('')}
              </div>
              ${
                q.official_explanation
                  ? `<div class="field"><label class="field-label">提取的解析</label><textarea class="textarea" rows="2" data-pq-field="official_explanation" data-pq-idx="${idx}">${escapeHtml(q.official_explanation)}</textarea></div>`
                  : ''
              }
            </div>
          </details>`;
      })
      .join('');
  }

  function openCellEditor(qNo) {
    const q = state.preview?.questions?.find((item) => item.q_no === qNo);
    if (!q) return;
    state.editingCellQNo = qNo;
    $('cell-edit-title').textContent = `修改第 ${qNo} 题答案`;
    const active = new Set(q.answer || []);
    $('cell-letter-grid').innerHTML = LETTERS.map(
      (l) => `<button class="letter-toggle ${active.has(l) ? 'is-active' : ''}" type="button" data-cell-letter="${l}">${l}</button>`
    ).join('');
    openModal('modal-cell-edit');
  }

  function applyInlinePasteAnswers() {
    const raw = $('inline-paste-input').value.trim().toUpperCase();
    if (!raw || !state.preview) return;
    const qsList = state.preview.questions || [];
    // Parse either numbered (1.C 2.AC) or sequential letters
    const pairRe = /(\d{1,3})\s*[.、:：．)\s]\s*([A-F,，、]+)/g;
    const found = {};
    let m;
    while ((m = pairRe.exec(raw)) !== null) {
      found[Number(m[1])] = m[2].replace(/[^A-F]/g, '').split('');
    }
    if (Object.keys(found).length > 0) {
      qsList.forEach((q) => {
        if (found[q.q_no]) {
          q.answer = Array.from(new Set(found[q.q_no])).sort();
          if (q.answer.length >= 2) q.question_type = 'multi';
        }
      });
    } else {
      const seq = raw.replace(/[^A-F]/g, '').split('');
      qsList.forEach((q, idx) => {
        if (seq[idx]) q.answer = [seq[idx]];
      });
    }
    $('inline-paste-bar').hidden = true;
    $('inline-paste-input').value = '';
    renderImportPreview();
    toast('已覆盖答案格子，请核对', 'success');
  }

  async function commitImport() {
    if (!state.preview) return;
    const p = state.preview;
    const val = recomputePreviewValidation();
    if (val.missing_answers.length > 0) {
      if (!confirm(`仍有 ${val.missing_answers.length} 道题未填写答案（题号：${val.missing_answers.slice(0, 10).join(', ')}）。确认仍要入库吗？`)) {
        return;
      }
    }

    const btn = $('btn-commit-import');
    btn.disabled = true;
    try {
      const finalTitle = $('import-title').value.trim() || p.title || '未命名套卷';
      const cleanQuestions = (p.questions || []).map((q) => {
        const cleanOpts = {};
        Object.entries(q.options || {}).forEach(([k, v]) => {
          const tv = String(v || '').trim();
          if (tv) cleanOpts[k] = tv;
        });
        return { ...q, options: cleanOpts };
      });
      const res = await api('/api/import/commit', {
        method: 'POST',
        body: {
          staging_id: p.staging_id,
          title: finalTitle,
          source_pdf_name: p.source_pdf_name,
          source_pdf_path: p.source_pdf_path,
          answer_images: p.answer_images,
          questions: cleanQuestions,
        },
      });
      state.preview = null;
      $('import-preview-area').hidden = true;
      $('import-title').value = '';
      state.pdfFile = null;
      state.answerFiles = [];
      $('pdf-file-label').textContent = '点击选择或拖拽 PDF 到此处';
      $('answer-files-label').textContent = '支持速查表或带解析长截图';
      $('dropzone-pdf').classList.remove('has-file');
      $('dropzone-answers').classList.remove('has-file');

      toast(`入库成功！共 ${res.question_count} 题`, 'success');
      await startPracticePaper(res.paper.id);
    } catch (e) {
      toast(`入库失败：${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // ==================== Study / Exam Workbench ====================
  async function startPracticePaper(paperId, wrongOnly = false, { skipPrompt = false, resumeCheckpoint = null, freshRestart = false } = {}) {
    const key = `${wrongOnly ? 'wrong' : 'practice'}:paper:${paperId}`;
    if (!skipPrompt && !resumeCheckpoint) {
      const cp = getCheckpoint(key);
      if (cp) {
        promptResumeOrStart({
          key,
          title: cp.title || '套卷练习',
          modeLabel: wrongOnly ? '仅刷错题' : '练习模式',
          onContinue: () => startPracticePaper(paperId, wrongOnly, { skipPrompt: true, resumeCheckpoint: cp }),
          onRestart: () => {
            clearCheckpoint(key);
            startPracticePaper(paperId, wrongOnly, { skipPrompt: true, freshRestart: true });
          },
        });
        return;
      }
    }
    try {
      const res = await api(`/api/papers/${paperId}`);
      let list = res.questions || [];
      if (wrongOnly) {
        list = list.filter((q) => q.stats?.in_wrongbook);
        if (!list.length) {
          clearCheckpoint(key);
          toast('本套卷暂时没有待消灭错题', 'info');
          return;
        }
      }
      state.mode = wrongOnly ? 'wrongbook' : 'practice';
      state.studyTitle = res.paper.title;
      state.studyReturnView = 'dashboard';
      state.studyModeCustomLabel = '';
      state.studyCheckpointKey = key;
      state.studyPaperId = res.paper.id;
      state.questions = list;
      state.currentIndex = 0;
      state.practiceResults = {};
      state.multiSelections = {};
      state.eliminated = {};
      state.sessionFlagged = new Set();
      state.examSession = null;
      state.examReport = null;
      state.examFlagFilter = false;
      $('chk-flagged-only').checked = false;

      if (resumeCheckpoint) {
        applyCheckpointToWorkbench(resumeCheckpoint, list);
        toast('已恢复上次进度', 'info', 1800);
      } else if (!wrongOnly && !freshRestart) {
        // Resume at first unanswered question for convenience in practice mode
        const firstNew = list.findIndex((q) => !(q.stats?.total_attempts > 0));
        if (firstNew >= 0) state.currentIndex = firstNew;
      }

      enterWorkbenchUI();
    } catch (e) {
      toast(`打开套卷失败：${e.message}`, 'error');
    }
  }

  async function startRecitePaper(paperId, { skipPrompt = false, resumeCheckpoint = null } = {}) {
    const key = `recite:paper:${paperId}`;
    if (!skipPrompt && !resumeCheckpoint) {
      const cp = getCheckpoint(key);
      if (cp) {
        promptResumeOrStart({
          key,
          title: cp.title || '背题模式',
          modeLabel: '背题模式',
          onContinue: () => startRecitePaper(paperId, { skipPrompt: true, resumeCheckpoint: cp }),
          onRestart: () => {
            clearCheckpoint(key);
            startRecitePaper(paperId, { skipPrompt: true });
          },
        });
        return;
      }
    }
    try {
      const res = await api(`/api/papers/${paperId}`);
      startReciteQuestions(res.questions || [], res.paper.title, {
        returnView: 'dashboard',
        modeLabel: '背题模式 · 显示答案与解析',
        checkpointKey: key,
        resumeCheckpoint,
      });
    } catch (e) {
      toast(`打开背题模式失败：${e.message}`, 'error');
    }
  }

  function startReciteQuestions(
    questions,
    title = '背题模式',
    {
      startIndex = 0,
      focusNote = false,
      returnView = 'dashboard',
      modeLabel = '背题模式 · 显示答案与解析',
      checkpointKey = null,
      resumeCheckpoint = null,
    } = {}
  ) {
    if (!questions.length) {
      toast('没有可查看的题目', 'info');
      return;
    }
    state.mode = 'recite';
    state.studyTitle = title;
    state.studyReturnView = returnView;
    state.studyModeCustomLabel = modeLabel;
    state.studyCheckpointKey = checkpointKey;
    state.studyPaperId = null;
    state.questions = questions.map((q) => ({ ...q }));
    state.currentIndex = Math.max(0, Math.min(startIndex, state.questions.length - 1));
    state.practiceResults = {};
    state.multiSelections = {};
    state.eliminated = {};
    state.sessionFlagged = new Set();
    state.examSession = null;
    state.examReport = null;
    state.examFlagFilter = false;
    $('chk-flagged-only').checked = false;
    if (resumeCheckpoint) {
      applyCheckpointToWorkbench(resumeCheckpoint, state.questions);
      toast('已恢复上次背题进度', 'info', 1800);
    }
    enterWorkbenchUI();
    if (focusNote) {
      setTimeout(() => {
        $('q-note-input')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        $('q-note-input')?.focus?.();
      }, 60);
    }
  }

  async function startSprint() {
    const session = syncSession;
    try {
      const questions = await loadAllQuestionsWithStats();
      if (session !== syncSession) return;
      const due = new Set(getDueReviewIds(state.growth));
      const selected = new Map();
      const wrong = questions.filter(q => q.stats?.in_wrongbook)
        .sort((a, b) => (b.stats.wrong_count || 0) - (a.stats.wrong_count || 0));
      const leastPracticed = questions.slice()
        .sort((a, b) => (a.stats?.total_attempts || 0) - (b.stats?.total_attempts || 0));
      for (const q of [...questions.filter(q => due.has(q.id)), ...wrong, ...leastPracticed]) {
        selected.set(q.id, q);
        if (selected.size === 10) break;
      }
      startCustomPractice([...selected.values()], '每日 10 题速刷', 'dashboard', { mode: 'sprint' });
    } catch (e) {
      toast(`加载速刷题目失败：${e.message}`, 'error');
    }
  }

  async function startBossChallenge() {
    const session = syncSession;
    try {
      const { items } = await api('/api/wrongbook?sort=wrong_desc');
      if (session !== syncSession) return;
      const wrong = (items || []).filter(q => q.stats?.in_wrongbook)
        .sort((a, b) => (b.stats.wrong_count || 0) - (a.stats.wrong_count || 0));
      if (!wrong.length) return toast('当前错题本已清空！');
      startCustomPractice(wrong, '错题 BOSS 战', 'dashboard', { mode: 'boss' });
    } catch (e) {
      toast(`加载错题失败：${e.message}`, 'error');
    }
  }

  async function startDueReview() {
    const session = syncSession;
    try {
      const questions = await loadAllQuestionsWithStats();
      if (session !== syncSession) return;
      const due = new Set(getDueReviewIds(state.growth, new Set(questions.map(q => q.id))));
      if (!due.size) return toast('今日暂无待复习题目');
      startCustomPractice(questions.filter(q => due.has(q.id)), '今日待复习', 'dashboard', { mode: 'review' });
    } catch (e) {
      toast(`加载复习题目失败：${e.message}`, 'error');
    }
  }

  function startCustomPractice(
    questions,
    title = '专项刷题',
    returnView = 'wrongbook',
    { checkpointKey = null, resumeCheckpoint = null, mode = 'wrongbook' } = {}
  ) {
    if (!questions.length) {
      toast('没有可练习的题目', 'info');
      return;
    }
    state.mode = mode;
    state.studyTitle = title;
    state.studyReturnView = returnView;
    state.studyModeCustomLabel = {
      sprint: '速刷模式 · 优先复习到期题与错题',
      boss: 'BOSS 清剿战 · 答错 3 题挑战结束',
      review: '间隔复习 · 答对后延长复习间隔',
    }[mode] || '';
    state.studyCheckpointKey = checkpointKey;
    state.studyPaperId = null;
    state.questions = questions.map((q) => ({ ...q }));
    state.currentIndex = 0;
    state.practiceResults = {};
    state.multiSelections = {};
    state.eliminated = {};
    state.sessionFlagged = new Set();
    state.examSession = null;
    state.examReport = null;
    state.examFlagFilter = false;
    $('chk-flagged-only').checked = false;
    if (resumeCheckpoint) {
      applyCheckpointToWorkbench(resumeCheckpoint, state.questions);
      toast('已恢复上次进度', 'info', 1800);
    }
    enterWorkbenchUI();
  }

  function openExamConfig(paperId, title, count, { skipPrompt = false } = {}) {
    const key = `exam:paper:${paperId}`;
    if (!skipPrompt) {
      const cp = getCheckpoint(key);
      if (cp) {
        promptResumeOrStart({
          key,
          title: cp.title || title,
          modeLabel: '模拟考试',
          onContinue: () => resumeExamCheckpoint(key, paperId, title, count, cp),
          onRestart: () => {
            clearCheckpoint(key);
            openExamConfig(paperId, title, count, { skipPrompt: true });
          },
        });
        return;
      }
    }
    state.examConfigPaper = { id: paperId, title, count };
    const suggestedMin = Math.max(10, Math.round(((count || 30) * 77) / 60 / 5) * 5);
    $('exam-config-desc').textContent = `《${title}》共 ${count} 题。模考期间隐藏答案与解析，交卷后统一出分并记录错题。`;
    $('exam-duration-min').value = suggestedMin;
    openModal('modal-exam-config');
  }

  async function resumeExamCheckpoint(key, paperId, title, count, cp) {
    try {
      const res = await api(`/api/exams/${cp.examSessionId}`);
      if (!res.session || res.session.status !== 'in_progress') {
        clearCheckpoint(key);
        toast('上次模考已结束，请重新开始', 'info');
        openExamConfig(paperId, title, count, { skipPrompt: true });
        return;
      }
      state.mode = 'exam';
      state.studyTitle = title || res.paper?.title || cp.title || '';
      state.studyReturnView = 'dashboard';
      state.studyModeCustomLabel = '';
      state.studyCheckpointKey = key;
      state.studyPaperId = paperId;
      state.questions = res.questions || [];
      state.examSession = res.session;
      state.examDraft = { ...(res.session.answers_draft || {}), ...(cp.examDraft || {}) };
      const mergedFlags = new Set([...(res.session.flagged || []), ...(cp.examFlagged || [])].map((x) => Number(x)));
      state.examFlagged = mergedFlags;
      state.examElapsedSec = Number.isFinite(cp.examElapsedSec) ? cp.examElapsedSec : (res.session.elapsed_sec || 0);
      const fallbackRem = Math.max(1, (res.session.duration_sec || 2400) - state.examElapsedSec);
      state.examRemainingSec = Math.max(1, Number.isFinite(cp.examRemainingSec) ? cp.examRemainingSec : fallbackRem);
      state.examReport = null;
      state.examFlagFilter = false;
      state.sessionFlagged = new Set();
      $('chk-flagged-only').checked = false;
      applyCheckpointToWorkbench(
        { questionIds: cp.questionIds, currentIndex: cp.currentIndex, eliminated: cp.eliminated },
        state.questions
      );
      enterWorkbenchUI();
      startExamTimer();
      saveActiveCheckpoint();
      toast('已恢复上次模考进度', 'info', 1800);
    } catch (e) {
      if (e.status !== 404) return toast(`未能恢复上次模考（${e.message}），请重试`, 'error');
      clearCheckpoint(key);
      toast(`未能恢复上次模考（${e.message}），请重新开始`, 'error');
      openExamConfig(paperId, title, count, { skipPrompt: true });
    }
  }

  async function confirmStartExam() {
    if (!state.examConfigPaper) return;
    const min = Math.max(5, Math.min(300, Number($('exam-duration-min').value) || 40));
    closeModal('modal-exam-config');
    try {
      const res = await api('/api/exams/start', {
        method: 'POST',
        body: { paper_id: state.examConfigPaper.id, duration_sec: min * 60 },
      });
      state.mode = 'exam';
      state.studyTitle = state.examConfigPaper.title;
      state.studyReturnView = 'dashboard';
      state.studyModeCustomLabel = '';
      state.studyCheckpointKey = `exam:paper:${state.examConfigPaper.id}`;
      state.studyPaperId = state.examConfigPaper.id;
      state.questions = res.questions || [];
      state.currentIndex = 0;
      state.eliminated = {};
      state.sessionFlagged = new Set();
      state.examSession = res.session;
      state.examDraft = { ...(res.session.answers_draft || {}) };
      state.examFlagged = new Set((res.session.flagged || []).map((x) => Number(x)));
      state.examRemainingSec = res.session.duration_sec;
      state.examElapsedSec = 0;
      state.examReport = null;
      state.examFlagFilter = false;
      $('chk-flagged-only').checked = false;

      enterWorkbenchUI();
      saveActiveCheckpoint();
      startExamTimer();
    } catch (e) {
      toast(`启动模考失败：${e.message}`, 'error');
    }
  }

  function enterWorkbenchUI() {
    stopPaceTimer();
    resetChallengeState();
    if (state.mode === 'exam') state.practiceResults = {};
    if (CHALLENGE_MODES.includes(state.mode)) state.challengeStartedAt = Date.now();
    switchView('study');
    $('workbench-grid').hidden = false;
    $('exam-report').hidden = true;
    $('study-paper-title').textContent = state.studyTitle;
    $('study-mode-label').textContent =
      state.studyModeCustomLabel ||
      (state.mode === 'exam'
        ? '模拟考试模式 · 隐藏解析'
        : state.mode === 'recite'
          ? '背题模式 · 显示答案与解析'
          : state.mode === 'wrongbook'
            ? '错题 / 专项复习模式'
            : '即时练习模式');
    $('exam-timer').hidden = state.mode !== 'exam';
    $('btn-submit-exam').hidden = state.mode !== 'exam';
    $('sheet-exam-actions').hidden = state.mode !== 'exam';
    renderCurrentQuestion();
    renderAnswerSheet();
  }

  function startExamTimer() {
    stopExamTimer();
    updateTimerDisplay();
    state.examTimerId = setInterval(() => {
      state.examElapsedSec += 1;
      state.examRemainingSec = Math.max(0, state.examRemainingSec - 1);
      updateTimerDisplay();
      if (state.examRemainingSec === 0) {
        stopExamTimer();
        toast('时间到，正在自动交卷...', 'info');
        submitExam();
      } else if (state.examElapsedSec % 15 === 0) {
        saveActiveCheckpoint();
        syncExamDraft();
      }
    }, 1000);
  }

  function stopExamTimer() {
    if (state.examTimerId) {
      clearInterval(state.examTimerId);
      state.examTimerId = null;
    }
  }

  function updateTimerDisplay() {
    const el = $('exam-timer');
    $('exam-timer-text').textContent = formatDuration(state.examRemainingSec);
    el.classList.toggle('is-urgent', state.examRemainingSec <= 300);
  }

  function getExamDraftFor(q) {
    return state.examDraft[String(q.id)] || [];
  }

  function setExamDraftFor(q, letters) {
    state.examDraft[String(q.id)] = letters;
    syncExamDraftDebounced();
  }

  let examSyncTimer = null;
  function syncExamDraftDebounced() {
    clearTimeout(examSyncTimer);
    examSyncTimer = setTimeout(syncExamDraft, 400);
  }

  async function syncExamDraft() {
    clearTimeout(examSyncTimer);
    examSyncTimer = null;
    if (state.mode !== 'exam' || !state.examSession) return;
    try {
      await api(`/api/exams/${state.examSession.id}`, {
        method: 'PATCH',
        body: {
          answers_draft: state.examDraft,
          flagged: Array.from(state.examFlagged),
          elapsed_sec: state.examElapsedSec,
        },
      });
    } catch {
      // silent background draft sync
    }
  }

  function renderCurrentQuestion() {
    const q = state.questions[state.currentIndex];
    if (!q) return;

    const total = state.questions.length;
    const answeredCount =
      state.mode === 'exam'
        ? state.questions.filter((item) => getExamDraftFor(item).length > 0).length
        : Object.keys(state.practiceResults).length;
    $('study-progress-fill').style.width = `${total > 0 ? Math.round(((state.currentIndex + 1) / total) * 100) : 0}%`;
    $('sheet-progress-mini').textContent = `${answeredCount}/${total}`;

    $('q-no-badge').textContent = `第 ${q.q_no} 题（${state.currentIndex + 1}/${total}）`;
    const isMulti = q.question_type === 'multi' || (q.answer && q.answer.length >= 2);
    const typeBadge = $('q-type-badge');
    typeBadge.textContent = isMulti ? `多选（${q.answer?.length || 2}项）` : '单选';
    typeBadge.classList.toggle('is-multi', isMulti);

    const isRecite = state.mode === 'recite';
    const result = state.mode !== 'exam' && !isRecite ? state.practiceResults[q.id] : null;
    const showRevealMeta = isRecite || Boolean(result);
    const canPractice = state.view === 'study' && PRACTICE_MODES.includes(state.mode) && !result && !state.challengeReport;
    if (state.displayedQuestionId !== q.id) {
      state.displayedQuestionId = q.id;
      state.currentGuessed = false;
      $('question-card').classList.remove('is-shake', 'is-correct-glow');
    }
    $('btn-q-guess').hidden = !canPractice;
    $('btn-q-guess').classList.toggle('is-active', state.currentGuessed);
    $('btn-q-guess').setAttribute('aria-pressed', String(state.currentGuessed));
    $('btn-q-wrongbook').classList.toggle('is-emphasis', !!(result?.guessed && result.is_correct));
    renderCombo();
    $('boss-hearts').hidden = state.mode !== 'boss';
    $('boss-hearts').textContent = '❤️'.repeat(state.bossHearts) + '🤍'.repeat(Math.max(0, 3 - state.bossHearts));
    if (canPractice && getPaceLimitSec() && !state.submittingPracticeIds.has(q.id)) startPaceTimerForQuestion(q);
    else stopPaceTimer();

    const wrongTag = $('q-wrong-tag');
    const showWrongTag = showRevealMeta && (q.stats?.in_wrongbook || q.stats?.wrong_count > 0);
    wrongTag.hidden = !showWrongTag;
    if (showWrongTag) {
      wrongTag.textContent = q.stats?.wrong_count > 0 ? `错 ${q.stats.wrong_count} 次` : '错题';
    }
    const pageTag = $('q-page-tag');
    if (q.page_no) {
      pageTag.hidden = false;
      pageTag.textContent = `原卷第 ${q.page_no} 页`;
    } else {
      pageTag.hidden = true;
    }

    const flagged = state.mode === 'exam' ? state.examFlagged.has(q.id) : state.sessionFlagged.has(q.id);
    $('btn-q-flag').classList.toggle('is-flagged', flagged);
    $('btn-q-star').hidden = !showRevealMeta;
    $('btn-q-star').classList.toggle('is-starred', showRevealMeta && !!q.is_starred);
    $('btn-q-edit').hidden = IS_STATIC || state.mode === 'exam';

    $('q-stem').textContent = q.stem;

    // Figures
    const figBox = $('q-figures');
    if (q.stem_images?.length) {
      figBox.hidden = false;
      figBox.innerHTML = q.stem_images
        .map((u) => `<img src="${escapeHtml(u)}" alt="题目配图" data-zoom="${escapeHtml(u)}">`)
        .join('');
    } else {
      figBox.hidden = true;
      figBox.innerHTML = '';
    }

    // Options
    const examSel = state.mode === 'exam' ? new Set(getExamDraftFor(q)) : null;
    const multiSel = state.multiSelections[q.id] || new Set();
    const elimSet = state.eliminated[q.id] || new Set();
    const opts = q.options || {};
    const keys = LETTERS.filter((k) => opts[k] !== undefined && opts[k] !== '');

    $('options-list').innerHTML = keys
      .map((k) => {
        const classes = ['opt-btn'];
        const isElim = !result && !isRecite && elimSet.has(k);
        if (isMulti) classes.push('is-multi-opt');
        if (isElim) classes.push('is-eliminated');
        if (state.mode === 'exam') {
          if (examSel.has(k)) classes.push('is-selected');
        } else if (isRecite) {
          if ((q.answer || []).includes(k)) classes.push('is-correct');
          else classes.push('is-dimmed');
        } else if (result) {
          const isAns = result.correct_answer.includes(k);
          const isSel = result.selected.includes(k);
          if (isAns) classes.push('is-correct');
          else if (isSel && !isAns) classes.push('is-wrong');
          else classes.push('is-dimmed');
        } else if (isMulti && multiSel.has(k)) {
          classes.push('is-selected');
        }
        return `
          <button class="${classes.join(' ')}" type="button" data-opt="${k}" ${result || isRecite ? 'disabled' : ''}>
            <span class="opt-letter">${k}</span>
            <span class="opt-text">${escapeHtml(opts[k])}</span>
            ${isElim ? '<span class="opt-elim-tag">已排除</span>' : ''}
          </button>`;
      })
      .join('');

    // Multi submit row
    const multiRow = $('multi-submit-row');
    if (isMulti && state.mode !== 'exam' && !isRecite && !result) {
      multiRow.hidden = false;
      $('multi-hint').textContent = multiSel.size ? `已选：${Array.from(multiSel).sort().join('、')}` : '多选题：请选择所有正确项后提交';
      $('btn-multi-submit').disabled = multiSel.size === 0;
    } else {
      multiRow.hidden = true;
    }

    // Verdict banner & explanation panels
    const banner = $('verdict-banner');
    const panels = $('study-panels');
    if (isRecite) {
      banner.hidden = false;
      banner.classList.add('is-correct', 'is-recite');
      banner.classList.remove('is-wrong');
      const ansText = (q.answer || []).length ? q.answer.join('、') : '暂无答案';
      const lastWrong = q.stats?.last_selected?.length && q.stats.last_is_correct === false
        ? ` · 上次错选：${q.stats.last_selected.join('、')}`
        : '';
      $('verdict-main').textContent = `正确答案：${ansText}${lastWrong}`;

      const ansImgBtn = $('btn-show-answer-img');
      ansImgBtn.hidden = !q.answer_image;
      const wbBtn = $('btn-q-wrongbook');
      wbBtn.hidden = false;
      wbBtn.textContent = q.stats?.in_wrongbook ? '移出错题本' : '加入错题本';

      panels.hidden = false;
      renderExplanationPanels(q);
    } else if (result && state.mode !== 'exam') {
      banner.hidden = false;
      banner.classList.remove('is-recite');
      banner.classList.toggle('is-correct', result.is_correct);
      banner.classList.toggle('is-wrong', !result.is_correct);
      $('verdict-main').textContent = result.is_correct
        ? `回答正确 · 正确答案：${result.correct_answer.join('、')}`
        : `回答错误 · 你的选择：${result.selected.join('、')} · 正确答案：${result.correct_answer.join('、')}`;
      if (result.guessed && result.is_correct) $('verdict-main').textContent += ' · 蒙对了！建议加入错题本巩固';
      if (result.guessed === false && !result.is_correct) $('verdict-main').textContent += ' · ⚠️ 思维盲区';
      if (result.overtime) $('verdict-main').textContent += ' · 已超时';

      const ansImgBtn = $('btn-show-answer-img');
      ansImgBtn.hidden = !q.answer_image;
      const wbBtn = $('btn-q-wrongbook');
      wbBtn.hidden = false;
      wbBtn.textContent = q.stats?.in_wrongbook ? '移出错题本' : '加入错题本';

      panels.hidden = false;
      renderExplanationPanels(q);
    } else {
      banner.hidden = true;
      banner.classList.remove('is-recite');
      panels.hidden = true;
    }

    // Prev / Next buttons
    const returnLabel =
      state.studyReturnView === 'wrongbook'
        ? '返回错题本'
        : state.studyReturnView === 'notes'
          ? '返回笔记'
          : '返回总览';
    $('btn-prev-q').disabled = state.currentIndex === 0;
    $('btn-next-q').textContent =
      state.currentIndex === total - 1 ? (state.mode === 'exam' ? '前往交卷' : returnLabel) : '下一题';
  }

  function renderExplanationPanels(q) {
    // Official explanation
    const offCard = $('official-explain-card');
    if (q.official_explanation) {
      offCard.hidden = false;
      $('official-explain-body').innerHTML = renderMarkdown(q.official_explanation);
    } else {
      offCard.hidden = true;
    }

    // AI explanation
    $('ai-error-state').hidden = true;
    $('ai-loading-state').hidden = true;
    $('btn-ai-explain').disabled = false;
    $('btn-ai-regenerate').disabled = false;
    if (q.ai_explanation) {
      $('ai-empty-state').hidden = true;
      $('ai-result-wrap').hidden = false;
      $('ai-explain-body').innerHTML = renderMarkdown(q.ai_explanation);
      $('ai-used-model').hidden = !q.ai_model;
      $('ai-used-model').textContent = q.ai_model || '';
      const rBox = $('ai-reasoning-box');
      if (q.ai_reasoning) {
        rBox.hidden = false;
        $('ai-reasoning-content').textContent = q.ai_reasoning;
      } else {
        rBox.hidden = true;
      }
      $('btn-ai-explain').textContent = '已缓存';
      $('btn-ai-explain').hidden = IS_STATIC;
      $('btn-ai-regenerate').hidden = IS_STATIC;
      $('ai-preset-select').hidden = IS_STATIC;
    } else {
      $('ai-empty-state').hidden = false;
      $('ai-empty-state').querySelector('p').textContent = IS_STATIC
        ? '本题暂未预生成 AI 解析（在电脑本地版生成并运行 publish_github.bat 更新后即可在这里查看）。'
        : '尚未生成 AI 解析。点击「一键生成解析」，自动拆解考点定位、正确原因、干扰项排除与备考口诀（生成后永久缓存在本机）。';
      $('ai-result-wrap').hidden = true;
      $('ai-used-model').hidden = true;
      $('btn-ai-explain').textContent = '一键生成解析';
      $('btn-ai-explain').hidden = IS_STATIC;
      $('btn-ai-regenerate').hidden = IS_STATIC;
      $('ai-preset-select').hidden = IS_STATIC;
    }

    // Personal note
    $('q-note-input').value = q.user_note || '';
    $('note-save-state').textContent = '已同步';
  }

  function renderAnswerSheet() {
    const grid = $('sheet-grid');
    const total = state.questions.length;
    if (state.mode === 'recite') {
      const notedCount = state.questions.filter((q) => String(q.user_note || '').trim()).length;
      $('sheet-summary-text').textContent = `第 ${state.currentIndex + 1} / ${total} 题 · 已记笔记 ${notedCount} 题`;
      $('sheet-progress-mini').textContent = `${state.currentIndex + 1}/${total}`;
    } else {
      const answered =
        state.mode === 'exam'
          ? state.questions.filter((q) => getExamDraftFor(q).length > 0).length
          : Object.keys(state.practiceResults).length;
      $('sheet-summary-text').textContent = `已完成 ${answered} / ${total}`;
      $('sheet-progress-mini').textContent = `${answered}/${total}`;
    }

    grid.innerHTML = state.questions
      .map((q, idx) => {
        const flagged = state.mode === 'exam' ? state.examFlagged.has(q.id) : state.sessionFlagged.has(q.id);
        if (state.mode === 'exam' && state.examFlagFilter && !flagged) return '';
        const classes = ['sheet-num'];
        if (idx === state.currentIndex) classes.push('is-current');
        if (flagged) classes.push('is-flagged');

        if (state.mode === 'exam') {
          if (getExamDraftFor(q).length > 0) classes.push('is-answered');
        } else if (state.mode === 'recite') {
          if (String(q.user_note || '').trim()) classes.push('is-answered');
          else if (q.stats?.in_wrongbook) classes.push('is-wrong');
        } else {
          const r = state.practiceResults[q.id];
          if (r) classes.push(r.is_correct ? 'is-correct' : 'is-wrong');
          else if (q.stats?.total_attempts > 0 && state.mode === 'practice') {
            classes.push(q.stats.last_is_correct ? 'is-correct' : 'is-wrong');
          }
        }
        const number = CHALLENGE_MODES.includes(state.mode) ? idx + 1 : q.q_no;
        return `<button class="${classes.join(' ')}" type="button" data-jump-idx="${idx}">${number}</button>`;
      })
      .join('');
  }

  async function handleOptionClick(letter) {
    if (state.mode === 'recite' || state.challengeReport) return;
    const q = state.questions[state.currentIndex];
    if (!q) return;
    if (state.eliminated[q.id]?.has(letter) && (state.mode === 'exam' || !state.practiceResults[q.id])) {
      return toast(`选项 ${letter} 已排除，长按或右键可恢复`, 'info', 1400);
    }
    const isMulti = q.question_type === 'multi' || (q.answer && q.answer.length >= 2);

    if (state.mode === 'exam') {
      if (isMulti) {
        const cur = new Set(getExamDraftFor(q));
        if (cur.has(letter)) cur.delete(letter);
        else cur.add(letter);
        setExamDraftFor(q, Array.from(cur).sort());
      } else {
        setExamDraftFor(q, [letter]);
      }
      saveActiveCheckpoint();
      renderCurrentQuestion();
      renderAnswerSheet();
      return;
    }

    if (state.practiceResults[q.id]) return;

    if (isMulti) {
      if (!state.multiSelections[q.id]) state.multiSelections[q.id] = new Set();
      const s = state.multiSelections[q.id];
      if (s.has(letter)) s.delete(letter);
      else s.add(letter);
      saveActiveCheckpoint();
      renderCurrentQuestion();
      return;
    }

    await submitPracticeAnswer(q, [letter]);
  }

  function updateReview(id, correct, guessed, eligible, today) {
    const reviews = state.growth.reviews;
    const existing = reviews[id];
    if (correct && !eligible && !existing) return;
    const entry = existing || { stage: 0, next_review_at: '', blindspot_count: 0 };
    if (!correct) {
      entry.stage = 0;
      entry.next_review_at = '';
      if (!guessed) entry.blindspot_count++;
    } else {
      entry.stage = Math.min(4, entry.stage + 1);
      const days = [0, 1, 3, 7, 0][entry.stage];
      entry.next_review_at = days ? addDaysStr(today, days) : '';
    }
    reviews[id] = entry;
  }

  function answerFeedback(correct) {
    const combo = correct && state.combo >= 3;
    playFeedbackSound(combo ? 'combo' : correct ? 'correct' : 'wrong');
    triggerHaptic(combo ? [20, 35, 20] : correct ? 15 : [35, 45, 35]);
    const card = $('question-card');
    const animation = correct ? 'is-correct-glow' : 'is-shake';
    card.classList.add(animation);
    setTimeout(() => card.classList.remove(animation), 550);
    if (state.combo >= 2) {
      $('combo-pill').classList.add('is-combo-pop');
      setTimeout(() => $('combo-pill').classList.remove('is-combo-pop'), 330);
    }
  }

  function finishChallengeIfReady(correct) {
    const { mode, growth } = state;
    if (!CHALLENGE_MODES.includes(mode)) return null;
    if (mode === 'boss' && !correct) {
      state.bossHearts = Math.max(0, state.bossHearts - 1);
      state.bossGameOver = state.bossHearts === 0;
    }
    if (!state.bossGameOver && Object.keys(state.practiceResults).length < state.questions.length) return null;
    const items = state.questions.filter(q => state.practiceResults[q.id])
      .map(question => ({ question, ...state.practiceResults[question.id] }));
    const answeredCount = items.length;
    const correctCount = items.filter(it => it.is_correct).length;
    const elapsedSec = Math.max(0, Math.floor((Date.now() - state.challengeStartedAt) / 1000));
    const maxCombo = state.sessionMaxCombo;
    if (mode === 'boss') {
      if (!state.bossGameOver) growth.boss_clears++;
    } else {
      growth.sprints.push({
        id: (growth.sprints.at(-1)?.id || 0) + 1, mode, total: answeredCount, correct: correctCount,
        accuracy: pct100(correctCount, answeredCount), elapsed_sec: elapsedSec, max_combo: maxCombo,
        finished_at: new Date().toISOString(),
      });
      growth.sprints = growth.sprints.slice(-30);
    }
    return {
      mode, victory: !state.bossGameOver, answeredCount, correctCount, wrongCount: answeredCount - correctCount,
      elapsedSec, maxCombo, heartsLeft: state.bossHearts, items,
    };
  }

  function showChallengeReport(report) {
    const { mode, victory, answeredCount, correctCount, wrongCount, elapsedSec, maxCombo, heartsLeft, items } = report;
    state.challengeReport = report;
    stopPaceTimer();
    closeSheetDrawer();
    $('workbench-grid').hidden = true;
    $('btn-open-sheet').hidden = true;
    $('exam-report').hidden = true;
    $('challenge-report').hidden = false;
    const boss = mode === 'boss';
    const accuracy = pct100(correctCount, answeredCount);
    const badge = $('challenge-report-badge');
    badge.className = `chip ${victory ? 'is-success' : 'is-danger'}`;
    badge.textContent = boss ? (victory ? '战斗胜利' : '挑战失败') : (mode === 'review' ? '间隔复习' : '每日速刷');
    $('challenge-report-title').textContent = boss
      ? (victory ? 'BOSS 清剿成功！' : '生命值耗尽，挑战结束')
      : (mode === 'review' ? '今日复习完成' : '速刷完成');
    $('challenge-report-subtitle').textContent = `已答 ${answeredCount} / ${state.questions.length} 题`
      + (boss ? ` · 剩余 ${heartsLeft} 颗心` : ' · 查看下方逐题复盘');
    $('challenge-report-accuracy').textContent = `${Math.round(accuracy)}%`;
    $('challenge-report-correct').textContent = correctCount;
    $('challenge-report-wrong').textContent = wrongCount;
    $('challenge-report-combo').textContent = maxCombo;
    $('challenge-report-time').textContent = formatDuration(elapsedSec);
    renderBand('challenge-report-band', answeredCount, accuracy);
    $('challenge-report-items').innerHTML = items.map(it => {
      const q = it.question;
      const note = it.guessed ? ' · 拿不准' : it.is_correct ? '' : ' · 思维盲区';
      const explanation = q.official_explanation || q.ai_explanation;
      return `<div class="report-item"><div class="report-item-main">
        <div class="report-item-head">
          <strong>第 ${escapeHtml(q.q_no)} 题</strong>
          <span class="chip ${it.is_correct ? 'is-success' : 'is-danger'}">${it.is_correct ? '答对' : '答错'}${note}${it.overtime ? ' · 已超时' : ''}</span>
          <span class="muted-text">你的答案：${escapeHtml(it.selected.join('、'))} · 正确答案：${escapeHtml(it.correct_answer.join('、'))}</span>
        </div>
        <div class="report-item-stem">${escapeHtml(q.stem)}</div>
        ${explanation ? `<details><summary>查看解析</summary>${renderMarkdown(explanation)}</details>` : ''}
      </div></div>`;
    }).join('');
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  async function submitPracticeAnswer(q, selected) {
    if (state.challengeReport || state.practiceResults[q.id] || state.submittingPracticeIds.has(q.id)) return;
    const results = state.practiceResults;
    const submitting = state.submittingPracticeIds;
    const wasInWrongbook = !!q.stats?.in_wrongbook;
    const hadWrongHistory = (q.stats?.wrong_count || 0) > 0;
    const wasGuessed = !!state.currentGuessed;
    const wasOvertime = state.paceOvertime || (state.paceQuestionId === q.id
      && Date.now() - state.paceStartedAt >= getPaceLimitSec() * 1000);
    stopPaceTimer();
    submitting.add(q.id);
    try {
      const res = await api('/api/practice/submit', {
        method: 'POST',
        body: { question_id: q.id, selected, mode: state.mode },
      });
      if (results !== state.practiceResults || state.challengeReport) return;
      results[q.id] = {
        selected: res.selected,
        is_correct: res.is_correct,
        correct_answer: res.correct_answer,
        guessed: wasGuessed,
        overtime: wasOvertime,
      };
      Object.assign(q, res.question);
      state.growth = normalizeGrowth(state.growth);
      const growth = state.growth;
      const active = state.view === 'study' && submitting === state.submittingPracticeIds;
      if (active && res.is_correct && !wasOvertime) {
        state.combo++;
        state.sessionMaxCombo = Math.max(state.sessionMaxCombo, state.combo);
        growth.best_combo = Math.max(growth.best_combo, state.combo);
      } else {
        state.combo = 0;
      }
      const today = localDateStr();
      const log = growth.daily_log[today] ??= { answered: 0, correct: 0, wrong_cleared: 0 };
      const reviewing = ['review', 'boss', 'wrongbook'].includes(state.mode);
      log.answered++;
      if (res.is_correct) {
        log.correct++;
        if ((wasInWrongbook && !res.question?.stats?.in_wrongbook) || reviewing) log.wrong_cleared++;
      }
      updateReview(String(q.id), res.is_correct, wasGuessed, wasInWrongbook || hadWrongHistory || reviewing, today);
      if (!active) {
        await saveGrowth();
        if (state.view === 'dashboard') loadDashboard();
        return;
      }
      if (state.questions[state.currentIndex] === q) {
        state.currentGuessed = false;
        answerFeedback(res.is_correct);
      }
      const report = finishChallengeIfReady(res.is_correct);
      const closedRing = log.answered >= growth.goals.daily_questions && growth.celebrated_day !== today;
      if (closedRing) {
        growth.celebrated_day = today;
        toast('今日备考圆环已闭合！继续保持', 'success');
      }
      if (closedRing || (report?.mode === 'boss' && report.victory)) {
        triggerConfetti();
        playFeedbackSound('celebrate');
      }
      saveActiveCheckpoint();
      const saved = saveGrowth();
      renderCurrentQuestion();
      renderAnswerSheet();
      if (report) showChallengeReport(report);
      await saved;
    } catch (e) {
      toast(`提交失败：${e.message}`, 'error');
    } finally {
      submitting.delete(q.id);
      if (!results[q.id] && state.view === 'study' && state.questions[state.currentIndex] === q) renderCurrentQuestion();
    }
  }

  async function generateAiExplanation(forceRefresh = false) {
    const q = state.questions[state.currentIndex];
    if (!q || state.mode === 'exam') return;
    const isCurrent = () => state.view === 'study' && state.questions[state.currentIndex]?.id === q.id;

    const presetKey = $('ai-preset-select').value;
    const preset = AI_PRESETS[presetKey] || AI_PRESETS['flash-fast'];

    $('ai-empty-state').hidden = true;
    $('ai-error-state').hidden = true;
    $('ai-loading-state').hidden = false;
    $('ai-loading-text').textContent = `正在调用 ${preset.label} 生成 PMP 解析...`;
    $('btn-ai-explain').disabled = true;
    $('btn-ai-regenerate').disabled = true;

    try {
      const res = await api(`/api/questions/${q.id}/ai-explain`, {
        method: 'POST',
        body: {
          model: preset.model,
          thinking: preset.thinking,
          reasoning_effort: preset.reasoning_effort,
          force_refresh: forceRefresh,
        },
      });
      Object.assign(q, res.question);
      if (!isCurrent()) return;
      renderExplanationPanels(q);
      toast(res.cached ? '已加载本地缓存解析' : 'DeepSeek 解析生成完成', 'success');
    } catch (e) {
      if (!isCurrent()) return;
      $('ai-error-state').hidden = false;
      $('ai-error-state').textContent = e.code === 'missing_api_key' ? `${e.message}（点击右上角设置可查看配置命令）` : `生成失败：${e.message}`;
      if (!q.ai_explanation) $('ai-empty-state').hidden = false;
    } finally {
      if (isCurrent()) {
        $('ai-loading-state').hidden = true;
        $('btn-ai-explain').disabled = false;
        $('btn-ai-regenerate').disabled = false;
      }
    }
  }

  function flushPendingNoteSave() {
    if (!state.noteSavePendingFn) return;
    clearTimeout(state.noteSaveTimer);
    state.noteSaveTimer = null;
    const fn = state.noteSavePendingFn;
    state.noteSavePendingFn = null;
    fn();
  }

  function scheduleSaveNote() {
    const q = state.questions[state.currentIndex];
    if (!q) return;
    $('note-save-state').textContent = '保存中...';
    clearTimeout(state.noteSaveTimer);
    const val = $('q-note-input').value;
    q.user_note = val;
    const save = async () => {
      state.noteSavePendingFn = null;
      try {
        const res = await api(`/api/questions/${q.id}`, {
          method: 'PATCH',
          body: { user_note: val },
        });
        if (q.user_note !== val) return;
        q.user_note = res.question.user_note;
        if (state.mode === 'recite') renderAnswerSheet();
        $('note-save-state').textContent = '已保存';
      } catch {
        $('note-save-state').textContent = '保存失败';
      }
    };
    if (IS_STATIC) {
      save();
    } else {
      state.noteSavePendingFn = save;
      state.noteSaveTimer = setTimeout(save, 500);
    }
  }

  async function toggleQuestionFlag() {
    const q = state.questions[state.currentIndex];
    if (!q) return;
    flushPendingNoteSave();
    if (state.mode === 'exam') {
      if (state.examFlagged.has(q.id)) state.examFlagged.delete(q.id);
      else state.examFlagged.add(q.id);
      syncExamDraftDebounced();
      saveActiveCheckpoint();
      renderCurrentQuestion();
      renderAnswerSheet();
      return;
    }
    if (state.sessionFlagged.has(q.id)) state.sessionFlagged.delete(q.id);
    else state.sessionFlagged.add(q.id);
    saveActiveCheckpoint();
    renderCurrentQuestion();
    renderAnswerSheet();
  }

  async function toggleQuestionStar() {
    const q = state.questions[state.currentIndex];
    if (!q || state.mode === 'exam') return;
    if (state.mode !== 'recite' && !state.practiceResults[q.id]) return;
    flushPendingNoteSave();
    try {
      const res = await api(`/api/questions/${q.id}`, {
        method: 'PATCH',
        body: { is_starred: !q.is_starred },
      });
      q.is_starred = res.question.is_starred;
      renderCurrentQuestion();
      toast(q.is_starred ? '已收藏本题' : '已取消收藏', 'success', 1500);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function toggleWrongbookStatus() {
    const q = state.questions[state.currentIndex];
    if (!q) return;
    const next = !q.stats?.in_wrongbook;
    try {
      const res = await api(`/api/questions/${q.id}`, {
        method: 'PATCH',
        body: { in_wrongbook: next },
      });
      Object.assign(q, res.question);
      renderCurrentQuestion();
      toast(next ? '已加入错题本' : '已移出错题本', 'success', 1500);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  function goPrevQuestion() {
    flushPendingNoteSave();
    if (state.currentIndex > 0) {
      state.currentIndex -= 1;
      saveActiveCheckpoint();
      renderCurrentQuestion();
      renderAnswerSheet();
    }
  }

  function goNextQuestion() {
    flushPendingNoteSave();
    if (state.currentIndex < state.questions.length - 1) {
      state.currentIndex += 1;
      saveActiveCheckpoint();
      renderCurrentQuestion();
      renderAnswerSheet();
    } else if (state.mode === 'exam') {
      confirmSubmitExam();
    } else {
      if (state.mode === 'recite') {
        clearCheckpoint(state.studyCheckpointKey);
        state.studyCheckpointKey = null;
      }
      switchView(state.studyReturnView || 'dashboard');
    }
  }

  function confirmSubmitExam() {
    const answered = state.questions.filter((q) => getExamDraftFor(q).length > 0).length;
    const left = state.questions.length - answered;
    const msg = left > 0 ? `还有 ${left} 道题未作答，确定现在交卷吗？` : '已完成全部题目，确定交卷并查看成绩吗？';
    if (confirm(msg)) submitExam();
  }

  async function submitExam() {
    if (!state.examSession) return;
    stopExamTimer();
    try {
      const res = await api(`/api/exams/${state.examSession.id}/submit`, {
        method: 'POST',
        body: {
          answers_draft: state.examDraft,
          flagged: Array.from(state.examFlagged),
          elapsed_sec: state.examElapsedSec,
        },
      });
      clearCheckpoint(state.studyCheckpointKey);
      state.studyCheckpointKey = null;
      showExamReport(res);
    } catch (e) {
      if (state.mode === 'exam' && state.examSession && state.examRemainingSec > 0) startExamTimer();
      toast(`交卷失败：${e.message}`, 'error');
    }
  }

  async function viewHistoricalExam(sessionId) {
    try {
      const res = await api(`/api/exams/${sessionId}`);
      const s = res.session;
      const items = (res.questions || []).map((q) => {
        const draft = s.answers_draft || {};
        const sel = draft[String(q.id)] || [];
        const ans = q.answer || [];
        const ok = sel.length > 0 && [...sel].sort().join(',') === [...ans].sort().join(',');
        return { question: q, selected: sel, correct_answer: ans, is_correct: ok, is_unanswered: sel.length === 0 };
      });
      const answered = items.filter((i) => !i.is_unanswered).length;
      const correct = items.filter((i) => i.is_correct).length;
      state.studyTitle = res.paper?.title || `套卷 #${s.paper_id}`;
      state.studyPaperId = s.paper_id;
      state.studyModeCustomLabel = '';
      state.studyReturnView = 'dashboard';
      switchView('study');
      showExamReport({
        session: s,
        summary: {
          total_questions: items.length,
          answered_count: answered,
          correct_count: correct,
          wrong_count: items.length - correct,
          unanswered_count: items.length - answered,
          accuracy: items.length > 0 ? Math.round((10000 * correct) / items.length) / 100 : 0,
          elapsed_sec: s.elapsed_sec,
        },
        items,
      });
    } catch (e) {
      toast(`加载模考记录失败：${e.message}`, 'error');
    }
  }

  function showExamReport(report) {
    state.examReport = report;
    state.examReportFilter = 'all';
    $('workbench-grid').hidden = true;
    $('exam-timer').hidden = true;
    $('btn-submit-exam').hidden = true;
    $('exam-report').hidden = false;

    const sum = report.summary;
    const pct = Math.round(sum.accuracy ?? 0);
    $('report-title').textContent = `${state.studyTitle} · 模考报告`;
    $('report-accuracy').textContent = `${pct}%`;
    renderBand('report-pmp-band', sum.total_questions, sum.accuracy);
    $('report-correct').textContent = sum.correct_count;
    $('report-wrong').textContent = sum.wrong_count;
    $('report-unanswered').textContent = sum.unanswered_count;
    $('report-time').textContent = formatDuration(sum.elapsed_sec);

    const circ = 2 * Math.PI * 52;
    const fg = $('score-ring-fg');
    fg.style.strokeDashoffset = circ * (1 - pct / 100);
    fg.style.stroke = pct >= 70 ? 'var(--success)' : pct >= 55 ? 'var(--primary)' : 'var(--danger)';

    const wrongCount = (report.items || []).filter((it) => !it.is_correct).length;
    $('btn-report-retry-wrong').hidden = wrongCount === 0;
    $('btn-report-batch-ai').hidden = IS_STATIC || wrongCount === 0;
    $('report-batch-status').hidden = true;

    renderReportItems();
  }

  function renderReportItems() {
    const items = state.examReport?.items || [];
    const filter = state.examReportFilter;
    qsa('[data-report-filter]').forEach((b) => b.classList.toggle('is-active', b.dataset.reportFilter === filter));

    const filtered = items.filter((it) => {
      if (filter === 'wrong') return !it.is_correct;
      if (filter === 'correct') return it.is_correct;
      return true;
    });

    $('report-items').innerHTML = filtered
      .map((it) => {
        const q = it.question;
        const sel = (it.selected || []).join('') || '未答';
        const ans = (it.correct_answer || q.answer || []).join('');
        return `
          <div class="report-item">
            <div class="report-item-main">
              <div class="report-item-head">
                <strong>第 ${q.q_no} 题</strong>
                <span class="chip ${it.is_correct ? 'is-success' : 'is-danger'}">${it.is_correct ? '答对' : sel === '未答' ? '未答' : '答错'}</span>
                <span class="muted-text">你的答案：${escapeHtml(sel)} · 正确答案：${escapeHtml(ans)}</span>
              </div>
              <div class="report-item-stem">${escapeHtml(q.stem)}</div>
            </div>
            <button class="btn btn-secondary btn-sm" data-review-q="${q.id}" type="button">查看解析</button>
          </div>`;
      })
      .join('');
  }

  async function batchGenerateWrongAi() {
    if (!state.examReport || !state.studyPaperId) return;
    const wrongIds = (state.examReport.items || []).filter((i) => !i.is_correct).map((i) => i.question.id);
    if (!wrongIds.length) return;
    const btn = $('btn-report-batch-ai');
    const st = $('report-batch-status');
    btn.disabled = true;
    st.hidden = false;
    st.textContent = `正在为 ${wrongIds.length} 道错题批量生成 DeepSeek 解析，请稍候...`;
    try {
      const preset = AI_PRESETS[getDefaultAiPresetKey()];
      const res = await api(`/api/papers/${state.studyPaperId}/ai-explain-batch`, {
        method: 'POST',
        body: {
          question_ids: wrongIds,
          model: preset.model,
          thinking: preset.thinking,
          reasoning_effort: preset.reasoning_effort,
        },
      });
      st.textContent = `完成：新生成 ${res.succeeded} 题，跳过已缓存 ${res.skipped} 题，失败 ${res.failed} 题。`;
      toast('批量生成 AI 解析完成', 'success');
    } catch (e) {
      st.textContent = `批量生成失败：${e.message}`;
      toast(e.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function openSheetDrawer() {
    $('sheet-rail').classList.add('is-open');
    $('sheet-backdrop').hidden = false;
  }

  function closeSheetDrawer() {
    $('sheet-rail').classList.remove('is-open');
    $('sheet-backdrop').hidden = true;
  }

  // ==================== Batch AI Modal (Local Mode) ====================
  function getBatchAiTargets() {
    const scope = $('batch-ai-scope').value;
    const qsList = state.batchAiQuestions || [];
    if (scope === 'wrong') return qsList.filter((q) => q.stats?.in_wrongbook);
    if (scope === 'all') return qsList;
    return qsList.filter((q) => !q.ai_explanation);
  }

  function updateBatchAiDesc() {
    if (!state.batchAiPaper) return;
    const total = state.batchAiQuestions.length;
    const cached = state.batchAiQuestions.filter((q) => !!q.ai_explanation).length;
    const targets = getBatchAiTargets().length;
    $('batch-ai-desc').textContent = `《${state.batchAiPaper.title}》共 ${total} 题，已缓存 AI 解析 ${cached} 题。当前范围预计调用 ${targets} 题。`;
    $('btn-batch-ai-start').disabled = state.batchAiRunning || targets === 0;
  }

  async function openBatchAiModal(paperId, title) {
    if (IS_STATIC) return;
    try {
      const res = await api(`/api/papers/${paperId}`);
      state.batchAiPaper = res.paper || { id: paperId, title };
      state.batchAiQuestions = res.questions || [];
      state.batchAiRunning = false;
      state.batchAiStopRequested = false;
      $('batch-ai-preset').value = getDefaultAiPresetKey();
      $('batch-ai-scope').value = 'missing';
      $('batch-ai-progress-wrap').hidden = true;
      $('btn-batch-ai-cancel').hidden = true;
      $('btn-batch-ai-start').hidden = false;
      $('btn-batch-ai-close').disabled = false;
      updateBatchAiDesc();
      openModal('modal-batch-ai');
    } catch (e) {
      toast(`读取试卷失败：${e.message}`, 'error');
    }
  }

  async function runBatchAiModal() {
    const targets = getBatchAiTargets();
    if (!targets.length || state.batchAiRunning) return;
    const presetKey = $('batch-ai-preset').value;
    const preset = AI_PRESETS[presetKey] || AI_PRESETS['flash-fast'];
    const forceRefresh = $('batch-ai-scope').value === 'all';

    state.batchAiRunning = true;
    state.batchAiStopRequested = false;
    $('batch-ai-progress-wrap').hidden = false;
    $('btn-batch-ai-start').hidden = true;
    $('btn-batch-ai-cancel').hidden = false;
    $('btn-batch-ai-close').disabled = true;
    $('batch-ai-preset').disabled = true;
    $('batch-ai-scope').disabled = true;

    let succeeded = 0;
    let failed = 0;
    let stoppedMsg = '';

    for (let i = 0; i < targets.length; i++) {
      if (state.batchAiStopRequested) {
        stoppedMsg = '已手动停止。';
        break;
      }
      const q = targets[i];
      $('batch-ai-status-text').textContent = `正在生成第 ${q.q_no} 题...`;
      $('batch-ai-count-text').textContent = `${i} / ${targets.length}`;
      $('batch-ai-bar').style.width = `${Math.round((i / targets.length) * 100)}%`;
      try {
        const res = await api(`/api/questions/${q.id}/ai-explain`, {
          method: 'POST',
          body: {
            model: preset.model,
            thinking: preset.thinking,
            reasoning_effort: preset.reasoning_effort,
            force_refresh: forceRefresh,
          },
        });
        Object.assign(q, res.question);
        succeeded += 1;
      } catch (e) {
        failed += 1;
        if (e.code === 'missing_api_key') {
          stoppedMsg = '未检测到 DEEPSEEK_API_KEY，请在系统环境变量中配置后重启 start.bat。';
          break;
        }
        $('batch-ai-detail-text').textContent = `第 ${q.q_no} 题失败：${e.message}`;
      }
      const done = i + 1;
      $('batch-ai-count-text').textContent = `${done} / ${targets.length}`;
      $('batch-ai-bar').style.width = `${Math.round((done / targets.length) * 100)}%`;
      $('batch-ai-detail-text').textContent = `成功 ${succeeded} 题 · 失败 ${failed} 题${stoppedMsg ? ' · ' + stoppedMsg : ''}`;
    }

    state.batchAiRunning = false;
    $('batch-ai-status-text').textContent = stoppedMsg ? '已中断' : '批量生成完成';
    $('batch-ai-detail-text').textContent = `成功 ${succeeded} 题 · 失败 ${failed} 题${stoppedMsg ? ' · ' + stoppedMsg : ' · 解析已缓存到本地数据库'}`;
    $('btn-batch-ai-cancel').hidden = true;
    $('btn-batch-ai-start').hidden = false;
    $('btn-batch-ai-close').disabled = false;
    $('batch-ai-preset').disabled = false;
    $('batch-ai-scope').disabled = false;
    updateBatchAiDesc();
    loadDashboard();
    if (!stoppedMsg && succeeded > 0) {
      toast(`批量生成完成：成功 ${succeeded} 题${failed ? `，失败 ${failed} 题` : ''}`, 'success', 3500);
    } else if (stoppedMsg) {
      toast(stoppedMsg, 'error', 4000);
    }
  }

  // ==================== Question Edit Modal ====================
  function openEditQuestionModal(q) {
    state.editingQuestion = q;
    state.editingQuestionDraft = {
      question_type: q.question_type || 'single',
      stem: q.stem || '',
      options: { ...(q.options || {}) },
      answer: [...(q.answer || [])],
      official_explanation: q.official_explanation || '',
      stem_images: [...(q.stem_images || [])],
    };
    const d = state.editingQuestionDraft;
    $('edit-q-modal-title').textContent = `编辑第 ${q.q_no} 题`;
    $('edit-q-type').value = d.question_type;
    $('edit-q-stem').value = d.stem;
    $('edit-q-official').value = d.official_explanation;
    renderEditAnswerToggles();
    renderEditOptions();
    renderEditFigures();
    openModal('modal-edit-q');
  }

  function renderEditAnswerToggles() {
    const active = new Set(state.editingQuestionDraft.answer);
    $('edit-q-answer-toggles').innerHTML = LETTERS.map(
      (l) => `<button class="letter-toggle ${active.has(l) ? 'is-active' : ''}" type="button" data-edit-ans="${l}">${l}</button>`
    ).join('');
  }

  function renderEditOptions() {
    const opts = state.editingQuestionDraft.options;
    const keys = LETTERS.filter((k) => k in opts || ['A', 'B', 'C', 'D'].includes(k));
    $('edit-options-wrap').innerHTML = keys
      .map(
        (k) => `
      <div class="pq-opt-row">
        <span class="pq-opt-key">${k}</span>
        <input class="input" type="text" value="${escapeHtml(opts[k] || '')}" data-edit-opt="${k}">
      </div>`
      )
      .join('');
  }

  function renderEditFigures() {
    const figs = state.editingQuestionDraft.stem_images;
    $('edit-fig-list').innerHTML = figs.length
      ? figs
          .map(
            (u) => `
        <div class="edit-fig-thumb">
          <img src="${escapeHtml(u)}" alt="配图" data-zoom="${escapeHtml(u)}">
          <button class="edit-fig-del" type="button" data-del-fig="${escapeHtml(u)}" title="移除配图">×</button>
        </div>`
          )
          .join('')
      : '<span class="muted-text small-text">暂无配图</span>';
  }

  async function saveEditQuestion() {
    const q = state.editingQuestion;
    const d = state.editingQuestionDraft;
    if (!q || !d) return;
    d.question_type = $('edit-q-type').value;
    d.stem = $('edit-q-stem').value.trim();
    d.official_explanation = $('edit-q-official').value.trim();
    qsa('[data-edit-opt]').forEach((el) => {
      const k = el.dataset.editOpt;
      const v = el.value.trim();
      if (v) d.options[k] = v;
      else delete d.options[k];
    });
    if (d.answer.length >= 2) d.question_type = 'multi';

    try {
      const res = await api(`/api/questions/${q.id}`, {
        method: 'PATCH',
        body: {
          question_type: d.question_type,
          stem: d.stem,
          options: d.options,
          answer: d.answer,
          official_explanation: d.official_explanation,
        },
      });
      Object.assign(q, res.question);
      closeModal('modal-edit-q');
      renderCurrentQuestion();
      toast('题目已更新', 'success');
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    }
  }

  async function uploadQuestionFigure(file) {
    const q = state.editingQuestion;
    if (!q || !file) return;
    const fd = new FormData();
    fd.append('image', file);
    try {
      const res = await api(`/api/questions/${q.id}/image`, { method: 'POST', body: fd });
      Object.assign(q, res.question);
      state.editingQuestionDraft.stem_images = [...(res.question.stem_images || [])];
      renderEditFigures();
      renderCurrentQuestion();
      toast('配图已上传', 'success');
    } catch (e) {
      toast(`上传失败：${e.message}`, 'error');
    }
  }

  async function deleteQuestionFigure(url) {
    const q = state.editingQuestion;
    if (!q) return;
    try {
      const res = await api(`/api/questions/${q.id}/image`, {
        method: 'DELETE',
        body: { image_url: url },
      });
      Object.assign(q, res.question);
      state.editingQuestionDraft.stem_images = [...(res.question.stem_images || [])];
      renderEditFigures();
      renderCurrentQuestion();
      toast('配图已移除', 'success');
    } catch (e) {
      toast(`移除失败：${e.message}`, 'error');
    }
  }

  // ==================== Wrongbook & Starred ====================
  function updateWrongbookSortBtn() {
    const btn = $('btn-wb-sort');
    if (!btn) return;
    const isAsc = state.wbSort === 'wrong_asc';
    btn.textContent = isAsc ? '错误次数：顺序 ↑' : '错误次数：倒序 ↓';
    btn.title = isAsc ? '当前从少到多排序，点击切换为倒序' : '当前从多到少排序，点击切换为顺序';
  }

  let wrongbookLoadSeq = 0;
  async function loadWrongbook() {
    const seq = ++wrongbookLoadSeq;
    updateWrongbookSortBtn();
    const params = new URLSearchParams();
    const paperId = $('wb-paper-filter').value;
    const q = $('wb-search-input').value.trim();
    if (paperId) params.set('paper_id', paperId);
    if (q) params.set('q', q);
    params.set('sort', state.wbSort || 'wrong_desc');
    if (state.wbTab === 'starred') {
      params.set('starred_only', '1');
      params.set('include_mastered', '1');
    } else if (state.wbTab === 'all') {
      params.set('include_mastered', '1');
    }
    try {
      const res = await api(`/api/wrongbook?${params.toString()}`);
      if (seq !== wrongbookLoadSeq) return;
      state.wbItems = res.items || [];
      renderWrongbookList();
    } catch (e) {
      if (seq === wrongbookLoadSeq) toast(`加载失败：${e.message}`, 'error');
    }
  }

  function renderWrongbookList() {
    const list = $('wb-list');
    const empty = $('wb-empty');
    if (!state.wbItems.length) {
      list.innerHTML = '';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    const paperMap = Object.fromEntries(state.papers.map((p) => [p.id, p.title]));
    list.innerHTML = state.wbItems
      .map((q) => {
        const st = q.stats || {};
        return `
          <div class="wb-item">
            <div class="wb-item-main">
              <div class="wb-item-meta">
                <span class="chip">${escapeHtml(paperMap[q.paper_id] || `套卷 #${q.paper_id}`)}</span>
                <span class="q-no-badge">第 ${q.q_no} 题</span>
                ${st.wrong_count > 0 ? `<span class="chip is-danger">错 ${st.wrong_count} 次</span>` : st.in_wrongbook ? '<span class="chip is-danger">错题本</span>' : ''}
                ${st.last_selected?.length && st.last_is_correct === false ? `<span class="muted-text">上次错选 ${escapeHtml(st.last_selected.join(''))}</span>` : ''}
                ${q.is_starred ? '<span class="chip is-warn">已收藏</span>' : ''}
                ${q.ai_explanation ? '<span class="chip is-primary">含 AI 解析</span>' : ''}
              </div>
              <div class="wb-item-stem">${escapeHtml(q.stem)}</div>
              ${q.user_note ? `<div class="wb-item-note">笔记：${escapeHtml(q.user_note)}</div>` : ''}
            </div>
            <div class="wb-item-actions">
              <button class="btn btn-secondary btn-sm" data-wb-open="${q.id}" type="button">练习</button>
              ${st.in_wrongbook ? `<button class="btn btn-ghost btn-sm" data-wb-master="${q.id}" type="button">已掌握</button>` : ''}
              <button class="btn btn-ghost btn-sm" data-wb-note="${q.id}" type="button">记笔记</button>
            </div>
          </div>`;
      })
      .join('');
  }

  // ==================== Notes Module (Question Notes + Free Notes) ====================
  function formatShortTime(iso) {
    return String(iso || '').slice(0, 16).replace('T', ' ');
  }

  let notesLoadSeq = 0;
  async function loadNotes() {
    const seq = ++notesLoadSeq;
    const params = new URLSearchParams();
    const paperId = $('notes-paper-filter')?.value || '';
    const q = ($('notes-search-input')?.value || '').trim();
    if (paperId) params.set('paper_id', paperId);
    if (q) params.set('q', q);
    try {
      const res = await api(`/api/notes?${params.toString()}`);
      if (seq !== notesLoadSeq) return;
      state.questionNotes = res.question_notes || [];
      state.freeNotes = res.free_notes || [];
      renderNotesView();
    } catch (e) {
      if (seq === notesLoadSeq) toast(`加载笔记失败：${e.message}`, 'error');
    }
  }

  function renderNotesView() {
    const isQuestion = state.notesTab === 'question';
    if ($('notes-q-count')) $('notes-q-count').textContent = state.questionNotes.length;
    if ($('notes-free-count')) $('notes-free-count').textContent = state.freeNotes.length;
    if ($('notes-paper-filter')) $('notes-paper-filter').hidden = !isQuestion;

    const qList = $('notes-question-list');
    const fList = $('notes-free-list');
    const empty = $('notes-empty');
    qsa('[data-notes-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.notesTab === state.notesTab));

    if (isQuestion) {
      fList.hidden = true;
      if (!state.questionNotes.length) {
        qList.hidden = true;
        qList.innerHTML = '';
        empty.hidden = false;
        $('notes-empty-title').textContent = '暂无题目笔记';
        $('notes-empty-desc').textContent = '在刷题、背题模式或错题本中点击「记笔记」，记录的内容会自动汇总到这里。';
        $('btn-notes-empty-create').hidden = true;
        return;
      }
      empty.hidden = true;
      qList.hidden = false;
      const paperMap = Object.fromEntries(state.papers.map((p) => [p.id, p.title]));
      qList.innerHTML = state.questionNotes
        .map((q) => {
          const ansText = (q.answer || []).length ? q.answer.join('、') : '暂无';
          return `
            <div class="wb-item note-q-card" data-open-q-note="${q.id}" role="button" tabindex="0">
              <div class="wb-item-main">
                <div class="wb-item-meta">
                  <span class="chip">${escapeHtml(paperMap[q.paper_id] || `套卷 #${q.paper_id}`)}</span>
                  <span class="q-no-badge">第 ${q.q_no} 题</span>
                  <span class="chip is-success">答案 ${escapeHtml(ansText)}</span>
                  ${q.ai_explanation ? '<span class="chip is-primary">含 AI 解析</span>' : ''}
                  ${q.official_explanation ? '<span class="chip">含原图解析</span>' : ''}
                </div>
                <div class="wb-item-stem">${escapeHtml(q.stem)}</div>
                <div class="wb-item-note">笔记：${escapeHtml(q.user_note)}</div>
              </div>
              <div class="wb-item-actions">
                <button class="btn btn-secondary btn-sm" data-open-q-note="${q.id}" type="button">查看</button>
              </div>
            </div>`;
        })
        .join('');
    } else {
      qList.hidden = true;
      if (!state.freeNotes.length) {
        fList.hidden = true;
        fList.innerHTML = '';
        empty.hidden = false;
        $('notes-empty-title').textContent = '暂无自由笔记';
        $('notes-empty-desc').textContent = '点击「新建自由笔记」，随时记录你的 PMP 知识点总结、口诀或备考心得。';
        $('btn-notes-empty-create').hidden = false;
        return;
      }
      empty.hidden = true;
      fList.hidden = false;
      fList.innerHTML = state.freeNotes
        .map(
          (n) => `
          <article class="free-note-card" data-edit-free-note="${n.id}" role="button" tabindex="0">
            <div class="free-note-card-head">
              <h3 class="free-note-title">${escapeHtml(n.title || '无标题笔记')}</h3>
              <span class="free-note-time">${escapeHtml(formatShortTime(n.updated_at || n.created_at))}</span>
            </div>
            <div class="free-note-preview">${escapeHtml(n.content || '（暂无正文内容）')}</div>
            <div class="free-note-card-foot">
              <button class="btn btn-secondary btn-sm" data-edit-free-note="${n.id}" type="button">编辑</button>
              <button class="btn btn-danger-ghost btn-sm" data-del-free-note="${n.id}" type="button">删除</button>
            </div>
          </article>`
        )
        .join('');
    }
  }

  function openQuestionNoteDetail(qid) {
    const q = state.questionNotes.find((x) => x.id === qid);
    if (!q) return;
    state.activeQNoteDetail = q;
    const paperMap = Object.fromEntries(state.papers.map((p) => [p.id, p.title]));
    $('q-note-detail-title').textContent = `第 ${q.q_no} 题 · 题目笔记`;
    const isMulti = q.question_type === 'multi' || (q.answer && q.answer.length >= 2);
    $('q-note-detail-meta').innerHTML = `
      <span class="chip">${escapeHtml(paperMap[q.paper_id] || `套卷 #${q.paper_id}`)}</span>
      <span class="type-badge ${isMulti ? 'is-multi' : ''}">${isMulti ? '多选' : '单选'}</span>
      ${q.stats?.in_wrongbook ? '<span class="chip is-danger">错题本中</span>' : ''}
      ${q.is_starred ? '<span class="chip is-warn">已收藏</span>' : ''}
    `;
    $('q-note-detail-stem').textContent = q.stem;

    const figBox = $('q-note-detail-figures');
    if (q.stem_images?.length) {
      figBox.hidden = false;
      figBox.innerHTML = q.stem_images
        .map((u) => `<img src="${escapeHtml(u)}" alt="题目配图" data-zoom="${escapeHtml(u)}">`)
        .join('');
    } else {
      figBox.hidden = true;
      figBox.innerHTML = '';
    }

    const opts = q.options || {};
    const keys = LETTERS.filter((k) => opts[k] !== undefined && opts[k] !== '');
    const ansSet = new Set(q.answer || []);
    $('q-note-detail-options').innerHTML = keys
      .map(
        (k) => `
        <div class="opt-btn ${ansSet.has(k) ? 'is-correct' : 'is-dimmed'}">
          <span class="opt-letter">${k}</span>
          <span class="opt-text">${escapeHtml(opts[k])}</span>
        </div>`
      )
      .join('');

    $('q-note-detail-answer').textContent = `正确答案：${(q.answer || []).length ? q.answer.join('、') : '暂无答案'}`;

    const offWrap = $('q-note-detail-official-wrap');
    if (q.official_explanation) {
      offWrap.hidden = false;
      $('q-note-detail-official').innerHTML = renderMarkdown(q.official_explanation);
    } else {
      offWrap.hidden = true;
    }

    const aiWrap = $('q-note-detail-ai-wrap');
    if (q.ai_explanation) {
      aiWrap.hidden = false;
      $('q-note-detail-ai').innerHTML = renderMarkdown(q.ai_explanation);
    } else {
      aiWrap.hidden = true;
    }

    $('q-note-detail-input').value = q.user_note || '';
    openModal('modal-q-note-detail');
  }

  async function saveQuestionNoteDetail() {
    const q = state.activeQNoteDetail;
    if (!q) return;
    const note = $('q-note-detail-input').value;
    const btn = $('btn-save-q-note-detail');
    btn.disabled = true;
    try {
      await api(`/api/questions/${q.id}`, {
        method: 'PATCH',
        body: { user_note: note },
      });
      q.user_note = note;
      closeModal('modal-q-note-detail');
      toast(note.trim() ? '笔记已保存' : '已清空该题笔记', 'success');
      await loadNotes();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function openFreeNoteModal(noteId = null) {
    state.editingFreeNoteId = noteId;
    const existing = noteId ? state.freeNotes.find((n) => n.id === noteId) : null;
    $('free-note-modal-title').textContent = existing ? '编辑自由笔记' : '新建自由笔记';
    $('free-note-title').value = existing?.title || '';
    $('free-note-content').value = existing?.content || '';
    $('btn-delete-free-note').hidden = !existing;
    openModal('modal-free-note');
    setTimeout(() => $('free-note-content')?.focus?.(), 40);
  }

  async function saveFreeNote() {
    const title = $('free-note-title').value.trim();
    const content = $('free-note-content').value.trim();
    if (!title && !content) {
      return toast('请输入标题或笔记内容', 'error');
    }
    const btn = $('btn-save-free-note');
    btn.disabled = true;
    try {
      if (state.editingFreeNoteId) {
        await api(`/api/free-notes/${state.editingFreeNoteId}`, {
          method: 'PATCH',
          body: { title, content },
        });
        toast('自由笔记已更新', 'success');
      } else {
        await api('/api/free-notes', {
          method: 'POST',
          body: { title, content },
        });
        toast('自由笔记已创建', 'success');
      }
      state.notesTab = 'free';
      closeModal('modal-free-note');
      await loadNotes();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteFreeNote(noteId) {
    const targetId = noteId ?? state.editingFreeNoteId;
    if (!targetId) return;
    if (!confirm('确定删除这条自由笔记吗？删除后无法恢复。')) return;
    try {
      await api(`/api/free-notes/${targetId}`, { method: 'DELETE' });
      if (state.editingFreeNoteId === targetId) closeModal('modal-free-note');
      toast('已删除笔记', 'success');
      await loadNotes();
    } catch (e) {
      toast(`删除失败：${e.message}`, 'error');
    }
  }

  // ==================== Event Bindings ====================
  function bindEvents() {
    // Top nav
    $('btn-home').addEventListener('click', () => switchView('dashboard'));
    qsa('.nav-tab').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
    $('btn-go-import').addEventListener('click', () => switchView('import'));
    $('btn-empty-import').addEventListener('click', () => switchView('import'));
    $('btn-refresh-dashboard').addEventListener('click', () => {
      loadDashboard();
      if (IS_STATIC) syncCurrentUser();
    });
    $('stat-wrong-card').addEventListener('click', () => {
      state.wbTab = 'wrong';
      qsa('[data-wb-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.wbTab === 'wrong'));
      switchView('wrongbook');
    });

    // Theme
    $('btn-theme').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('pmp_theme', next);
    });

    // Settings modal
    function openSettings() {
      renderBuildVersion();
      loadHealth();
      $('settings-study-block').hidden = false;
      $('setting-default-ai').value = getDefaultAiPresetKey();
      $('setting-daily-goal').value = String(state.growth.goals.daily_questions);
      $('setting-pace-sec').value = String(getPaceLimitSec());
      $('setting-sound-haptics').checked = isSoundHapticsEnabled();
      openModal('modal-settings');
    }
    $('btn-settings').addEventListener('click', openSettings);
    $('setting-daily-goal').addEventListener('change', async () => {
      const goal = Number($('setting-daily-goal').value);
      if (![10, 20, 30, 50].includes(goal)) return;
      state.growth.goals.daily_questions = goal;
      await saveGrowth();
      if (state.view === 'dashboard') await loadDashboard();
    });
    $('setting-pace-sec').addEventListener('change', () => {
      setPaceLimitSec($('setting-pace-sec').value);
      stopPaceTimer();
      if (state.view === 'study' && !state.examReport && !state.challengeReport) renderCurrentQuestion();
    });
    $('setting-sound-haptics').addEventListener('change', () => {
      setSoundHapticsEnabled($('setting-sound-haptics').checked);
    });
    $('ai-status-pill').addEventListener('click', () => {
      if (IS_STATIC) return openUserModal();
      openSettings();
    });
    $('btn-user-profile').addEventListener('click', () => openUserModal());
    $('btn-switch-user').addEventListener('click', () => switchStaticUser($('user-id-input').value));
    $('tab-auth-login').addEventListener('click', () => setAuthMode('login'));
    $('tab-auth-register').addEventListener('click', () => setAuthMode('register'));
    $('btn-switch-to-login').addEventListener('click', () => {
      setAuthMode('login', { keepUsername: true });
      $('user-pin-input')?.focus?.();
    });
    $('user-id-input').addEventListener('input', () => {
      $('user-pin-input').value = '';
      usernameCheckState = { uid: '', status: 'idle' };
      scheduleUsernameCheck(false);
    });
    $('user-id-input').addEventListener('blur', () => {
      scheduleUsernameCheck(true);
    });
    $('user-pin-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('btn-cloud-connect').click();
      }
    });
    $('btn-cloud-sync-now').addEventListener('click', async () => {
      if (!isStaticAuthenticated()) return;
      const ok = await syncCurrentUser();
      toast(ok ? '已同步最新进度' : '同步失败，请检查网络', ok ? 'success' : 'error');
    });
    $('btn-cloud-connect').addEventListener('click', async () => {
      if (authInFlight) return;
      const rawId = $('user-id-input').value.trim();
      if (!rawId) {
        return toast('请输入用户名', 'error');
      }
      const uid = sanitizeUserId(rawId);
      const pin = $('user-pin-input').value.trim();
      if (pin.length < 4 || pin.length > 32) {
        return toast('密码长度需为 4~32 位', 'error');
      }
      const mode = isStaticAuthenticated() && uid === state.userId ? 'auto' : authMode;
      if (mode === 'register' && usernameCheckState.uid === uid && usernameCheckState.status === 'exists') {
        return toast('用户名已存在请更换用户名或直接登录', 'error');
      }
      authInFlight = true;
      $('btn-cloud-connect').disabled = true;
      try {
        const ok = await syncProgress(uid, pin, true, mode);
        if (!ok || state.userId !== uid) return;
        $('user-pin-input').value = '';
        pendingUrlUser = '';
        clearTimeout(usernameCheckTimer);
        usernameCheckTimer = null;
        usernameCheckSeq++;
        usernameCheckState = { uid: '', status: 'idle' };
        closeModal('modal-user');
        updateUserPill();
      } finally {
        authInFlight = false;
        renderUsernameCheckHint();
      }
    });
    $('btn-cloud-disconnect').addEventListener('click', () => {
      syncSession++;
      clearTimeout(cloudPushTimer);
      cloudPushTimer = null;
      clearTimeout(usernameCheckTimer);
      usernameCheckTimer = null;
      usernameCheckSeq++;
      usernameCheckState = { uid: '', status: 'idle' };
      clearStudyProgress();
      const oldUid = state.userId;
      if (oldUid) setSavedPin('', oldUid);
      localStorage.removeItem(STATIC_ACTIVE_USER_KEY);
      pendingUrlUser = '';
      state.userId = '';
      state.papers = [];
      state.growth = emptyGrowth();
      state.summary = null;
      state.exams = [];
      state.wbItems = [];
      state.questionNotes = [];
      state.freeNotes = [];
      state.activeQNoteDetail = null;
      state.editingFreeNoteId = null;
      if ($('notes-question-list')) $('notes-question-list').innerHTML = '';
      if ($('notes-free-list')) $('notes-free-list').innerHTML = '';
      state.cloudStatus = 'off';
      state.cloudLastAt = '';
      state.cloudError = '';
      const url = new URL(window.location.href);
      url.searchParams.delete('u');
      window.history.replaceState({}, '', url.toString());
      $('user-pin-input').value = '';
      updateUserPill();
      switchView('dashboard');
      openUserModal({ forceGate: true, mode: 'login' });
      toast('已退出登录（云端数据仍保留）', 'info');
    });
    $('user-local-list').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-pick-user]');
      if (chip) switchStaticUser(chip.dataset.pickUser);
    });
    $('btn-copy-user-url').addEventListener('click', () =>
      copyText($('user-share-url').textContent, '已复制专属用户链接')
    );
    $('btn-export-sync-code').addEventListener('click', () => {
      const payload = { version: 1, userId: state.userId, exportedAt: new Date().toISOString(), data: normalizeStorePayload(readUserStore()) };
      copyText(encodeSyncPayload(payload), '已复制进度同步码，可到其他设备粘贴导入');
    });
    $('btn-export-sync-file').addEventListener('click', () => {
      const payload = { version: 1, userId: state.userId, exportedAt: new Date().toISOString(), data: normalizeStorePayload(readUserStore()) };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `pmp-progress-${state.userId.replace(/[\\/:*?"<>|]/g, '_')}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      toast('已下载进度备份文件', 'success');
    });
    $('btn-import-sync-code').addEventListener('click', async () => {
      try {
        const nextStore = decodeSyncPayload($('import-sync-textarea').value);
        await replaceProgress(nextStore, 'import');
      } catch (err) {
        toast(`导入失败：${err.message}`, 'error');
      }
    });
    $('input-import-sync-file').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const text = await f.text();
        $('import-sync-textarea').value = text;
        toast('已读取文件，点击「导入并覆盖当前用户」确认', 'info');
      } catch {
        toast('读取文件失败', 'error');
      }
      e.target.value = '';
    });
    $('btn-reset-user-data').addEventListener('click', async () => {
      try {
        await replaceProgress(emptyUserStore(), 'reset');
      } catch (err) {
        toast('清空失败：' + err.message, 'error');
      }
    });
    $('setting-default-ai').addEventListener('change', (e) => {
      localStorage.setItem('pmp_ai_preset', e.target.value);
      $('ai-preset-select').value = e.target.value;
      toast('已更新默认 AI 模型预设', 'success', 1500);
    });
    $('btn-copy-env-cmd').addEventListener('click', () =>
      copyText($('env-cmd-code').textContent, '已复制环境变量设置命令')
    );

    // Generic modal close
    qsa('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal))
    );
    qsa('.modal-backdrop').forEach((bd) =>
      bd.addEventListener('click', (e) => {
        if (e.target === bd) {
          if (bd.id === 'modal-user' && IS_STATIC && !isStaticAuthenticated()) return;
          bd.hidden = true;
        }
      })
    );

    // Lightbox
    $('btn-lightbox-close').addEventListener('click', closeLightbox);
    $('lightbox').addEventListener('click', (e) => {
      if (e.target === $('lightbox')) closeLightbox();
    });
    document.body.addEventListener('click', (e) => {
      const zoom = e.target.closest('[data-zoom]');
      if (zoom) openLightbox(zoom.dataset.zoom);
      const copyBtn = e.target.closest('[data-copy]');
      if (copyBtn) copyText(copyBtn.dataset.copy, '已复制局域网地址');
    });

    // Paper grid actions
    $('paper-grid').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const id = Number(btn.dataset.id);
      if (btn.dataset.action === 'practice') startPracticePaper(id, false);
      if (btn.dataset.action === 'recite') startRecitePaper(id);
      if (btn.dataset.action === 'wrong') startPracticePaper(id, true);
      if (btn.dataset.action === 'exam') openExamConfig(id, btn.dataset.title, Number(btn.dataset.count));
      if (btn.dataset.action === 'batch-ai') openBatchAiModal(id, btn.dataset.title);
      if (btn.dataset.action === 'delete-paper') {
        if (!confirm(`确定删除《${btn.dataset.title}》及其全部做题记录吗？此操作不可撤销。`)) return;
        try {
          await api(`/api/papers/${id}`, { method: 'DELETE' });
          clearPaperCheckpoints(id);
          toast('套卷已删除', 'success');
          loadDashboard();
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    $('exam-history-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="view-exam"]');
      if (btn) viewHistoricalExam(Number(btn.dataset.id));
    });

    // Import studio
    qsa('[data-import-tab]').forEach((b) => b.addEventListener('click', () => setImportTab(b.dataset.importTab)));
    bindDropzone('dropzone-pdf', 'input-pdf', (files) => {
      const pdf = files.find((f) => f.name.toLowerCase().endsWith('.pdf'));
      if (!pdf) return toast('请选择 .pdf 文件', 'error');
      state.pdfFile = pdf;
      $('pdf-file-label').textContent = `${pdf.name}（${formatBytes(pdf.size)}）`;
      $('dropzone-pdf').classList.add('has-file');
    });
    bindDropzone('dropzone-answers', 'input-answers', (files) => {
      const imgs = files.filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/i.test(f.name));
      if (!imgs.length) return toast('请选择图片文件', 'error');
      state.answerFiles = imgs;
      $('answer-files-label').textContent = imgs.length === 1 ? imgs[0].name : `已选择 ${imgs.length} 张答案图片`;
      $('dropzone-answers').classList.add('has-file');
    });

    $('btn-scan-folder').addEventListener('click', scanFolder);
    $('scan-results').addEventListener('click', (e) => {
      const pdfRow = e.target.closest('[data-scan-pdf]');
      if (pdfRow) {
        state.selectedScanPdf = pdfRow.dataset.scanPdf;
        renderScanResults();
        return;
      }
      const imgRow = e.target.closest('[data-scan-img]');
      if (imgRow) {
        const p = imgRow.dataset.scanImg;
        if (state.selectedScanImages.has(p)) state.selectedScanImages.delete(p);
        else state.selectedScanImages.add(p);
        renderScanResults();
      }
    });

    $('import-answer-mode').addEventListener('change', (e) => {
      $('import-text-wrap').hidden = e.target.value !== 'text';
    });
    $('btn-run-preview').addEventListener('click', runImportPreview);

    $('answer-check-grid').addEventListener('click', (e) => {
      const cell = e.target.closest('[data-cell-qno]');
      if (cell) openCellEditor(Number(cell.dataset.cellQno));
    });

    $('cell-letter-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cell-letter]');
      if (!btn || !state.preview) return;
      const q = state.preview.questions.find((i) => i.q_no === state.editingCellQNo);
      if (!q) return;
      const l = btn.dataset.cellLetter;
      const cur = new Set(q.answer || []);
      if (cur.has(l)) cur.delete(l);
      else cur.add(l);
      q.answer = Array.from(cur).sort();
      q.question_type = q.answer.length >= 2 ? 'multi' : 'single';
      btn.classList.toggle('is-active', cur.has(l));
      renderImportPreview();
    });
    $('btn-cell-clear').addEventListener('click', () => {
      const q = state.preview?.questions.find((i) => i.q_no === state.editingCellQNo);
      if (!q) return;
      q.answer = [];
      qsa('[data-cell-letter]').forEach((b) => b.classList.remove('is-active'));
      renderImportPreview();
    });
    $('btn-cell-done').addEventListener('click', () => closeModal('modal-cell-edit'));

    $('btn-toggle-quick-paste').addEventListener('click', () => {
      $('inline-paste-bar').hidden = !$('inline-paste-bar').hidden;
    });
    $('btn-apply-inline-paste').addEventListener('click', applyInlinePasteAnswers);

    $('btn-toggle-all-preview-q').addEventListener('click', () => {
      state.previewAllExpanded = !state.previewAllExpanded;
      qsa('#preview-question-list details').forEach((d) => (d.open = state.previewAllExpanded));
    });

    $('preview-question-list').addEventListener('input', (e) => {
      if (!state.preview) return;
      const el = e.target;
      const idx = Number(el.dataset.pqIdx);
      const q = state.preview.questions[idx];
      if (!q) return;
      if (el.dataset.pqOpt) {
        q.options[el.dataset.pqOpt] = el.value;
      } else if (el.dataset.pqField === 'answer') {
        q.answer = Array.from(new Set(el.value.toUpperCase().replace(/[^A-F]/g, '').split(''))).sort();
        if (q.answer.length >= 2) q.question_type = 'multi';
      } else if (el.dataset.pqField) {
        q[el.dataset.pqField] = el.value;
      }
      $('commit-summary-preview').textContent = (() => {
        const v = recomputePreviewValidation();
        return `共 ${v.total_questions} 题 · 已匹配答案 ${v.total_answers} 题 · 核验通过 ${v.ok_count} 题`;
      })();
    });

    $('btn-discard-preview').addEventListener('click', () => {
      state.preview = null;
      $('import-preview-area').hidden = true;
    });
    $('btn-commit-import').addEventListener('click', commitImport);

    // Study workbench
    $('btn-start-sprint').addEventListener('click', startSprint);
    $('btn-start-due-review').addEventListener('click', startDueReview);
    $('btn-start-boss-quick').addEventListener('click', startBossChallenge);
    $('btn-wb-boss').addEventListener('click', startBossChallenge);
    $('btn-challenge-back').addEventListener('click', () => switchView('dashboard'));
    $('btn-challenge-retry').addEventListener('click', () => {
      if (state.mode === 'boss') return startBossChallenge();
      if (state.mode === 'review') return startCustomPractice(state.questions, '今日待复习', 'dashboard', { mode: 'review' });
      return startSprint();
    });
    $('btn-q-guess').addEventListener('click', () => {
      if ($('btn-q-guess').hidden) return;
      state.currentGuessed = !state.currentGuessed;
      $('btn-q-guess').classList.toggle('is-active', state.currentGuessed);
      $('btn-q-guess').setAttribute('aria-pressed', String(state.currentGuessed));
    });
    $('btn-exit-study').addEventListener('click', () => {
      flushPendingNoteSave();
      switchView(state.studyReturnView || 'dashboard');
    });
    $('btn-prev-q').addEventListener('click', goPrevQuestion);
    $('btn-next-q').addEventListener('click', goNextQuestion);
    $('btn-q-flag').addEventListener('click', toggleQuestionFlag);
    $('btn-q-star').addEventListener('click', toggleQuestionStar);
    $('btn-q-edit').addEventListener('click', () => {
      const q = state.questions[state.currentIndex];
      if (q) openEditQuestionModal(q);
    });
    $('btn-q-wrongbook').addEventListener('click', toggleWrongbookStatus);
    $('btn-show-answer-img').addEventListener('click', () => {
      const q = state.questions[state.currentIndex];
      if (q?.answer_image) openLightbox(q.answer_image);
    });

    // Option click + long-press (420ms, scroll-safe) & right-click distractor elimination
    let longPressTimer = null;
    let longPressBtn = null;
    let longPressStartX = 0;
    let longPressStartY = 0;
    let suppressNextOptClick = false;

    const cancelLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (longPressBtn) {
        longPressBtn.classList.remove('is-pressing');
        longPressBtn = null;
      }
    };

    const toggleEliminateOption = (letter) => {
      if (state.mode === 'recite') return;
      const q = state.questions[state.currentIndex];
      if (!q || (state.mode !== 'exam' && state.practiceResults[q.id])) return;
      if (!state.eliminated[q.id]) state.eliminated[q.id] = new Set();
      const set = state.eliminated[q.id];
      const nowEliminated = !set.has(letter);
      if (nowEliminated) {
        set.add(letter);
        // Deselect from multi-select or exam draft if the user excludes a currently chosen option.
        if (state.mode === 'exam') {
          const cur = getExamDraftFor(q).filter((x) => x !== letter);
          setExamDraftFor(q, cur);
        } else if (state.multiSelections[q.id]?.has(letter)) {
          state.multiSelections[q.id].delete(letter);
        }
      } else {
        set.delete(letter);
      }
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(12); } catch {}
      }
      saveActiveCheckpoint();
      renderCurrentQuestion();
      renderAnswerSheet();
      toast(nowEliminated ? `已排除选项 ${letter}（长按或右键恢复）` : `已恢复选项 ${letter}`, 'info', 1400);
    };

    const optListEl = $('options-list');
    optListEl.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      const btn = e.target.closest?.('[data-opt]');
      if (!btn || btn.disabled) return;
      cancelLongPress();
      longPressBtn = btn;
      longPressStartX = e.clientX || 0;
      longPressStartY = e.clientY || 0;
      btn.classList.add('is-pressing');
      const opt = btn.dataset.opt;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (longPressBtn) {
          longPressBtn.classList.remove('is-pressing');
          longPressBtn = null;
        }
        suppressNextOptClick = true;
        toggleEliminateOption(opt);
      }, 420);
    });
    optListEl.addEventListener('pointermove', (e) => {
      if (!longPressTimer) return;
      const dx = (e.clientX || 0) - longPressStartX;
      const dy = (e.clientY || 0) - longPressStartY;
      if (dx * dx + dy * dy > 100) cancelLongPress();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) =>
      optListEl.addEventListener(ev, cancelLongPress)
    );
    optListEl.addEventListener('contextmenu', (e) => {
      const btn = e.target.closest?.('[data-opt]');
      if (!btn || btn.disabled) return;
      e.preventDefault();
      cancelLongPress();
      toggleEliminateOption(btn.dataset.opt);
    });
    optListEl.addEventListener('click', (e) => {
      if (suppressNextOptClick) {
        suppressNextOptClick = false;
        e.preventDefault();
        return;
      }
      const btn = e.target.closest('[data-opt]');
      if (!btn || btn.disabled) return;
      handleOptionClick(btn.dataset.opt);
    });
    $('btn-multi-submit').addEventListener('click', () => {
      const q = state.questions[state.currentIndex];
      const sel = q ? Array.from(state.multiSelections[q.id] || []).sort() : [];
      if (q && sel.length) submitPracticeAnswer(q, sel);
    });

    $('btn-ai-explain').addEventListener('click', () => {
      const q = state.questions[state.currentIndex];
      generateAiExplanation(!!q?.ai_explanation);
    });
    $('btn-ai-regenerate').addEventListener('click', () => generateAiExplanation(true));
    $('btn-ai-to-note').addEventListener('click', () => {
      const q = state.questions[state.currentIndex];
      if (!q?.ai_explanation) return;
      const cur = $('q-note-input').value.trim();
      $('q-note-input').value = cur ? `${cur}\n\n${q.ai_explanation}` : q.ai_explanation;
      scheduleSaveNote();
      toast('已追加到个人笔记', 'success');
    });
    $('q-note-input').addEventListener('input', scheduleSaveNote);

    $('sheet-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-jump-idx]');
      if (!btn) return;
      flushPendingNoteSave();
      state.currentIndex = Number(btn.dataset.jumpIdx);
      saveActiveCheckpoint();
      renderCurrentQuestion();
      renderAnswerSheet();
      closeSheetDrawer();
    });
    $('btn-open-sheet').addEventListener('click', openSheetDrawer);
    $('btn-close-sheet').addEventListener('click', closeSheetDrawer);
    $('sheet-backdrop').addEventListener('click', closeSheetDrawer);
    $('chk-flagged-only').addEventListener('change', (e) => {
      state.examFlagFilter = e.target.checked;
      renderAnswerSheet();
    });

    $('btn-confirm-start-exam').addEventListener('click', confirmStartExam);
    $('btn-submit-exam').addEventListener('click', confirmSubmitExam);
    $('btn-submit-exam-rail').addEventListener('click', confirmSubmitExam);

    // Batch AI modal (local mode)
    $('batch-ai-scope').addEventListener('change', updateBatchAiDesc);
    $('btn-batch-ai-start').addEventListener('click', runBatchAiModal);
    $('btn-batch-ai-cancel').addEventListener('click', () => {
      state.batchAiStopRequested = true;
      $('batch-ai-status-text').textContent = '正在停止...';
    });
    ['btn-batch-ai-close', 'btn-batch-ai-x'].forEach((id) =>
      $(id).addEventListener('click', () => {
        if (state.batchAiRunning) state.batchAiStopRequested = true;
        loadDashboard();
      })
    );

    // Exam Report
    $('btn-report-back').addEventListener('click', () => switchView('dashboard'));
    $('btn-report-retry-wrong').addEventListener('click', () => {
      const wrongQs = (state.examReport?.items || []).filter((i) => !i.is_correct).map((i) => i.question);
      startCustomPractice(wrongQs, `${state.studyTitle} · 模考错题`);
    });
    $('btn-report-batch-ai').addEventListener('click', batchGenerateWrongAi);
    qsa('[data-report-filter]').forEach((b) =>
      b.addEventListener('click', () => {
        state.examReportFilter = b.dataset.reportFilter;
        renderReportItems();
      })
    );
    $('report-items').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-review-q]');
      if (!btn || !state.examReport) return;
      const qid = Number(btn.dataset.reviewQ);
      const items = state.examReport.items || [];
      const qsList = items.map((i) => i.question);
      const idx = qsList.findIndex((q) => q.id === qid);
      state.mode = 'practice';
      state.questions = qsList;
      state.currentIndex = Math.max(0, idx);
      state.practiceResults = {};
      state.sessionFlagged = new Set();
      items.forEach((it) => {
        state.practiceResults[it.question.id] = {
          selected: it.selected?.length ? it.selected : ['未答'],
          is_correct: it.is_correct,
          correct_answer: it.correct_answer || it.question.answer || [],
        };
      });
      enterWorkbenchUI();
    });

    // Edit Question modal
    $('edit-q-answer-toggles').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-edit-ans]');
      if (!btn || !state.editingQuestionDraft) return;
      const l = btn.dataset.editAns;
      const cur = new Set(state.editingQuestionDraft.answer);
      if (cur.has(l)) cur.delete(l);
      else cur.add(l);
      state.editingQuestionDraft.answer = Array.from(cur).sort();
      if (state.editingQuestionDraft.answer.length >= 2) {
        $('edit-q-type').value = 'multi';
      }
      renderEditAnswerToggles();
    });
    $('edit-fig-upload').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) uploadQuestionFigure(f);
      e.target.value = '';
    });
    $('edit-fig-list').addEventListener('click', (e) => {
      const del = e.target.closest('[data-del-fig]');
      if (del) deleteQuestionFigure(del.dataset.delFig);
    });
    $('btn-save-edit-q').addEventListener('click', saveEditQuestion);

    // Wrongbook
    qsa('[data-wb-tab]').forEach((b) =>
      b.addEventListener('click', () => {
        state.wbTab = b.dataset.wbTab;
        qsa('[data-wb-tab]').forEach((x) => x.classList.toggle('is-active', x.dataset.wbTab === state.wbTab));
        loadWrongbook();
      })
    );
    $('wb-paper-filter').addEventListener('change', loadWrongbook);
    $('btn-wb-sort').addEventListener('click', () => {
      state.wbSort = state.wbSort === 'wrong_asc' ? 'wrong_desc' : 'wrong_asc';
      updateWrongbookSortBtn();
      loadWrongbook();
    });
    let searchTimer = null;
    $('wb-search-input').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadWrongbook, 260);
    });
    $('btn-resume-continue').addEventListener('click', () => {
      const pending = state.pendingResume;
      state.pendingResume = null;
      closeModal('modal-resume-mode');
      pending?.onContinue?.();
    });
    $('btn-resume-restart').addEventListener('click', () => {
      const pending = state.pendingResume;
      state.pendingResume = null;
      closeModal('modal-resume-mode');
      pending?.onRestart?.();
    });

    $('btn-practice-filtered').addEventListener('click', () => {
      const label = state.wbTab === 'wrong' ? '错题本专项练习' : state.wbTab === 'starred' ? '收藏夹专项练习' : '筛选结果练习';
      const key = `wrongbook:${state.wbTab}:${$('wb-paper-filter').value || 'all'}`;
      const cp = getCheckpoint(key);
      if (cp) {
        promptResumeOrStart({
          key,
          title: cp.title || label,
          modeLabel: label,
          onContinue: () => startCustomPractice(state.wbItems, label, 'wrongbook', { checkpointKey: key, resumeCheckpoint: cp }),
          onRestart: () => {
            clearCheckpoint(key);
            startCustomPractice(state.wbItems, label, 'wrongbook', { checkpointKey: key });
          },
        });
        return;
      }
      startCustomPractice(state.wbItems, label, 'wrongbook', { checkpointKey: key });
    });
    $('wb-list').addEventListener('click', async (e) => {
      const noteBtn = e.target.closest('[data-wb-note]');
      if (noteBtn) {
        const qid = Number(noteBtn.dataset.wbNote);
        const idx = state.wbItems.findIndex((x) => x.id === qid);
        const label = state.wbTab === 'wrong' ? '错题本' : state.wbTab === 'starred' ? '收藏夹' : '题库';
        startReciteQuestions(state.wbItems, `${label} · 记笔记`, {
          startIndex: Math.max(0, idx),
          focusNote: true,
          returnView: 'wrongbook',
          modeLabel: '错题记笔记 · 显示答案与解析',
        });
        return;
      }
      const openBtn = e.target.closest('[data-wb-open]');
      if (openBtn) {
        const qid = Number(openBtn.dataset.wbOpen);
        const idx = state.wbItems.findIndex((x) => x.id === qid);
        startCustomPractice(state.wbItems, state.wbTab === 'wrong' ? '错题本专项练习' : '收藏夹复习');
        if (idx >= 0) {
          state.currentIndex = idx;
          renderCurrentQuestion();
          renderAnswerSheet();
        }
        return;
      }
      const masterBtn = e.target.closest('[data-wb-master]');
      if (masterBtn) {
        const qid = Number(masterBtn.dataset.wbMaster);
        try {
          await api(`/api/questions/${qid}`, { method: 'PATCH', body: { in_wrongbook: false } });
          toast('已标记掌握并移出错题本', 'success');
          loadWrongbook();
          loadDashboard();
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    // Notes module
    qsa('[data-notes-tab]').forEach((b) =>
      b.addEventListener('click', () => {
        state.notesTab = b.dataset.notesTab;
        renderNotesView();
      })
    );
    $('notes-paper-filter').addEventListener('change', loadNotes);
    let notesSearchTimer = null;
    $('notes-search-input').addEventListener('input', () => {
      clearTimeout(notesSearchTimer);
      notesSearchTimer = setTimeout(loadNotes, 260);
    });
    $('btn-new-free-note').addEventListener('click', () => openFreeNoteModal(null));
    $('btn-notes-empty-create').addEventListener('click', () => openFreeNoteModal(null));
    $('notes-question-list').addEventListener('click', (e) => {
      const card = e.target.closest('[data-open-q-note]');
      if (card) openQuestionNoteDetail(Number(card.dataset.openQNote));
    });
    $('notes-free-list').addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-del-free-note]');
      if (delBtn) {
        e.stopPropagation?.();
        deleteFreeNote(Number(delBtn.dataset.delFreeNote));
        return;
      }
      const editCard = e.target.closest('[data-edit-free-note]');
      if (editCard) openFreeNoteModal(Number(editCard.dataset.editFreeNote));
    });
    $('btn-save-q-note-detail').addEventListener('click', saveQuestionNoteDetail);
    $('btn-q-note-open-recite').addEventListener('click', async () => {
      const q = state.activeQNoteDetail;
      if (!q) return;
      const note = $('q-note-detail-input').value;
      if (note !== (q.user_note || '')) {
        try {
          await api(`/api/questions/${q.id}`, { method: 'PATCH', body: { user_note: note } });
          q.user_note = note;
        } catch (e) {
          return toast(`保存失败：${e.message}`, 'error');
        }
      }
      const idx = state.questionNotes.findIndex((x) => x.id === q.id);
      closeModal('modal-q-note-detail');
      startReciteQuestions(state.questionNotes, '题目笔记', {
        startIndex: Math.max(0, idx),
        focusNote: true,
        returnView: 'notes',
        modeLabel: '题目笔记 · 背题查看',
      });
    });
    $('btn-save-free-note').addEventListener('click', saveFreeNote);
    $('btn-delete-free-note').addEventListener('click', () => deleteFreeNote(state.editingFreeNoteId));

    // Keyboard shortcuts in study mode
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (state.view !== 'study' || !$('exam-report').hidden || state.challengeReport) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (qsa('.modal-backdrop').some((m) => !m.hidden) || !$('lightbox').hidden) {
        if (e.key === 'Escape') {
          qsa('.modal-backdrop').forEach((m) => {
            if (m.id === 'modal-user' && IS_STATIC && !isStaticAuthenticated()) return;
            m.hidden = true;
          });
          closeLightbox();
        }
        return;
      }

      const key = e.key.toUpperCase();
      if (LETTERS.includes(key)) {
        if (state.mode === 'recite') return;
        const q = state.questions[state.currentIndex];
        if (q?.options?.[key]) {
          e.preventDefault();
          handleOptionClick(key);
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrevQuestion();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNextQuestion();
      } else if (e.key === 'Enter') {
        const q = state.questions[state.currentIndex];
        if (q && state.mode !== 'exam' && state.mode !== 'recite' && !state.practiceResults[q.id] && (q.question_type === 'multi' || q.answer?.length >= 2)) {
          const sel = Array.from(state.multiSelections[q.id] || []).sort();
          if (sel.length) submitPracticeAnswer(q, sel);
        }
      } else if (key === 'S') {
        toggleQuestionStar();
      } else if (key === 'F') {
        toggleQuestionFlag();
      } else if (key === 'E' && state.mode !== 'exam' && !IS_STATIC) {
        const q = state.questions[state.currentIndex];
        if (q && (state.mode === 'recite' || state.practiceResults[q.id])) generateAiExplanation(false);
      }
    });
  }

  // ==================== Init ====================
  async function init() {
    if (IS_STATIC) {
      initStaticUser();
      qsa('[data-view="import"], #btn-go-import, #btn-empty-import').forEach((el) => {
        el.hidden = true;
      });
    }
    $('ai-preset-select').value = getDefaultAiPresetKey();
    renderBuildVersion();
    updateWrongbookSortBtn();
    bindEvents();
    const persistStudyOnLeave = () => {
      flushPendingNoteSave();
      saveActiveCheckpoint();
      if (state.view === 'study' && state.mode === 'exam' && !state.examReport) syncExamDraft();
    };
    window.addEventListener('pagehide', persistStudyOnLeave);
    window.addEventListener('beforeunload', persistStudyOnLeave);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') persistStudyOnLeave();
    });
    loadHealth();
    if (!IS_STATIC || isStaticAuthenticated()) {
      loadDashboard();
    } else {
      resetLoggedOutDashboard();
    }
    if (IS_STATIC) {
      const maybeAutoPull = () => {
        if (!isStaticAuthenticated() || cloudPushTimer || syncQueues.has(state.userId)) return;
        if (state.view === 'study' && state.mode === 'exam' && !state.examReport && !readUserStore()._pending) return;
        syncCurrentUser();
      };
      const flush = () => {
        if (cloudPushTimer) syncCurrentUser();
      };
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') maybeAutoPull();
        else flush();
      });
      window.addEventListener('focus', maybeAutoPull);
      window.addEventListener('online', maybeAutoPull);
      window.addEventListener('pageshow', maybeAutoPull);
      window.addEventListener('pagehide', flush);
      setInterval(() => {
        if (document.visibilityState === 'visible') maybeAutoPull();
      }, 30000);
      if (isStaticAuthenticated()) {
        await syncCurrentUser();
      } else {
        openUserModal({ forceGate: true });
        await loadCloudConfig();
      }
    }
  }

  init();
})();
