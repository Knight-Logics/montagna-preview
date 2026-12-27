'use strict';
/**
 * Staged post-checkout confirmation & lost-link recovery controller for /audiobooks/<slug>/.
 *
 * Security & Privacy Guarantees:
 * - Fail-closed in staging: when `data-api-base` is empty (default before Gate 5 approval),
 *   ZERO network requests are issued and an honest staged preview confirmation is rendered.
 * - Strictly non-PII: only polls `GET /api/checkout/status?session_id=...` for sanitized
 *   boolean/enum fulfillment states and public episode titles. Never handles or expects
 *   grantToken, buyer email, or billing PII in status responses.
 * - URL hygiene: copies valid `session_id` to tab-scoped `sessionStorage` and scrubs
 *   `session_id` from the browser URL via `history.replaceState` so it never leaks in
 *   outbound `Referer` headers while still surviving a same-tab refresh.
 * - Safe DOM rendering: builds all dynamic nodes with `createElement` + `textContent`
 *   (zero `innerHTML` with untrusted API values).
 */
(function (globalObj) {
  const SESSION_ID_RE = /^cs_(?:test|live)_[a-zA-Z0-9_]{8,128}$/;
  const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}$/;
  const ALLOWED_API_HOSTS = new Set([
    'audio.stephenfmontagnabooks.com',
    'stephenfmontagnabooks.com',
    'www.stephenfmontagnabooks.com',
  ]);
  const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
  const STORAGE_KEY = 'sfm_ab_checkout_session_v1';
  const STORAGE_TTL_MS = 30 * 60 * 1000;
  const MAX_POLL_ATTEMPTS = 24;
  const DEFAULT_POLL_MS = 2500;
  const DEFAULT_PLAYER_URL = 'https://audio.stephenfmontagnabooks.com';
  const DEFAULT_SUPPORT_EMAIL = 'contact@stephenfmontagnabooks.com';

  function isValidCheckoutSessionId(value) {
    return typeof value === 'string' && SESSION_ID_RE.test(value.trim());
  }

  function isValidEmail(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= 254 && !/[\r\n\0]/.test(trimmed) && EMAIL_RE.test(trimmed);
  }

  function resolveCheckoutApiBase(rawBase, { pageHostname = '' } = {}) {
    if (typeof rawBase !== 'string') return '';
    const trimmed = rawBase.trim();
    if (!trimmed) return '';
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return '';
    }
    const host = parsed.hostname.toLowerCase();
    const isLocalPage = LOCAL_HOSTS.has(String(pageHostname || '').toLowerCase());
    if (parsed.protocol === 'https:' && ALLOWED_API_HOSTS.has(host)) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    }
    if (isLocalPage && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOCAL_HOSTS.has(host)) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    }
    return '';
  }

  function resolveSafePlayerUrl(rawUrl) {
    if (typeof rawUrl === 'string' && rawUrl.trim()) {
      try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol === 'https:' && ALLOWED_API_HOSTS.has(parsed.hostname.toLowerCase())) {
          return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/`;
        }
      } catch {
        // Fall through to default player URL.
      }
    }
    return `${DEFAULT_PLAYER_URL}/`;
  }

  function readStoredSession(storage, slug, nowMs) {
    if (!storage) return null;
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        parsed.slug !== slug ||
        !isValidCheckoutSessionId(parsed.sessionId) ||
        typeof parsed.storedAt !== 'number' ||
        nowMs - parsed.storedAt > STORAGE_TTL_MS
      ) {
        storage.removeItem(STORAGE_KEY);
        return null;
      }
      return parsed.sessionId.trim();
    } catch {
      return null;
    }
  }

  function writeStoredSession(storage, slug, sessionId, nowMs) {
    if (!storage || !isValidCheckoutSessionId(sessionId)) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify({ slug, sessionId: sessionId.trim(), storedAt: nowMs }));
    } catch {
      // Ignore restricted browser storage errors.
    }
  }

  function clearStoredSession(storage) {
    if (!storage) return;
    try {
      storage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore restricted browser storage errors.
    }
  }

  function parseCheckoutReturnIntent({
    search = '',
    hash = '',
    slug = 'birth-of-wind',
    storage = null,
    nowMs = Date.now(),
  } = {}) {
    const params = new URLSearchParams(search || '');
    const checkout = (params.get('checkout') || '').trim().toLowerCase();
    const rawSessionId = (params.get('session_id') || '').trim();
    const recoverFlag = (params.get('recover') || '').trim().toLowerCase();
    const cleanHash = String(hash || '').trim().toLowerCase();

    if (checkout === 'success') {
      if (rawSessionId) {
        if (isValidCheckoutSessionId(rawSessionId)) {
          writeStoredSession(storage, slug, rawSessionId, nowMs);
          return { mode: 'success', sessionId: rawSessionId, scrubSessionId: true };
        }
        return { mode: 'invalid_session', sessionId: null, scrubSessionId: true };
      }
      const stored = readStoredSession(storage, slug, nowMs);
      if (stored) {
        return { mode: 'success', sessionId: stored, scrubSessionId: false };
      }
      return { mode: 'invalid_session', sessionId: null, scrubSessionId: false };
    }

    if (checkout === 'cancelled' || checkout === 'canceled') {
      clearStoredSession(storage);
      return { mode: 'cancelled', sessionId: null, scrubSessionId: false };
    }

    if (recoverFlag === '1' || recoverFlag === 'true' || cleanHash === '#recover-access' || cleanHash === '#resend') {
      return { mode: 'recover', sessionId: null, scrubSessionId: false };
    }

    return { mode: 'idle', sessionId: null, scrubSessionId: false };
  }

  function describeCheckoutStatus(data, options = {}) {
    const supportEmail = (data && data.supportEmail) || options.supportEmail || DEFAULT_SUPPORT_EMAIL;
    const playerUrl = resolveSafePlayerUrl((data && data.playerUrl) || options.playerUrl);
    const maxDevices = (data && Number(data.maxDevices)) || 2;
    const episodes = Array.isArray(data && data.episodes) ? data.episodes : [];
    const pollExhausted = Boolean(options.pollExhausted);

    if (options.stagedOffline) {
      return {
        tone: 'neutral',
        badge: 'STAGED STOREFRONT PREVIEW',
        title: 'Direct audiobook checkout is staged locally.',
        lead: 'No live payment was processed and no external status server was contacted. Once Gate 5 activates direct streaming, returning buyers will see real-time non-PII confirmation and instant lost-link recovery here.',
        detail: `Every direct purchase includes encrypted AES-128 browser streaming on up to ${maxDevices} personal devices (zero raw MP3 downloads) and full APA AI Voice production disclosure. Questions? Write to ${supportEmail}.`,
        episodes: [],
        showResend: true,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    if (options.cancelled) {
      return {
        tone: 'neutral',
        badge: 'CHECKOUT CANCELLED',
        title: 'Nothing was charged.',
        lead: 'Your checkout was cancelled before payment completed. You can listen to all five free episode samples below whenever you are ready.',
        detail: `Need help choosing an edition or prefer the official IngramSpark paperback or hardback? Write to ${supportEmail}.`,
        episodes: [],
        showResend: false,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    if (options.recoverOnly) {
      return {
        tone: 'neutral',
        badge: 'LOST LISTEN LINK RECOVERY',
        title: 'Request a fresh personal listen link.',
        lead: 'Enter the email address used at checkout and we will send a fresh personal streaming link for any active Birth of Wind audiobook purchase.',
        detail: `Your current link stays active until you open the new recovery link. Your license covers encrypted browser streaming on up to ${maxDevices} personal devices (zero raw MP3 downloads).`,
        episodes: [],
        showResend: true,
        openResend: true,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    if (options.invalidSession) {
      return {
        tone: 'warning',
        badge: 'CHECKOUT REFERENCE MISSING',
        title: 'We could not verify that checkout reference.',
        lead: 'If you just completed a purchase, check your email inbox (and spam folder) for your personal Birth of Wind listen link, or request a fresh recovery link below.',
        detail: `For security, status checks require a valid Stripe checkout session reference and never expose your private link in the browser URL. Need help? Email ${supportEmail}.`,
        episodes: [],
        showResend: true,
        openResend: true,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    if (options.rateLimited) {
      return {
        tone: 'warning',
        badge: 'PLEASE WAIT A MOMENT',
        title: 'Too many status checks from this connection.',
        lead: 'Wait a minute and click Check Status Again below, or check your inbox for your personal Birth of Wind listen link.',
        detail: `If you already completed checkout and did not receive an email, you can request a fresh link below or write to ${supportEmail}.`,
        episodes: [],
        showResend: true,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: true,
        playerUrl,
        supportEmail,
      };
    }

    if (options.networkError) {
      return {
        tone: 'warning',
        badge: 'STATUS CHECK INTERRUPTED',
        title: 'We could not reach the order status service right now.',
        lead: 'If your payment completed at Stripe, your personal listen link is still dispatched automatically by email. Try checking again in a moment.',
        detail: `Check your inbox and spam folder, or email ${supportEmail} if your link does not arrive within a few minutes.`,
        episodes: [],
        showResend: true,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: true,
        playerUrl,
        supportEmail,
      };
    }

    const state = data && data.state;
    const emailStatus = data && data.emailStatus;
    const upgraded = Boolean(data && data.upgraded);

    if (state === 'fulfilled') {
      if (data.emailSent && emailStatus === 'sent') {
        return {
          tone: 'success',
          badge: upgraded ? 'UPGRADE COMPLETE · EMAIL SENT' : 'PAYMENT CONFIRMED · LINK EMAILED',
          title: upgraded
            ? 'Your Complete 5-Episode Bundle is unlocked.'
            : 'Your Birth of Wind audiobook is ready.',
          lead: upgraded
            ? `All five episodes are now unlocked on your existing personal listen link and authorized devices, and we emailed a confirmation to the address used at checkout.`
            : `We emailed your personal encrypted listen link to the email address used at checkout. Open that link from your inbox to stream in your browser on up to ${maxDevices} personal devices.`,
          detail: `No raw MP3 downloads are provided. Check your spam or promotions folder if the message takes a minute to arrive, or request a fresh link below.`,
          episodes,
          showResend: true,
          openResend: false,
          showPlayerLink: true,
          showRetryCheck: false,
          playerUrl,
          supportEmail,
        };
      }

      if (emailStatus === 'pending' || emailStatus === 'pending_retry') {
        return {
          tone: 'pending',
          badge: 'PAYMENT CONFIRMED · SENDING LINK',
          title: pollExhausted
            ? 'Payment confirmed — email delivery is taking a moment.'
            : 'Payment confirmed — sending your personal listen link…',
          lead: 'Your episodes are unlocked and our mail system is finalizing delivery of your personal encrypted listen link.',
          detail: pollExhausted
            ? `Click Check Status Again in a moment, check your spam folder, or request a fresh recovery link below. Support: ${supportEmail}.`
            : `Keep this tab open for a few seconds while delivery completes. Your license covers encrypted browser streaming on up to ${maxDevices} personal devices.`,
          episodes,
          showResend: true,
          openResend: pollExhausted,
          showPlayerLink: false,
          showRetryCheck: pollExhausted,
          playerUrl,
          supportEmail,
        };
      }

      if (emailStatus === 'dry_run') {
        return {
          tone: 'success',
          badge: 'STAGED DRY-RUN · FULFILLED',
          title: upgraded
            ? 'Staged upgrade fulfilled (dry-run email mode).'
            : 'Staged order fulfilled (dry-run email mode).',
          lead: `Your episodes are unlocked in local staging and the magic-link email passed dry-run verification without sending a live message.`,
          detail: `Streaming covers up to ${maxDevices} personal devices with AES-128 HLS and zero raw MP3 downloads. Live inbox delivery activates after Gate 6 DNS sign-off.`,
          episodes,
          showResend: true,
          openResend: false,
          showPlayerLink: false,
          showRetryCheck: false,
          playerUrl,
          supportEmail,
        };
      }

      if (emailStatus === 'staged_disabled') {
        return {
          tone: 'neutral',
          badge: 'STAGED MODE · EMAIL HELD',
          title: 'Order recorded while live email delivery is staged.',
          lead: `Your audiobook episodes are recorded on this staged session, while live magic-link emails remain held pending Gate 6 DNS approval.`,
          detail: `Need assistance with a staged test order? Write to ${supportEmail}.`,
          episodes,
          showResend: true,
          openResend: false,
          showPlayerLink: false,
          showRetryCheck: false,
          playerUrl,
          supportEmail,
        };
      }

      return {
        tone: 'warning',
        badge: 'PAYMENT CONFIRMED · ACTION NEEDED',
        title: 'Your episodes are unlocked, but no email was attached.',
        lead: `We could not send your personal listen link automatically because no recipient email was attached to the checkout session.`,
        detail: `Request a fresh link below or write to ${supportEmail} with your Stripe receipt so we can restore access right away.`,
        episodes,
        showResend: true,
        openResend: true,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    if (state === 'awaiting_payment') {
      return {
        tone: 'pending',
        badge: 'PAYMENT PROCESSING',
        title: 'Your payment is clearing.',
        lead: 'Your checkout session was received and is waiting for payment confirmation from your bank or card issuer.',
        detail: `As soon as payment clears, your episodes will unlock automatically and your personal listen link will be emailed to you. Questions? Contact ${supportEmail}.`,
        episodes: [],
        showResend: true,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: true,
        playerUrl,
        supportEmail,
      };
    }

    if (state === 'revoked') {
      return {
        tone: 'error',
        badge: 'ORDER INACTIVE',
        title: 'This order is no longer active.',
        lead: 'This checkout session was refunded or cancelled, so streaming access for this order has been disabled.',
        detail: `If you believe this is an error, please email ${supportEmail}.`,
        episodes: [],
        showResend: false,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    if (state === 'expired') {
      return {
        tone: 'neutral',
        badge: 'SESSION EXPIRED',
        title: 'This checkout session expired before payment completed.',
        lead: 'No charge was completed. You can preview all five free episode samples below whenever you are ready.',
        detail: `Questions about the audiobook edition? Write to ${supportEmail}.`,
        episodes: [],
        showResend: false,
        openResend: false,
        showPlayerLink: false,
        showRetryCheck: false,
        playerUrl,
        supportEmail,
      };
    }

    return {
      tone: 'pending',
      badge: pollExhausted ? 'STILL CONFIRMING' : 'CONFIRMING ORDER',
      title: pollExhausted ? 'Still waiting for payment confirmation.' : 'Confirming your checkout session…',
      lead: pollExhausted
        ? 'Stripe confirmation is taking a little longer than usual. Click Check Status Again below, check your email in a few minutes, or request a fresh link.'
        : 'Waiting for Stripe confirmation to unlock your episodes and dispatch your personal encrypted listen link. This usually finishes within a few seconds.',
      detail: `Your personal link is sent only to your checkout email and never appears in this page URL. Support: ${supportEmail}.`,
      episodes: [],
      showResend: pollExhausted,
      openResend: false,
      showPlayerLink: false,
      showRetryCheck: pollExhausted,
      playerUrl,
      supportEmail,
    };
  }

  function createCheckoutHandoffController(root, deps = {}) {
    if (!root) return null;
    const win = deps.window || (typeof window !== 'undefined' ? window : null);
    const doc = deps.document || (typeof document !== 'undefined' ? document : null);
    const fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(globalObj) : null);
    const setTimer = deps.setTimeout || setTimeout;
    const clearTimer = deps.clearTimeout || clearTimeout;
    const nowFn = deps.nowFn || (() => Date.now());
    const storage =
      deps.sessionStorage !== undefined
        ? deps.sessionStorage
        : win && typeof win.sessionStorage !== 'undefined'
          ? win.sessionStorage
          : null;

    const slug = (root.dataset.audiobookSlug || 'birth-of-wind').trim();
    const pageHostname = (win && win.location && win.location.hostname) || '';
    const apiBase = resolveCheckoutApiBase(root.dataset.apiBase || '', { pageHostname });
    const defaultPlayerUrl = resolveSafePlayerUrl(root.dataset.playerUrl || DEFAULT_PLAYER_URL);
    const defaultSupportEmail = (root.dataset.supportEmail || DEFAULT_SUPPORT_EMAIL).trim() || DEFAULT_SUPPORT_EMAIL;

    const els = {
      badge: root.querySelector('[data-checkout-badge]'),
      title: root.querySelector('[data-checkout-title]'),
      lead: root.querySelector('[data-checkout-lead]'),
      detail: root.querySelector('[data-checkout-detail]'),
      episodesWrap: root.querySelector('[data-checkout-episodes-wrap]'),
      episodesList: root.querySelector('[data-checkout-episodes]'),
      playerLink: root.querySelector('[data-checkout-player-link]'),
      retryBtn: root.querySelector('[data-checkout-retry]'),
      dismissBtn: root.querySelector('[data-checkout-dismiss]'),
      resendDetails: root.querySelector('[data-checkout-resend-box]'),
      resendForm: root.querySelector('[data-checkout-resend-form]'),
      resendEmail: root.querySelector('[data-checkout-resend-email]'),
      resendSubmit: root.querySelector('[data-checkout-resend-submit]'),
      resendStatus: root.querySelector('[data-checkout-resend-status]'),
    };

    const controllerState = {
      activeSessionId: null,
      attempts: 0,
      pollTimer: null,
      pausedForVisibility: false,
      lastStatus: null,
      inFlight: false,
      disposed: false,
    };

    function stopPolling() {
      if (controllerState.pollTimer !== null) {
        clearTimer(controllerState.pollTimer);
        controllerState.pollTimer = null;
      }
      controllerState.pausedForVisibility = false;
    }

    function setResendFeedback(message, isError) {
      if (!els.resendStatus) return;
      els.resendStatus.textContent = message;
      els.resendStatus.classList.toggle('is-error', Boolean(isError));
    }

    function renderView(view) {
      root.hidden = false;
      root.dataset.tone = view.tone || 'neutral';
      if (els.badge) els.badge.textContent = view.badge || '';
      if (els.title) els.title.textContent = view.title || '';
      if (els.lead) els.lead.textContent = view.lead || '';
      if (els.detail) els.detail.textContent = view.detail || '';

      if (els.episodesWrap && els.episodesList) {
        els.episodesList.textContent = '';
        if (Array.isArray(view.episodes) && view.episodes.length > 0) {
          for (const ep of view.episodes) {
            const li = doc.createElement('li');
            const strong = doc.createElement('strong');
            strong.textContent = ep.title || ep.id || 'Episode';
            li.appendChild(strong);
            if (ep.chapterRange) {
              const span = doc.createElement('span');
              span.textContent = ` · ${ep.chapterRange}`;
              li.appendChild(span);
            }
            els.episodesList.appendChild(li);
          }
          els.episodesWrap.hidden = false;
        } else {
          els.episodesWrap.hidden = true;
        }
      }

      if (els.playerLink) {
        if (view.showPlayerLink) {
          els.playerLink.setAttribute('href', view.playerUrl || defaultPlayerUrl);
          els.playerLink.hidden = false;
        } else {
          els.playerLink.hidden = true;
        }
      }

      if (els.retryBtn) {
        els.retryBtn.hidden = !view.showRetryCheck;
      }

      if (els.resendDetails) {
        els.resendDetails.hidden = !view.showResend;
        if (view.showResend && view.openResend) {
          els.resendDetails.open = true;
        }
      }
    }

    function scrubSessionIdFromUrl() {
      if (!win || !win.history || typeof win.history.replaceState !== 'function' || !win.location) return;
      try {
        const url = new URL(win.location.href);
        if (!url.searchParams.has('session_id')) return;
        url.searchParams.delete('session_id');
        win.history.replaceState(null, '', url.pathname + (url.search ? url.search : '') + (url.hash || ''));
      } catch {
        // Ignore history API errors.
      }
    }

    function scrubAllCheckoutParams() {
      if (!win || !win.history || typeof win.history.replaceState !== 'function' || !win.location) return;
      try {
        const url = new URL(win.location.href);
        url.searchParams.delete('checkout');
        url.searchParams.delete('session_id');
        url.searchParams.delete('recover');
        const nextHash =
          url.hash && (url.hash.toLowerCase() === '#recover-access' || url.hash.toLowerCase() === '#resend')
            ? ''
            : url.hash;
        win.history.replaceState(null, '', url.pathname + (url.search ? url.search : '') + nextHash);
      } catch {
        // Ignore history API errors.
      }
    }

    async function pollOnce() {
      if (controllerState.disposed || controllerState.inFlight || !controllerState.activeSessionId) return null;
      if (!apiBase || !fetchFn) {
        renderView(
          describeCheckoutStatus(null, {
            stagedOffline: true,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );
        return null;
      }

      controllerState.inFlight = true;
      controllerState.attempts += 1;
      stopPolling();

      try {
        const endpoint = `${apiBase}/api/checkout/status?session_id=${encodeURIComponent(
          controllerState.activeSessionId
        )}`;
        const res = await fetchFn(endpoint, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'omit',
        });

        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }

        if (res.status === 429) {
          renderView(
            describeCheckoutStatus(data, {
              rateLimited: true,
              playerUrl: defaultPlayerUrl,
              supportEmail: defaultSupportEmail,
            })
          );
          return data;
        }

        if (res.status === 400) {
          clearStoredSession(storage);
          controllerState.activeSessionId = null;
          renderView(
            describeCheckoutStatus(data, {
              invalidSession: true,
              playerUrl: defaultPlayerUrl,
              supportEmail: defaultSupportEmail,
            })
          );
          return data;
        }

        if (!res.ok || !data || data.ok !== true) {
          renderView(
            describeCheckoutStatus(data, {
              networkError: true,
              playerUrl: defaultPlayerUrl,
              supportEmail: defaultSupportEmail,
            })
          );
          return data;
        }

        controllerState.lastStatus = data;
        const shouldContinue = Boolean(data.pollRecommended) && controllerState.attempts < MAX_POLL_ATTEMPTS;
        const pollExhausted = Boolean(data.pollRecommended) && controllerState.attempts >= MAX_POLL_ATTEMPTS;

        renderView(
          describeCheckoutStatus(data, {
            pollExhausted,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );

        if (data.state === 'revoked' || data.state === 'expired') {
          clearStoredSession(storage);
        }

        if (shouldContinue && !controllerState.disposed) {
          const delayMs = Math.max(1000, Math.min(10000, Number(data.pollIntervalMs) || DEFAULT_POLL_MS));
          if (doc && doc.hidden) {
            controllerState.pausedForVisibility = true;
          } else {
            controllerState.pollTimer = setTimer(() => {
              controllerState.pollTimer = null;
              return pollOnce();
            }, delayMs);
          }
        }

        return data;
      } catch {
        renderView(
          describeCheckoutStatus(null, {
            networkError: true,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );
        return null;
      } finally {
        controllerState.inFlight = false;
      }
    }

    async function handleResendSubmit(event) {
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      if (!els.resendEmail) return { ok: false, reason: 'missing_input' };
      const email = els.resendEmail.value.trim();
      if (!isValidEmail(email)) {
        setResendFeedback('Enter the valid email address used at checkout.', true);
        return { ok: false, reason: 'invalid_email' };
      }

      if (!apiBase || !fetchFn) {
        setResendFeedback(
          `Lost-link email recovery is staged pending Gate 6 activation. Please email ${defaultSupportEmail} for help.`,
          false
        );
        return { ok: false, staged: true, reason: 'staged_offline' };
      }

      let turnstileToken = '';
      if (els.resendForm) {
        const tsInput = els.resendForm.querySelector('input[name="cf-turnstile-response"]');
        if (tsInput && typeof tsInput.value === 'string') {
          turnstileToken = tsInput.value.trim();
        }
      }

      if (els.resendSubmit) els.resendSubmit.disabled = true;
      setResendFeedback('Sending recovery request…', false);

      try {
        const res = await fetchFn(`${apiBase}/api/access/resend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'omit',
          body: JSON.stringify({ email, turnstileToken }),
        });

        let data = {};
        try {
          data = await res.json();
        } catch {
          data = {};
        }

        if (res.status === 202 && data.accepted) {
          setResendFeedback(
            data.message ||
              `If an active Birth of Wind audiobook purchase matches that email, a fresh listen link will arrive shortly.`,
            false
          );
          if (els.resendForm && typeof els.resendForm.reset === 'function') {
            els.resendForm.reset();
          }
          return { ok: true, status: 202, data };
        }

        if (res.status === 503) {
          setResendFeedback(
            `Lost-link email recovery is staged pending Gate 6 activation. Please email ${defaultSupportEmail} for help.`,
            false
          );
          return { ok: false, status: 503, data };
        }

        if (res.status === 429) {
          setResendFeedback('Too many recovery requests from this connection. Please wait a few minutes and try again.', true);
          return { ok: false, status: 429, data };
        }

        if (res.status === 403 && (data.error === 'TURNSTILE_REQUIRED' || data.error === 'TURNSTILE_VERIFICATION_FAILED')) {
          setResendFeedback(
            `Please complete the Cloudflare Turnstile security check before requesting a link, or email ${defaultSupportEmail}.`,
            true
          );
          return { ok: false, status: 403, data };
        }

        setResendFeedback(`Recovery request could not be completed (${data.error || res.status}).`, true);
        return { ok: false, status: res.status, data };
      } catch {
        setResendFeedback(
          `Could not reach the recovery service right now. Please try again or email ${defaultSupportEmail}.`,
          true
        );
        return { ok: false, reason: 'network_error' };
      } finally {
        if (els.resendSubmit) els.resendSubmit.disabled = false;
      }
    }

    function dismiss() {
      stopPolling();
      clearStoredSession(storage);
      controllerState.activeSessionId = null;
      root.hidden = true;
      scrubAllCheckoutParams();
    }

    if (els.retryBtn) {
      els.retryBtn.addEventListener('click', () => {
        controllerState.attempts = 0;
        pollOnce();
      });
    }

    if (els.dismissBtn) {
      els.dismissBtn.addEventListener('click', dismiss);
    }

    if (els.resendForm) {
      els.resendForm.addEventListener('submit', handleResendSubmit);
    }

    const onVisibilityChange = () => {
      if (doc && !doc.hidden && controllerState.pausedForVisibility && controllerState.activeSessionId) {
        controllerState.pausedForVisibility = false;
        pollOnce();
      }
    };
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
    }

    async function start() {
      const intent = parseCheckoutReturnIntent({
        search: (win && win.location && win.location.search) || '',
        hash: (win && win.location && win.location.hash) || '',
        slug,
        storage,
        nowMs: nowFn(),
      });

      if (intent.scrubSessionId) {
        scrubSessionIdFromUrl();
      }

      if (intent.mode === 'idle') {
        root.hidden = true;
        return intent;
      }

      if (intent.mode === 'cancelled') {
        renderView(
          describeCheckoutStatus(null, {
            cancelled: true,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );
        return intent;
      }

      if (intent.mode === 'recover') {
        renderView(
          describeCheckoutStatus(null, {
            recoverOnly: true,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );
        return intent;
      }

      if (intent.mode === 'invalid_session') {
        renderView(
          describeCheckoutStatus(null, {
            invalidSession: true,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );
        return intent;
      }

      controllerState.activeSessionId = intent.sessionId;
      controllerState.attempts = 0;

      if (!apiBase) {
        renderView(
          describeCheckoutStatus(null, {
            stagedOffline: true,
            playerUrl: defaultPlayerUrl,
            supportEmail: defaultSupportEmail,
          })
        );
        return intent;
      }

      renderView(
        describeCheckoutStatus(
          { state: 'pending', emailStatus: 'pending' },
          { playerUrl: defaultPlayerUrl, supportEmail: defaultSupportEmail }
        )
      );
      await pollOnce();
      return intent;
    }

    function dispose() {
      controllerState.disposed = true;
      stopPolling();
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
    }

    return {
      apiBase,
      state: controllerState,
      start,
      pollOnce,
      handleResendSubmit,
      dismiss,
      dispose,
    };
  }

  const exportsObj = {
    SESSION_ID_RE,
    MAX_POLL_ATTEMPTS,
    STORAGE_KEY,
    isValidCheckoutSessionId,
    isValidEmail,
    resolveCheckoutApiBase,
    resolveSafePlayerUrl,
    parseCheckoutReturnIntent,
    describeCheckoutStatus,
    createCheckoutHandoffController,
  };

  if (typeof globalObj === 'object' && globalObj !== null) {
    globalObj.MontagnaAudiobookCheckout = exportsObj;
  }

  if (typeof document !== 'undefined') {
    const boot = () => {
      const root = document.querySelector('[data-audiobook-checkout]');
      if (!root) return;
      const controller = createCheckoutHandoffController(root);
      if (controller) {
        controller.start();
        if (typeof globalObj === 'object' && globalObj !== null) {
          globalObj.MontagnaAudiobookCheckout.activeController = controller;
        }
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
