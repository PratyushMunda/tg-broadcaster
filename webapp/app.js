(() => {
  'use strict';

  const tg = window.Telegram?.WebApp;

  // ───────────────────────────────────────────────────────────────────────
  // Backend wiring — point this at your deployed API once it exists.
  // Every call below POSTs JSON and includes `initData`, the signed string
  // Telegram gives Mini Apps (Telegram.WebApp.initData). The backend MUST
  // validate it (HMAC-SHA256 over the data-check-string, keyed with
  // SHA256(BOT_TOKEN)) before trusting the request — see
  // https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
  // Without that check, anyone could call these endpoints and add userbots
  // to *your* store using *their* phone numbers.
  //
  // Expected endpoints (JSON; non-2xx => { error: string }):
  //   POST {API_BASE_URL}/start
  //     body  -> { initData, apiId, apiHash, phone }
  //     reply -> { sessionId }                          (login code now sent)
  //   POST {API_BASE_URL}/resend
  //     body  -> { initData, sessionId }
  //     reply -> { sessionId }                          (may be a fresh id — adopt it)
  //   POST {API_BASE_URL}/code
  //     body  -> { initData, sessionId, code }
  //     reply -> { status: 'connected', label } | { status: 'need_2fa' }
  //   POST {API_BASE_URL}/2fa
  //     body  -> { initData, sessionId, password }
  //     reply -> { status: 'connected', label }
  //   POST {API_BASE_URL}/session
  //     body  -> { initData, apiId, apiHash, session }
  //     reply -> { status: 'connected', label }
  // ───────────────────────────────────────────────────────────────────────
  const API_BASE_URL = 'https://letting-inn-alien-formats.trycloudflare.com/api/userbot';

  const state = {
    apiId: '',
    apiHash: '',
    phone: '',
    sessionId: null,
    mode: 'phone', // 'phone' | 'session'
  };

  // Navigation stack — lets the conditional 2FA step slot in naturally and
  // gives the Telegram BackButton something sensible to pop.
  const stack = ['credentials'];
  const DOT_ORDER = ['credentials', 'connect', 'code', 'success'];

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const steps = {};
  $$('.step').forEach((el) => { steps[el.dataset.step] = el; });
  const dots = {};
  $$('#progress .dot').forEach((el) => { dots[el.dataset.step] = el; });
  const errors = {};
  $$('.error').forEach((el) => { errors[el.dataset.error] = el; });

  const inputs = {
    apiId: $('#apiId'),
    apiHash: $('#apiHash'),
    phone: $('#phone'),
    session: $('#session'),
    code: $('#code'),
    twoFa: $('#twoFa'),
  };

  const banner = $('#banner');

  function showError(name, message) {
    const el = errors[name];
    if (el) el.textContent = message || '';
  }

  function showBanner(message, kind = 'error') {
    banner.textContent = message;
    banner.className = `banner show ${kind}`;
    clearTimeout(showBanner._t);
    showBanner._t = setTimeout(() => { banner.className = 'banner'; }, 3500);
  }

  function haptic(type) {
    if (!tg?.HapticFeedback) return;
    if (type === 'error' || type === 'success') tg.HapticFeedback.notificationOccurred(type);
    else tg.HapticFeedback.impactOccurred('light');
  }

  function setLoading(isLoading) {
    if (!tg?.MainButton) return;
    if (isLoading) {
      tg.MainButton.showProgress(false);
      tg.MainButton.disable();
    } else {
      tg.MainButton.hideProgress();
      tg.MainButton.enable();
    }
  }

  // ── Navigation ─────────────────────────────────────────────────────────
  const MAIN_BUTTON_LABEL = {
    credentials: 'Continue',
    connect: 'Connect',
    code: 'Verify',
    twofa: 'Confirm',
    success: 'Done',
  };

  function render() {
    const current = stack[stack.length - 1];

    Object.entries(steps).forEach(([name, el]) => {
      el.classList.toggle('active', name === current);
    });

    const dotIndex = DOT_ORDER.indexOf(current === 'twofa' ? 'code' : current);
    Object.entries(dots).forEach(([name, el]) => {
      const i = DOT_ORDER.indexOf(name);
      el.classList.toggle('active', i === dotIndex);
      el.classList.toggle('done', i > -1 && i < dotIndex);
    });

    if (tg?.BackButton) {
      if (stack.length > 1) tg.BackButton.show(); else tg.BackButton.hide();
    }
    if (tg?.MainButton) {
      tg.MainButton.setText(MAIN_BUTTON_LABEL[current] || 'Continue');
      tg.MainButton.show();
    }
    setLoading(false);
  }

  function goTo(name) {
    stack.push(name);
    render();
  }

  function goBack() {
    if (stack.length <= 1) return;
    stack.pop();
    render();
  }

  function resetFlow() {
    stack.length = 0;
    stack.push('credentials');
    state.sessionId = null;
    state.phone = '';
    inputs.code.value = '';
    inputs.twoFa.value = '';
    inputs.session.value = '';
    inputs.phone.value = '';
    render();
  }

  function handleMainButton() {
    const current = stack[stack.length - 1];
    if (current === 'credentials') return submitCredentials();
    if (current === 'connect') return submitConnect();
    if (current === 'code') return submitCode();
    if (current === 'twofa') return submitTwoFa();
    if (current === 'success') return tg?.close ? tg.close() : resetFlow();
  }

  // ── API helper ─────────────────────────────────────────────────────────
  async function api(path, body) {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: tg?.initData || '', ...body }),
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty/non-JSON body */ }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // ── Step handlers ──────────────────────────────────────────────────────
  function submitCredentials() {
    showError('credentials', '');
    const apiId = inputs.apiId.value.trim();
    const apiHash = inputs.apiHash.value.trim();

    if (!apiId || !/^\d+$/.test(apiId)) {
      haptic('error');
      return showError('credentials', 'API ID must be a number.');
    }
    if (!apiHash || apiHash.length < 10) {
      haptic('error');
      return showError('credentials', 'Enter a valid API Hash.');
    }

    state.apiId = Number(apiId);
    state.apiHash = apiHash;
    haptic();
    goTo('connect');
  }

  async function submitConnect() {
    showError('connect', '');

    if (state.mode === 'session') {
      const session = inputs.session.value.trim();
      if (session.length < 50) {
        haptic('error');
        return showError('connect', "That doesn't look like a full session string.");
      }
      setLoading(true);
      try {
        const data = await api('/session', {
          apiId: state.apiId,
          apiHash: state.apiHash,
          session,
        });
        finishSuccess(data.label);
      } catch (err) {
        haptic('error');
        showError('connect', err.message);
      } finally {
        setLoading(false);
      }
      return;
    }

    const phone = inputs.phone.value.trim();
    if (!/^\+\d{6,15}$/.test(phone)) {
      haptic('error');
      return showError('connect', 'Enter a phone number in international format, e.g. +923001234567.');
    }

    state.phone = phone;
    setLoading(true);
    try {
      const data = await api('/start', {
        apiId: state.apiId,
        apiHash: state.apiHash,
        phone,
      });
      state.sessionId = data.sessionId;
      $('#codePhone').textContent = phone;
      haptic('success');
      goTo('code');
    } catch (err) {
      haptic('error');
      showError('connect', err.message);
    } finally {
      setLoading(false);
    }
  }

  async function submitCode() {
    showError('code', '');
    const code = inputs.code.value.trim();
    if (!/^\d{4,7}$/.test(code)) {
      haptic('error');
      return showError('code', 'Enter the numeric code Telegram sent you.');
    }

    setLoading(true);
    try {
      const data = await api('/code', { sessionId: state.sessionId, code });
      if (data.status === 'need_2fa') {
        haptic();
        goTo('twofa');
      } else {
        finishSuccess(data.label);
      }
    } catch (err) {
      haptic('error');
      showError('code', err.message);
    } finally {
      setLoading(false);
    }
  }

  async function submitTwoFa() {
    showError('twofa', '');
    const password = inputs.twoFa.value;
    if (!password) {
      haptic('error');
      return showError('twofa', 'Enter your Two-Factor password.');
    }

    setLoading(true);
    try {
      const data = await api('/2fa', { sessionId: state.sessionId, password });
      finishSuccess(data.label);
    } catch (err) {
      haptic('error');
      showError('twofa', err.message);
    } finally {
      setLoading(false);
    }
  }

  async function resendCode() {
    if (!state.sessionId) return;
    try {
      const data = await api('/resend', { sessionId: state.sessionId });
      if (data.sessionId) state.sessionId = data.sessionId;
      showBanner('Code resent.', 'success');
      haptic('success');
    } catch (err) {
      showBanner(err.message, 'error');
      haptic('error');
    }
  }

  function finishSuccess(label) {
    $('#successDetail').textContent = label
      ? `${label} is now connected and ready to broadcast.`
      : 'The account is now connected and ready to broadcast.';
    haptic('success');
    stack.length = 0;
    stack.push('success');
    render();
  }

  // ── Wiring ─────────────────────────────────────────────────────────────
  function bindEvents() {
    $$('#connectMode .segment').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.classList.contains('active')) return;
        state.mode = btn.dataset.mode;
        $$('#connectMode .segment').forEach((b) => b.classList.toggle('active', b === btn));
        $$('[data-mode-panel]').forEach((panel) => {
          panel.classList.toggle('hidden', panel.dataset.modePanel !== state.mode);
        });
        showError('connect', '');
        haptic();
      });
    });

    $('#resendCode').addEventListener('click', resendCode);
    $('#addAnother').addEventListener('click', resetFlow);

    inputs.apiId.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitCredentials(); });
    inputs.apiHash.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitCredentials(); });
    inputs.phone.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitConnect(); });
    inputs.code.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitCode(); });
    inputs.twoFa.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitTwoFa(); });
  }

  function applyViewportHeight() {
    if (!tg) return;
    document.documentElement.style.setProperty('--tg-viewport-height', `${tg.viewportHeight}px`);
  }

  function init() {
    if (tg) {
      tg.ready();
      tg.expand();
      tg.MainButton.onClick(handleMainButton);
      tg.BackButton.onClick(goBack);
      applyViewportHeight();
      tg.onEvent('viewportChanged', applyViewportHeight);
    }
    bindEvents();
    render();
  }

  init();
})();
