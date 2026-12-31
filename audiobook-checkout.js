'use strict';
/**
 * Staged direct-checkout SKU selector, Ep 1 -> Bundle upgrade, post-checkout confirmation,
 * and lost-link recovery controller for /audiobooks/<slug>/.
 *
 * Security & Privacy Guarantees:
 * - Fail-closed in staging: when `data-api-base` is empty (default before Gate 5 approval),
 *   ZERO network requests are issued, direct checkout stays disabled, and an honest staged
 *   preview is rendered.
 * - Server-authoritative pricing: the storefront NEVER submits client prices, currencies,
 *   Stripe Price IDs, coupons, or redirect URLs. All pricing & redirect URLs come strictly
 *   from the Worker (`GET /api/catalog` and `POST /api/checkout`), and Stripe redirects are
 *   strictly allowlisted to `https://checkout.stripe.com`.
 * - Grant-token hygiene: Ep 1 -> Bundle upgrade tokens are kept strictly in memory, sent
 *   via `Authorization: Bearer` over HTTPS, scrubbed immediately from URL fragments if
 *   present, rejected if supplied in query strings, never stored in browser storage, and
 *   cleared before redirect.
 * - Strictly non-PII status polling: `GET /api/checkout/status?session_id=...` returns only
 *   sanitized boolean/enum fulfillment states and public episode titles.
 * - URL hygiene: copies valid `session_id` to tab-scoped `sessionStorage` and scrubs
 *   `session_id` from the browser URL via `history.replaceState` so it never leaks in
 *   outbound `Referer` headers while still surviving a same-tab refresh.
 * - Safe DOM rendering: builds all dynamic nodes with `createElement` + `textContent`
 *   (zero `innerHTML` with untrusted API values).
 */
(function (globalObj) {
  const SESSION_ID_RE = /^cs_(?:test|live)_[a-zA-Z0-9_]{8,128}$/;
  const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}$/;
  const GRANT_TOKEN_RE = /^ent_[a-zA-Z0-9_-]{8,48}\.[A-Za-z0-9_-]{32,128}$/;
  const BUNDLE_SKU = 'bow-complete';
  const UPGRADE_BUNDLE_SKU = 'bow-upgrade-ep1-to-complete';
  const VALID_EPISODE_SKUS = Object.freeze(['bow-ep1', 'bow-ep2', 'bow-ep3', 'bow-ep4', 'bow-ep5']);
  const VALID_EPISODE_SET = new Set(VALID_EPISODE_SKUS);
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

  function formatUsdCents(cents) {
    if (!Number.isInteger(cents) || cents <= 0) return null;
    return `$${(cents / 100).toFixed(2)}`;
  }

  function formatDurationMinutes(minutes) {
    if (!Number.isFinite(minutes) || minutes <= 0) return '';
    const rounded = Math.round(minutes);
    const hrs = Math.floor(rounded / 60);
    const mins = rounded % 60;
    if (hrs > 0 && mins > 0) return `${hrs} hr ${String(mins).padStart(2, '0')} min`;
    if (hrs > 0) return `${hrs} hr`;
    return `${mins} min`;
  }

  function extractGrantTokenInput(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) return null;
    if (GRANT_TOKEN_RE.test(trimmed)) return trimmed;

    if (/^https?:\/\//i.test(trimmed)) {
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return null;
      }
      const host = parsed.hostname.toLowerCase();
      const allowedHost =
        (parsed.protocol === 'https:' && ALLOWED_API_HOSTS.has(host)) ||
        ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOCAL_HOSTS.has(host));
      if (!allowedHost) return null;
      const hashPart = parsed.hash ? parsed.hash.slice(1) : '';
      if (!hashPart) return null;
      const hashParams = new URLSearchParams(hashPart);
      const fromHash = (hashParams.get('grant') || '').trim();
      return GRANT_TOKEN_RE.test(fromHash) ? fromHash : null;
    }

    const fragment = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
    if (fragment.includes('grant=')) {
      const params = new URLSearchParams(fragment);
      const candidate = (params.get('grant') || '').trim();
      return GRANT_TOKEN_RE.test(candidate) ? candidate : null;
    }
    return null;
  }

  function isValidStripeCheckoutUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return false;
    }
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'checkout.stripe.com' &&
      !parsed.username &&
      !parsed.password
    );
  }

  function generateIdempotencyKey(cryptoObj) {
    const provider = cryptoObj || (typeof globalObj === 'object' && globalObj ? globalObj.crypto : null);
    if (provider && typeof provider.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      provider.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `sfm_chk_${hex}`;
    }
    const fallback = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`.replace(
      /[^a-zA-Z0-9_-]/g,
      ''
    );
    return `sfm_chk_${fallback}`;
  }

  function describeCheckoutError(status, data, options = {}) {
    const supportEmail = options.supportEmail || DEFAULT_SUPPORT_EMAIL;
    const code = data && typeof data.error === 'string' ? data.error : '';

    if (
      status === 503 ||
      code === 'CHECKOUT_STAGED_NO_LIVE_STRIPE' ||
      code === 'PRICING_NOT_APPROVED' ||
      code === 'STRIPE_NOT_CONFIGURED' ||
      code === 'LIVE_STRIPE_KEY_BLOCKED_IN_STAGED_MODE' ||
      code === 'TEST_STRIPE_KEY_IN_LIVE_MODE'
    ) {
      return {
        message: `Direct checkout is staged locally while final launch gates complete. Enjoy all five free samples above or email ${supportEmail}.`,
        isError: false,
        showPlayerLink: false,
      };
    }

    if (code === 'ALREADY_OWNS_BUNDLE' || status === 409) {
      return {
        message:
          'Good news — this personal listen link already unlocks all five episodes of Birth of Wind. Open the Direct Player to listen now.',
        isError: false,
        showPlayerLink: true,
      };
    }

    if (code === 'UPGRADE_GRANT_REQUIRED' || code === 'INVALID_GRANT_TOKEN' || code === 'INVALID_GRANT' || status === 401) {
      return {
        message:
          'We could not verify that Episode 1 listen link or grant token. Paste your full personal listen link or request a fresh link via Lost Listen Link Recovery.',
        isError: true,
        showPlayerLink: false,
      };
    }

    if (code === 'UPGRADE_REQUIRES_EP1') {
      return {
        message:
          'This listen link does not include Episode 1. The Episode 1 → Complete Bundle upgrade credit applies to active Episode 1 purchases.',
        isError: true,
        showPlayerLink: false,
      };
    }

    if (code === 'UPGRADE_SKU_DISABLED') {
      return {
        message: `The Episode 1 → Complete Bundle upgrade credit is not currently active. Choose the Complete Bundle or individual episodes, or write to ${supportEmail}.`,
        isError: true,
        showPlayerLink: false,
      };
    }

    if (code === 'ENTITLEMENT_REVOKED') {
      return {
        message: `This Episode 1 listen link is no longer active (refunded or revoked) and cannot be upgraded. Contact ${supportEmail} if you believe this is an error.`,
        isError: true,
        showPlayerLink: false,
      };
    }

    if (code === 'ORIGIN_NOT_ALLOWED') {
      return {
        message: 'Checkout must be started directly from stephenfmontagnabooks.com.',
        isError: true,
        showPlayerLink: false,
      };
    }

    if (code === 'INVALID_EMAIL') {
      return {
        message: 'Please enter a valid delivery email address and confirm it matches.',
        isError: true,
        showPlayerLink: false,
      };
    }

    if (
      code === 'REDUNDANT_BUNDLE_CART' ||
      code === 'INVALID_UPGRADE_CART' ||
      code === 'UNKNOWN_SKU' ||
      code === 'DUPLICATE_SKU' ||
      code === 'INVALID_SKU_COUNT'
    ) {
      return {
        message: 'Your selection could not be validated. Please reselect an edition option and try again.',
        isError: true,
        showPlayerLink: false,
      };
    }

    if (status === 429 || code === 'RATE_LIMITED') {
      return {
        message: 'Too many checkout attempts from this connection. Please wait a minute and try again.',
        isError: true,
        showPlayerLink: false,
      };
    }

    if (
      status === 502 ||
      code === 'STRIPE_UPSTREAM_ERROR' ||
      code === 'STRIPE_INVALID_RESPONSE' ||
      code === 'STRIPE_INVALID_SESSION_URL'
    ) {
      return {
        message: `Stripe Checkout is temporarily unavailable. Please try again in a moment or write to ${supportEmail}.`,
        isError: true,
        showPlayerLink: false,
      };
    }

    return {
      message: `Checkout could not be started right now (${code || status || 'network error'}). Please try again or email ${supportEmail}.`,
      isError: true,
      showPlayerLink: false,
    };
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
            ? `All five episodes are now unlocked on your existing personal listen link and authorized devices, and we emailed a confirmation from audio@stephenfmontagnabooks.com to the address used at checkout.`
            : `We emailed your personal encrypted listen link from audio@stephenfmontagnabooks.com to the email address used at checkout. Check your Inbox and Junk/Spam folder, then open that link to stream in your browser on up to ${maxDevices} personal devices.`,
          detail: `No raw MP3 downloads are provided. Don’t see the email from audio@stephenfmontagnabooks.com within 2 minutes? Use the Turnstile Resend recovery form right below, or email ${supportEmail} if you entered an incorrect email address.`,
          episodes,
          showResend: true,
          openResend: true,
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
          lead: 'Your episodes are unlocked and our mail system is finalizing delivery of your personal encrypted listen link from audio@stephenfmontagnabooks.com.',
          detail: pollExhausted
            ? `Click Check Status Again in a moment, check your Inbox & Junk/Spam folder for audio@stephenfmontagnabooks.com, use the Resend recovery form below, or email ${supportEmail} if you entered an incorrect email address.`
            : `Keep this tab open for a few seconds while delivery completes (check Inbox & Junk/Spam for audio@stephenfmontagnabooks.com). Your license covers encrypted browser streaming on up to ${maxDevices} personal devices.`,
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

        try {
          if (globalObj && globalObj.turnstile && typeof globalObj.turnstile.reset === 'function') {
            globalObj.turnstile.reset();
          }
        } catch {
          // Ignore if Turnstile widget is not yet initialized.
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
        try {
          if (globalObj && globalObj.turnstile && typeof globalObj.turnstile.reset === 'function') {
            globalObj.turnstile.reset();
          }
        } catch {
          // Ignore if Turnstile widget is not yet initialized.
        }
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

    function openRecover() {
      stopPolling();
      renderView(
        describeCheckoutStatus(null, {
          recoverOnly: true,
          playerUrl: defaultPlayerUrl,
          supportEmail: defaultSupportEmail,
        })
      );
      if (typeof root.scrollIntoView === 'function') {
        try {
          root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch {
          // Ignore scroll errors in older browsers.
        }
      }
      if (els.resendEmail && typeof els.resendEmail.focus === 'function') {
        try {
          els.resendEmail.focus();
        } catch {
          // Ignore focus errors.
        }
      }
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
      openRecover,
      dismiss,
      dispose,
    };
  }

  function selectAll(node, selector) {
    if (!node || typeof node.querySelectorAll !== 'function') return [];
    return Array.from(node.querySelectorAll(selector));
  }

  function createDirectCheckoutSelectorController(root, deps = {}) {
    if (!root) return null;
    const win = deps.window || (typeof window !== 'undefined' ? window : null);
    const doc = deps.document || (typeof document !== 'undefined' ? document : null);
    const fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(globalObj) : null);
    const cryptoObj = deps.crypto || (typeof globalObj === 'object' && globalObj ? globalObj.crypto : null);
    const navigateFn =
      deps.navigate ||
      ((targetUrl) => {
        if (win && win.location && typeof win.location.assign === 'function') {
          win.location.assign(targetUrl);
        }
      });
    const onOpenRecover = typeof deps.onOpenRecover === 'function' ? deps.onOpenRecover : null;

    const pageHostname = (win && win.location && win.location.hostname) || '';
    const apiBase = resolveCheckoutApiBase(root.dataset.apiBase || '', { pageHostname });
    const defaultPlayerUrl = resolveSafePlayerUrl(root.dataset.playerUrl || DEFAULT_PLAYER_URL);
    const defaultSupportEmail = (root.dataset.supportEmail || DEFAULT_SUPPORT_EMAIL).trim() || DEFAULT_SUPPORT_EMAIL;
    const bundleSku = (root.dataset.bundleSku || BUNDLE_SKU).trim() || BUNDLE_SKU;
    const upgradeSku = (root.dataset.upgradeSku || UPGRADE_BUNDLE_SKU).trim() || UPGRADE_BUNDLE_SKU;
    const totalHours = (root.dataset.totalHours || '29.9 hours').trim();
    const totalMinutes = Number(root.dataset.totalMinutes) || 1794;

    const els = {
      statusBadge: root.querySelector('[data-selector-status-badge]'),
      modeButtons: selectAll(root, '[data-sku-mode]'),
      upgradeModeBtn: root.querySelector('[data-upgrade-mode-btn]'),
      panels: selectAll(root, '[data-sku-panel]'),
      form: root.querySelector('[data-direct-checkout-form]'),
      episodeCheckboxes: selectAll(root, '[data-sku-checkbox]'),
      episodeRows: selectAll(root, '[data-sku-ep-row]'),
      bundleNudge: root.querySelector('[data-bundle-nudge]'),
      bundleNudgeText: root.querySelector('[data-bundle-nudge-text]'),
      switchToBundleBtn: root.querySelector('[data-switch-to-bundle]'),
      upgradeGrantInput: root.querySelector('[data-upgrade-grant-input]'),
      upgradeGrantToggle: root.querySelector('[data-upgrade-grant-toggle]'),
      buyerEmailInput: root.querySelector('[data-checkout-buyer-email]'),
      buyerEmailConfirmInput: root.querySelector('[data-checkout-buyer-email-confirm]'),
      emailMatchHint: root.querySelector('[data-email-match-hint]'),
      summaryTitle: root.querySelector('[data-summary-title]'),
      summaryMeta: root.querySelector('[data-summary-meta]'),
      summaryTotal: root.querySelector('[data-summary-total]'),
      summarySub: root.querySelector('[data-summary-sub]'),
      submitBtn: root.querySelector('[data-checkout-submit]'),
      playerLink: root.querySelector('[data-selector-player-link]'),
      statusMsg: root.querySelector('[data-checkout-status]'),
      savingsBadge: root.querySelector('[data-bundle-savings]'),
      openRecoverBtns: selectAll(root, '[data-open-recover]'),
      priceSlots: selectAll(root, '[data-price-for]'),
      epPickButtons: selectAll(doc, '[data-checkout-pick-sku]'),
    };

    const episodeMetaById = new Map();
    const initialEpisodes = new Set();
    for (const cb of els.episodeCheckboxes) {
      const sku = (cb.value || '').trim();
      if (!VALID_EPISODE_SET.has(sku)) continue;
      episodeMetaById.set(sku, {
        id: sku,
        title: (cb.dataset && cb.dataset.skuTitle) || sku,
        minutes: Number(cb.dataset && cb.dataset.skuMinutes) || 0,
      });
      if (cb.checked) initialEpisodes.add(sku);
    }
    if (initialEpisodes.size === 0 && episodeMetaById.has('bow-ep1')) {
      initialEpisodes.add('bow-ep1');
    }

    const controllerState = {
      mode: 'bundle',
      selectedEpisodes: initialEpisodes,
      catalog: null,
      pricesCents: new Map(),
      checkoutMode: apiBase ? 'loading' : 'staged_offline',
      upgradeEnabled: true,
      inFlight: false,
      lastCartSignature: null,
      lastIdempotencyKey: null,
      queryGrantScrubbed: false,
      disposed: false,
    };

    const cleanups = [];
    function listen(target, type, handler) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler);
      cleanups.push(() => {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener(type, handler);
        }
      });
    }

    function resetIdempotency() {
      controllerState.lastCartSignature = null;
      controllerState.lastIdempotencyKey = null;
    }

    function setInputState(inputEl, { match = false, mismatch = false } = {}) {
      if (!inputEl) return;
      if (inputEl.classList && typeof inputEl.classList.toggle === 'function') {
        inputEl.classList.toggle('is-match', Boolean(match));
        inputEl.classList.toggle('is-mismatch', Boolean(mismatch));
      }
      if (typeof inputEl.setAttribute === 'function') {
        inputEl.setAttribute('aria-invalid', mismatch ? 'true' : 'false');
      }
    }

    function setEmailMatchHint(message, state = 'neutral') {
      if (!els.emailMatchHint) return;
      els.emailMatchHint.textContent = message;
      if (els.emailMatchHint.classList && typeof els.emailMatchHint.classList.toggle === 'function') {
        els.emailMatchHint.classList.toggle('is-match', state === 'match');
        els.emailMatchHint.classList.toggle('is-mismatch', state === 'mismatch');
      }
    }

    function updateEmailMatchHint({ showEmptyErrors = false } = {}) {
      if (!els.buyerEmailConfirmInput) return;
      const rawEmail =
        els.buyerEmailInput && typeof els.buyerEmailInput.value === 'string' ? els.buyerEmailInput.value.trim() : '';
      const rawConfirm =
        typeof els.buyerEmailConfirmInput.value === 'string' ? els.buyerEmailConfirmInput.value.trim() : '';

      if (!rawEmail && !rawConfirm) {
        if (showEmptyErrors) {
          setInputState(els.buyerEmailInput, { mismatch: true });
          setInputState(els.buyerEmailConfirmInput, { mismatch: false });
          setEmailMatchHint('Please enter your delivery email address in both boxes before continuing.', 'mismatch');
        } else {
          setInputState(els.buyerEmailInput, {});
          setInputState(els.buyerEmailConfirmInput, {});
          setEmailMatchHint(
            'Enter your email twice so we pre-fill Stripe Checkout and send your personal listen link to the right inbox.',
            'neutral'
          );
        }
        return;
      }

      if (!rawEmail && rawConfirm) {
        setInputState(els.buyerEmailInput, { mismatch: true });
        setInputState(els.buyerEmailConfirmInput, { mismatch: true });
        setEmailMatchHint('Emails do not match — please check spelling', 'mismatch');
        return;
      }

      if (!isValidEmail(rawEmail)) {
        setInputState(els.buyerEmailInput, { mismatch: Boolean(rawConfirm || showEmptyErrors) });
        setInputState(els.buyerEmailConfirmInput, { mismatch: Boolean(rawConfirm) });
        setEmailMatchHint(
          rawConfirm || showEmptyErrors
            ? 'Please enter a valid email address (for example, name@example.com).'
            : 'Keep typing a valid delivery email address (for example, name@example.com).',
          rawConfirm || showEmptyErrors ? 'mismatch' : 'neutral'
        );
        return;
      }

      if (!rawConfirm) {
        setInputState(els.buyerEmailInput, {});
        setInputState(els.buyerEmailConfirmInput, { mismatch: showEmptyErrors });
        setEmailMatchHint(
          showEmptyErrors
            ? 'Please re-enter your email in Confirm Delivery Email to prevent typos.'
            : 'Now re-enter the same email in Confirm Delivery Email to verify spelling.',
          showEmptyErrors ? 'mismatch' : 'neutral'
        );
        return;
      }

      if (rawEmail.toLowerCase() === rawConfirm.toLowerCase()) {
        setInputState(els.buyerEmailInput, { match: true });
        setInputState(els.buyerEmailConfirmInput, { match: true });
        setEmailMatchHint('✓ Emails match — your personal link will be sent here', 'match');
      } else {
        setInputState(els.buyerEmailInput, {});
        setInputState(els.buyerEmailConfirmInput, { mismatch: true });
        setEmailMatchHint('Emails do not match — please check spelling', 'mismatch');
      }
    }

    function evaluateEmailInputs() {
      const rawEmail =
        els.buyerEmailInput && typeof els.buyerEmailInput.value === 'string' ? els.buyerEmailInput.value.trim() : '';

      // Backward compatibility when confirm input is omitted in legacy unit-test DOMs
      if (!els.buyerEmailConfirmInput) {
        if (rawEmail && !isValidEmail(rawEmail)) {
          return {
            ok: false,
            reason: 'invalid_email',
            focusTarget: els.buyerEmailInput,
            message: 'Enter a valid delivery email address, or leave the optional email field blank.',
          };
        }
        return { ok: true, email: rawEmail ? rawEmail.toLowerCase() : '' };
      }

      const rawConfirm =
        typeof els.buyerEmailConfirmInput.value === 'string' ? els.buyerEmailConfirmInput.value.trim() : '';

      if (!rawEmail) {
        return {
          ok: false,
          reason: 'missing_email',
          focusTarget: els.buyerEmailInput,
          message: 'Please enter your delivery email address so we know where to send your personal listen link.',
        };
      }

      if (!isValidEmail(rawEmail)) {
        return {
          ok: false,
          reason: 'invalid_email',
          focusTarget: els.buyerEmailInput,
          message: 'Please enter a valid delivery email address (for example, name@example.com).',
        };
      }

      if (!rawConfirm) {
        return {
          ok: false,
          reason: 'missing_email_confirm',
          focusTarget: els.buyerEmailConfirmInput,
          message: 'Please re-enter your email in the Confirm Delivery Email box to prevent typos.',
        };
      }

      if (rawEmail.toLowerCase() !== rawConfirm.toLowerCase()) {
        return {
          ok: false,
          reason: 'email_mismatch',
          focusTarget: els.buyerEmailConfirmInput,
          message: 'Emails do not match — please check spelling in both email boxes before continuing.',
        };
      }

      return { ok: true, email: rawEmail.toLowerCase() };
    }

    function setStatus(message, tone = 'neutral') {
      if (!els.statusMsg) return;
      els.statusMsg.textContent = message;
      els.statusMsg.classList.toggle('is-error', tone === 'error');
      els.statusMsg.classList.toggle('is-success', tone === 'success');
    }

    function setPriceSlot(key, text) {
      for (const slot of els.priceSlots) {
        if (slot.dataset && slot.dataset.priceFor === key) {
          slot.textContent = text;
        }
      }
    }

    function getOrderedSelectedEpisodes() {
      return VALID_EPISODE_SKUS.filter((sku) => controllerState.selectedEpisodes.has(sku));
    }

    function computeSelectionSummary() {
      if (controllerState.mode === 'bundle') {
        const cents = controllerState.pricesCents.get(bundleSku) ?? null;
        return {
          skus: [bundleSku],
          title: 'Complete 5-Episode Bundle',
          meta: `All 5 episodes · ${totalHours} unabridged`,
          totalCents: cents,
          valid: true,
        };
      }

      if (controllerState.mode === 'upgrade') {
        const cents = controllerState.upgradeEnabled
          ? controllerState.pricesCents.get(upgradeSku) ?? null
          : null;
        return {
          skus: [upgradeSku],
          title: 'Ep 1 → Complete 5-Episode Bundle Upgrade',
          meta: 'Unlocks Episodes 2–5 on your existing Episode 1 listen link & devices',
          totalCents: cents,
          valid: controllerState.upgradeEnabled,
        };
      }

      const skus = getOrderedSelectedEpisodes();
      if (skus.length === 0) {
        return {
          skus: [],
          title: 'No episodes selected',
          meta: 'Choose at least one episode above to continue',
          totalCents: null,
          valid: false,
        };
      }

      let minutesSum = 0;
      let centsSum = 0;
      let allPriced = true;
      for (const sku of skus) {
        const meta = episodeMetaById.get(sku);
        if (meta) minutesSum += meta.minutes;
        const unit = controllerState.pricesCents.get(sku);
        if (Number.isInteger(unit) && unit > 0) {
          centsSum += unit;
        } else {
          allPriced = false;
        }
      }

      const firstMeta = episodeMetaById.get(skus[0]);
      const epNumbers = skus.map((sku) => `Ep ${sku.replace('bow-ep', '')}`).join(', ');
      const title =
        skus.length === 1
          ? (firstMeta && firstMeta.title) || skus[0]
          : `${skus.length} Individual Episodes (${epNumbers})`;
      const durText = formatDurationMinutes(minutesSum);
      const meta = durText ? `${skus.length === 1 ? '1 episode' : `${skus.length} episodes`} · ${durText}` : epNumbers;

      return {
        skus,
        title,
        meta,
        totalCents: allPriced ? centsSum : null,
        valid: true,
      };
    }

    function renderCatalogPrices() {
      const bundleCents = controllerState.pricesCents.get(bundleSku) ?? null;
      const bundleText = formatUsdCents(bundleCents);
      setPriceSlot(bundleSku, bundleText || 'Confirmed at launch');

      let epMin = null;
      let epMax = null;
      let epSumAll = 0;
      let allEpsPriced = true;
      for (const sku of VALID_EPISODE_SKUS) {
        const cents = controllerState.pricesCents.get(sku) ?? null;
        const txt = formatUsdCents(cents);
        setPriceSlot(sku, txt || 'Confirmed at launch');
        if (Number.isInteger(cents) && cents > 0) {
          epSumAll += cents;
          epMin = epMin === null ? cents : Math.min(epMin, cents);
          epMax = epMax === null ? cents : Math.max(epMax, cents);
        } else {
          allEpsPriced = false;
        }
      }

      if (epMin !== null && epMax !== null) {
        setPriceSlot(
          'episodes-from',
          epMin === epMax ? `${formatUsdCents(epMin)} / episode` : `From ${formatUsdCents(epMin)} / ep`
        );
      } else {
        setPriceSlot('episodes-from', 'Confirmed at launch');
      }

      const upgradeCents = controllerState.pricesCents.get(upgradeSku) ?? null;
      if (!controllerState.upgradeEnabled) {
        setPriceSlot(upgradeSku, 'Unavailable');
      } else {
        const upgText = formatUsdCents(upgradeCents);
        setPriceSlot(upgradeSku, upgText ? `${upgText} upgrade` : 'Confirmed at launch');
      }

      if (els.savingsBadge) {
        if (allEpsPriced && Number.isInteger(bundleCents) && epSumAll > bundleCents) {
          const saved = formatUsdCents(epSumAll - bundleCents);
          els.savingsBadge.textContent = `Save ${saved}`;
          els.savingsBadge.hidden = false;
        } else {
          els.savingsBadge.textContent = '';
          els.savingsBadge.hidden = true;
        }
      }
    }

    function syncUi() {
      root.dataset.checkoutMode = controllerState.checkoutMode;
      root.dataset.selectedMode = controllerState.mode;

      if (els.statusBadge) {
        if (controllerState.checkoutMode === 'live') {
          els.statusBadge.textContent = 'DIRECT STREAMING · LIVE';
        } else if (controllerState.checkoutMode === 'test') {
          els.statusBadge.textContent = 'STRIPE TEST MODE · STAGED';
        } else if (controllerState.checkoutMode === 'loading') {
          els.statusBadge.textContent = 'CHECKING AVAILABILITY…';
        } else if (controllerState.checkoutMode === 'disabled') {
          els.statusBadge.textContent = 'STAGED · CHECKOUT HELD';
        } else if (controllerState.checkoutMode === 'error') {
          els.statusBadge.textContent = 'CATALOG TEMPORARILY UNAVAILABLE';
        } else {
          els.statusBadge.textContent = 'STAGED · LAUNCHING SOON';
        }
      }

      for (const btn of els.modeButtons) {
        const btnMode = btn.dataset ? btn.dataset.skuMode : '';
        btn.setAttribute('aria-pressed', String(btnMode === controllerState.mode));
        if (btnMode === 'upgrade') {
          btn.disabled = !controllerState.upgradeEnabled;
        }
      }

      for (const panel of els.panels) {
        const panelMode = panel.dataset ? panel.dataset.skuPanel : '';
        panel.hidden = panelMode !== controllerState.mode;
      }

      for (const cb of els.episodeCheckboxes) {
        const sku = (cb.value || '').trim();
        const isChecked = controllerState.selectedEpisodes.has(sku);
        cb.checked = isChecked;
      }

      for (const row of els.episodeRows) {
        const sku = row.dataset ? row.dataset.skuEpRow : '';
        row.classList.toggle('is-selected', controllerState.selectedEpisodes.has(sku));
      }

      for (const pickBtn of els.epPickButtons) {
        const sku = pickBtn.dataset ? pickBtn.dataset.checkoutPickSku : '';
        const isPicked = controllerState.mode === 'episodes' && controllerState.selectedEpisodes.has(sku);
        const epNum = sku.replace('bow-ep', '');
        pickBtn.setAttribute('aria-pressed', String(isPicked));
        pickBtn.textContent = isPicked ? `Episode ${epNum} Selected ✓` : `Select Episode ${epNum}`;
      }

      const summary = computeSelectionSummary();

      if (els.bundleNudge && els.bundleNudgeText) {
        const bundleCents = controllerState.pricesCents.get(bundleSku) ?? null;
        const showPricedNudge =
          controllerState.mode === 'episodes' &&
          summary.skus.length >= 2 &&
          Number.isInteger(bundleCents) &&
          Number.isInteger(summary.totalCents) &&
          summary.totalCents >= bundleCents;
        const showOfflineNudge =
          controllerState.mode === 'episodes' && !Number.isInteger(bundleCents) && summary.skus.length >= 4;

        if (showPricedNudge) {
          const bundleFmt = formatUsdCents(bundleCents);
          const selFmt = formatUsdCents(summary.totalCents);
          if (summary.skus.length === VALID_EPISODE_SKUS.length && summary.totalCents > bundleCents) {
            els.bundleNudgeText.textContent = `All 5 episodes individually total ${selFmt} — switch to the Complete 5-Episode Bundle for ${bundleFmt} and save ${formatUsdCents(
              summary.totalCents - bundleCents
            )}.`;
          } else {
            els.bundleNudgeText.textContent = `${summary.skus.length} individual episodes total ${selFmt} — get all 5 episodes in the Complete Bundle for ${bundleFmt} instead.`;
          }
          els.bundleNudge.hidden = false;
        } else if (showOfflineNudge) {
          els.bundleNudgeText.textContent = `Selecting ${summary.skus.length} episodes? Switch to the Complete 5-Episode Bundle to unlock all 5 installments together.`;
          els.bundleNudge.hidden = false;
        } else {
          els.bundleNudge.hidden = true;
        }
      }

      if (els.summaryTitle) els.summaryTitle.textContent = summary.title;
      if (els.summaryMeta) els.summaryMeta.textContent = summary.meta;
      if (els.summaryTotal) {
        if (controllerState.mode === 'upgrade' && !controllerState.upgradeEnabled) {
          els.summaryTotal.textContent = 'Unavailable';
        } else if (summary.skus.length === 0) {
          els.summaryTotal.textContent = '—';
        } else {
          const fmt = formatUsdCents(summary.totalCents);
          els.summaryTotal.textContent = fmt ? `${fmt} USD` : 'Confirmed at launch';
        }
      }
      if (els.summarySub) {
        if (controllerState.checkoutMode === 'test') {
          els.summarySub.textContent = 'Stripe Test Mode — verified server-side, zero real charges';
        } else if (controllerState.checkoutMode === 'live') {
          els.summarySub.textContent = 'Server-verified total · Applicable tax calculated by Stripe Checkout';
        } else {
          els.summarySub.textContent = 'Final price & applicable tax confirmed by Stripe Checkout at launch';
        }
      }

      if (els.submitBtn) {
        const checkoutActive = controllerState.checkoutMode === 'live' || controllerState.checkoutMode === 'test';
        const canSubmit = checkoutActive && summary.valid && !controllerState.inFlight;
        els.submitBtn.disabled = !canSubmit;

        if (controllerState.inFlight) {
          els.submitBtn.textContent = 'Opening Stripe Checkout…';
        } else if (controllerState.checkoutMode === 'loading') {
          els.submitBtn.textContent = 'Loading Direct Editions…';
        } else if (controllerState.checkoutMode === 'error') {
          els.submitBtn.textContent = 'Direct Checkout Temporarily Unavailable';
        } else if (!checkoutActive) {
          els.submitBtn.textContent = 'Direct Checkout Launching Soon';
        } else if (controllerState.mode === 'episodes' && summary.skus.length === 0) {
          els.submitBtn.textContent = 'Select at Least One Episode';
        } else if (controllerState.mode === 'upgrade' && !controllerState.upgradeEnabled) {
          els.submitBtn.textContent = 'Upgrade Credit Unavailable';
        } else {
          const prefix =
            controllerState.checkoutMode === 'test'
              ? 'Continue to Stripe Test Checkout'
              : 'Continue to Stripe Checkout';
          const fmt = formatUsdCents(summary.totalCents);
          els.submitBtn.textContent = fmt ? `${prefix} — ${fmt}` : prefix;
        }
      }
    }

    function setMode(nextMode) {
      if (nextMode !== 'bundle' && nextMode !== 'episodes' && nextMode !== 'upgrade') return;
      if (nextMode === 'upgrade' && !controllerState.upgradeEnabled) {
        setStatus(
          `The Episode 1 → Complete Bundle upgrade credit is not currently enabled. Choose the Complete Bundle or individual episodes, or email ${defaultSupportEmail}.`,
          'error'
        );
        return;
      }
      controllerState.mode = nextMode;
      resetIdempotency();
      if (els.playerLink) els.playerLink.hidden = true;
      syncUi();
    }

    function toggleEpisode(sku, forceChecked) {
      if (!VALID_EPISODE_SET.has(sku)) return;
      const shouldSelect = forceChecked === undefined ? !controllerState.selectedEpisodes.has(sku) : Boolean(forceChecked);
      if (shouldSelect) controllerState.selectedEpisodes.add(sku);
      else controllerState.selectedEpisodes.delete(sku);
      resetIdempotency();
      if (els.playerLink) els.playerLink.hidden = true;
      syncUi();
    }

    function scrubGrantFromUrl({ scrubQuery = false, scrubHash = false } = {}) {
      if (!win || !win.history || typeof win.history.replaceState !== 'function' || !win.location) return;
      try {
        const parsed = new URL(win.location.href);
        let changed = false;
        if (scrubQuery && parsed.searchParams.has('grant')) {
          parsed.searchParams.delete('grant');
          changed = true;
        }
        let nextHash = parsed.hash || '';
        if (scrubHash && nextHash && nextHash.includes('grant=')) {
          const hashParams = new URLSearchParams(nextHash.slice(1));
          hashParams.delete('grant');
          const rem = hashParams.toString();
          nextHash = rem ? `#${rem}` : '#direct-checkout';
          changed = true;
        }
        if (changed) {
          win.history.replaceState(null, '', parsed.pathname + (parsed.search ? parsed.search : '') + nextHash);
        }
      } catch {
        // Ignore history API errors.
      }
    }

    function consumeInitialUrlIntent() {
      if (!win || !win.location) return;
      const params = new URLSearchParams(win.location.search || '');
      const rawHash = win.location.hash || '';

      // Defense in depth: never trust a grant token passed in URL query string; scrub immediately.
      if (params.has('grant')) {
        controllerState.queryGrantScrubbed = true;
        scrubGrantFromUrl({ scrubQuery: true });
      }

      if (rawHash && rawHash.includes('grant=')) {
        const hashParams = new URLSearchParams(rawHash.slice(1));
        const token = extractGrantTokenInput(hashParams.get('grant') || '');
        scrubGrantFromUrl({ scrubHash: true });
        if (token && els.upgradeGrantInput) {
          els.upgradeGrantInput.value = token;
          controllerState.mode = 'upgrade';
          return;
        }
      }

      const upgradeParam = (params.get('upgrade') || '').trim().toLowerCase();
      if (upgradeParam === '1' || upgradeParam === 'true' || rawHash.toLowerCase() === '#upgrade') {
        controllerState.mode = 'upgrade';
        return;
      }

      const skuParam = (params.get('sku') || '').trim();
      if (skuParam === bundleSku) {
        controllerState.mode = 'bundle';
      } else if (skuParam === upgradeSku) {
        controllerState.mode = 'upgrade';
      } else if (VALID_EPISODE_SET.has(skuParam)) {
        controllerState.mode = 'episodes';
        controllerState.selectedEpisodes = new Set([skuParam]);
      }
    }

    async function loadCatalog() {
      if (!apiBase || !fetchFn) {
        controllerState.checkoutMode = 'staged_offline';
        renderCatalogPrices();
        syncUi();
        return { ok: true, stagedOffline: true, checkoutMode: 'staged_offline' };
      }

      controllerState.checkoutMode = 'loading';
      syncUi();

      try {
        const res = await fetchFn(`${apiBase}/api/catalog`, {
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

        if (!res.ok || !data || !Array.isArray(data.episodes)) {
          controllerState.checkoutMode = 'error';
          renderCatalogPrices();
          syncUi();
          setStatus(
            `Could not load live audiobook catalog pricing right now. Enjoy the free episode samples above or email ${defaultSupportEmail}.`,
            'error'
          );
          return { ok: false, status: res.status, reason: 'catalog_unavailable' };
        }

        controllerState.catalog = data;
        controllerState.pricesCents.clear();

        if (data.bundle && Number.isInteger(data.bundle.priceCents) && data.bundle.priceCents > 0) {
          controllerState.pricesCents.set(bundleSku, data.bundle.priceCents);
        }
        for (const ep of data.episodes) {
          if (ep && VALID_EPISODE_SET.has(ep.id) && Number.isInteger(ep.priceCents) && ep.priceCents > 0) {
            controllerState.pricesCents.set(ep.id, ep.priceCents);
          }
        }

        const upgradeObj = data.upgradeBundle || null;
        controllerState.upgradeEnabled = Boolean(upgradeObj && upgradeObj.enabled);
        if (
          controllerState.upgradeEnabled &&
          upgradeObj &&
          Number.isInteger(upgradeObj.priceCents) &&
          upgradeObj.priceCents > 0
        ) {
          controllerState.pricesCents.set(upgradeSku, upgradeObj.priceCents);
        }

        const pricingApproved =
          typeof data.pricingStatus === 'string' && data.pricingStatus.startsWith('APPROVED_');

        if (!pricingApproved) {
          controllerState.checkoutMode = 'disabled';
        } else if (
          data.checkoutMode === 'live' ||
          (typeof data.checkoutMode === 'undefined' && data.livePaymentsEnabled === true)
        ) {
          controllerState.checkoutMode = 'live';
        } else if (data.checkoutMode === 'test') {
          controllerState.checkoutMode = 'test';
        } else {
          controllerState.checkoutMode = 'disabled';
        }

        if (!controllerState.upgradeEnabled && controllerState.mode === 'upgrade') {
          controllerState.mode = 'bundle';
        }

        renderCatalogPrices();
        syncUi();

        if (controllerState.queryGrantScrubbed) {
          setStatus(
            'For security, grant tokens in URL query parameters are ignored and removed. Paste your Episode 1 listen link or token directly into the upgrade field.',
            'error'
          );
        } else if (controllerState.checkoutMode === 'live') {
          setStatus(
            'Select your edition above and continue to Stripe Checkout. Your personal encrypted listen link is emailed right after payment.',
            'neutral'
          );
        } else if (controllerState.checkoutMode === 'test') {
          setStatus(
            'Stripe Test Mode is active for local staging verification — no real charges will be processed.',
            'neutral'
          );
        } else {
          setStatus(
            `Direct checkout is currently staged on the server pending final launch gates. Enjoy all five free episode samples above or write to ${defaultSupportEmail}.`,
            'neutral'
          );
        }

        return { ok: true, checkoutMode: controllerState.checkoutMode, data };
      } catch {
        controllerState.checkoutMode = 'error';
        renderCatalogPrices();
        syncUi();
        setStatus(
          `Could not reach the direct audiobook service right now. Please try again later or write to ${defaultSupportEmail}.`,
          'error'
        );
        return { ok: false, reason: 'network_error' };
      }
    }

    async function handleCheckoutSubmit(event) {
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      if (els.playerLink) els.playerLink.hidden = true;

      if (controllerState.inFlight) {
        return { ok: false, reason: 'in_flight' };
      }

      if (!apiBase || !fetchFn) {
        setStatus(
          `Direct streaming checkout is staged locally while final launch gates complete. Listen to all five free episode samples above or email ${defaultSupportEmail}.`,
          'neutral'
        );
        return { ok: false, staged: true, reason: 'staged_offline' };
      }

      if (controllerState.checkoutMode !== 'live' && controllerState.checkoutMode !== 'test') {
        setStatus(
          `Direct checkout is currently held on the server pending final launch gates. Enjoy all five free samples above or email ${defaultSupportEmail}.`,
          'neutral'
        );
        return { ok: false, staged: true, reason: 'checkout_disabled' };
      }

      const summary = computeSelectionSummary();
      if (!summary.valid || summary.skus.length === 0) {
        if (controllerState.mode === 'upgrade' && !controllerState.upgradeEnabled) {
          setStatus('The Episode 1 → Complete Bundle upgrade credit is not currently enabled.', 'error');
          return { ok: false, reason: 'upgrade_disabled' };
        }
        setStatus('Select at least one episode before continuing to checkout.', 'error');
        return { ok: false, reason: 'empty_selection' };
      }

      let grantToken = null;
      if (controllerState.mode === 'upgrade') {
        const rawGrant = els.upgradeGrantInput ? els.upgradeGrantInput.value : '';
        grantToken = extractGrantTokenInput(rawGrant);
        if (!grantToken) {
          setStatus(
            'Paste your Episode 1 personal listen link (https://audio.stephenfmontagnabooks.com/#grant=...) or grant token (starts with ent_...) to apply the upgrade credit.',
            'error'
          );
          if (els.upgradeGrantInput && typeof els.upgradeGrantInput.focus === 'function') {
            els.upgradeGrantInput.focus();
          }
          return { ok: false, reason: 'missing_upgrade_grant' };
        }
      }

      const emailCheck = evaluateEmailInputs();
      if (!emailCheck.ok) {
        updateEmailMatchHint({ showEmptyErrors: true });
        setStatus(emailCheck.message, 'error');
        if (emailCheck.focusTarget && typeof emailCheck.focusTarget.focus === 'function') {
          emailCheck.focusTarget.focus();
        }
        return { ok: false, reason: emailCheck.reason };
      }
      const customerEmail = emailCheck.email;

      const cartSignature = JSON.stringify({
        mode: controllerState.mode,
        skus: summary.skus,
        email: customerEmail.toLowerCase(),
        hasGrant: Boolean(grantToken),
      });
      if (controllerState.lastCartSignature !== cartSignature || !controllerState.lastIdempotencyKey) {
        controllerState.lastCartSignature = cartSignature;
        controllerState.lastIdempotencyKey = generateIdempotencyKey(cryptoObj);
      }

      // Strictly minimal payload: zero client price, currency, Stripe Price ID, or redirect URL fields.
      const payload = {
        skus: summary.skus,
        idempotencyKey: controllerState.lastIdempotencyKey,
      };
      if (customerEmail) {
        payload.customerEmail = customerEmail.toLowerCase();
      }

      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (grantToken) {
        headers.Authorization = `Bearer ${grantToken}`;
      }

      controllerState.inFlight = true;
      syncUi();
      setStatus('Creating your secure Stripe Checkout session…', 'neutral');

      try {
        const res = await fetchFn(`${apiBase}/api/checkout`, {
          method: 'POST',
          headers,
          cache: 'no-store',
          credentials: 'omit',
          body: JSON.stringify(payload),
        });

        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }

        if (!res.ok) {
          if (res.status >= 400 && res.status < 500) {
            resetIdempotency();
          }
          const errView = describeCheckoutError(res.status, data, {
            supportEmail: defaultSupportEmail,
            playerUrl: defaultPlayerUrl,
          });
          setStatus(errView.message, errView.isError ? 'error' : 'neutral');
          if (errView.showPlayerLink && els.playerLink) {
            els.playerLink.setAttribute('href', defaultPlayerUrl);
            els.playerLink.hidden = false;
          }
          return {
            ok: false,
            status: res.status,
            error: data && typeof data.error === 'string' ? data.error : null,
            data,
          };
        }

        if (
          !data ||
          data.ok !== true ||
          !isValidCheckoutSessionId(data.sessionId) ||
          !isValidStripeCheckoutUrl(data.checkoutUrl)
        ) {
          resetIdempotency();
          setStatus(
            `Checkout returned an unexpected redirect destination and was blocked for your security. Please contact ${defaultSupportEmail}.`,
            'error'
          );
          return { ok: false, reason: 'invalid_checkout_url' };
        }

        resetIdempotency();
        if (els.upgradeGrantInput) {
          els.upgradeGrantInput.value = '';
          els.upgradeGrantInput.type = 'password';
        }
        if (els.upgradeGrantToggle) {
          els.upgradeGrantToggle.setAttribute('aria-pressed', 'false');
          els.upgradeGrantToggle.textContent = 'Show';
        }
        setStatus('Redirecting securely to Stripe Checkout…', 'success');
        navigateFn(data.checkoutUrl);

        return {
          ok: true,
          mode: data.mode || controllerState.checkoutMode,
          sessionId: data.sessionId,
          checkoutUrl: data.checkoutUrl,
          totalCents: data.totalCents ?? null,
          skus: summary.skus,
        };
      } catch {
        setStatus(
          `Could not reach the checkout service right now. Please try again in a moment or write to ${defaultSupportEmail}.`,
          'error'
        );
        return { ok: false, reason: 'network_error' };
      } finally {
        controllerState.inFlight = false;
        syncUi();
      }
    }

    for (const btn of els.modeButtons) {
      listen(btn, 'click', () => {
        const nextMode = btn.dataset ? btn.dataset.skuMode : '';
        setMode(nextMode);
      });
    }

    for (const cb of els.episodeCheckboxes) {
      listen(cb, 'change', () => {
        const sku = (cb.value || '').trim();
        toggleEpisode(sku, Boolean(cb.checked));
      });
    }

    for (const pickBtn of els.epPickButtons) {
      listen(pickBtn, 'click', () => {
        const sku = pickBtn.dataset ? pickBtn.dataset.checkoutPickSku : '';
        if (!VALID_EPISODE_SET.has(sku)) return;
        if (controllerState.mode !== 'episodes') {
          controllerState.mode = 'episodes';
          controllerState.selectedEpisodes = new Set([sku]);
          resetIdempotency();
          syncUi();
        } else {
          toggleEpisode(sku);
        }
      });
    }

    if (els.switchToBundleBtn) {
      listen(els.switchToBundleBtn, 'click', () => setMode('bundle'));
    }

    if (els.upgradeGrantInput) {
      listen(els.upgradeGrantInput, 'input', resetIdempotency);
    }

    function clearEmailErrorStatusIfFixed() {
      if (els.statusMsg && els.statusMsg.classList && els.statusMsg.classList.contains('is-error')) {
        const chk = evaluateEmailInputs();
        if (chk.ok) {
          setStatus('Your email is confirmed — click Continue to Stripe Checkout when ready.', 'neutral');
        }
      }
    }

    if (els.buyerEmailInput) {
      listen(els.buyerEmailInput, 'input', () => {
        resetIdempotency();
        updateEmailMatchHint();
        clearEmailErrorStatusIfFixed();
      });
      listen(els.buyerEmailInput, 'blur', () => updateEmailMatchHint());
    }

    if (els.buyerEmailConfirmInput) {
      listen(els.buyerEmailConfirmInput, 'input', () => {
        resetIdempotency();
        updateEmailMatchHint();
        clearEmailErrorStatusIfFixed();
      });
      listen(els.buyerEmailConfirmInput, 'blur', () => updateEmailMatchHint());
    }

    if (els.upgradeGrantToggle && els.upgradeGrantInput) {
      listen(els.upgradeGrantToggle, 'click', () => {
        const reveal = els.upgradeGrantInput.type === 'password';
        els.upgradeGrantInput.type = reveal ? 'text' : 'password';
        els.upgradeGrantToggle.setAttribute('aria-pressed', String(reveal));
        els.upgradeGrantToggle.textContent = reveal ? 'Hide' : 'Show';
        els.upgradeGrantToggle.setAttribute('aria-label', reveal ? 'Hide grant token' : 'Show grant token');
      });
    }

    for (const recoverBtn of els.openRecoverBtns) {
      listen(recoverBtn, 'click', () => {
        if (onOpenRecover) {
          onOpenRecover();
        } else if (
          typeof globalObj === 'object' &&
          globalObj &&
          globalObj.MontagnaAudiobookCheckout &&
          globalObj.MontagnaAudiobookCheckout.activeController &&
          typeof globalObj.MontagnaAudiobookCheckout.activeController.openRecover === 'function'
        ) {
          globalObj.MontagnaAudiobookCheckout.activeController.openRecover();
        }
      });
    }

    if (els.form) {
      listen(els.form, 'submit', handleCheckoutSubmit);
    }

    async function start() {
      consumeInitialUrlIntent();
      renderCatalogPrices();
      syncUi();
      const result = await loadCatalog();
      if (controllerState.queryGrantScrubbed && !apiBase) {
        setStatus(
          'For security, grant tokens in URL query parameters are ignored and removed. Direct checkout is staged locally while final launch gates complete.',
          'error'
        );
      }
      return result;
    }

    function dispose() {
      controllerState.disposed = true;
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
      if (els.upgradeGrantInput) {
        els.upgradeGrantInput.value = '';
        els.upgradeGrantInput.type = 'password';
      }
    }

    return {
      apiBase,
      state: controllerState,
      start,
      loadCatalog,
      setMode,
      toggleEpisode,
      computeSelectionSummary,
      handleCheckoutSubmit,
      dispose,
    };
  }

  const exportsObj = {
    SESSION_ID_RE,
    GRANT_TOKEN_RE,
    BUNDLE_SKU,
    UPGRADE_BUNDLE_SKU,
    VALID_EPISODE_SKUS,
    MAX_POLL_ATTEMPTS,
    STORAGE_KEY,
    isValidCheckoutSessionId,
    isValidEmail,
    formatUsdCents,
    formatDurationMinutes,
    extractGrantTokenInput,
    isValidStripeCheckoutUrl,
    generateIdempotencyKey,
    describeCheckoutError,
    resolveCheckoutApiBase,
    resolveSafePlayerUrl,
    parseCheckoutReturnIntent,
    describeCheckoutStatus,
    createCheckoutHandoffController,
    createDirectCheckoutSelectorController,
  };

  if (typeof globalObj === 'object' && globalObj !== null) {
    globalObj.MontagnaAudiobookCheckout = exportsObj;
  }

  if (typeof document !== 'undefined') {
    const boot = () => {
      const handoffRoot = document.querySelector('[data-audiobook-checkout]');
      let handoffController = null;
      if (handoffRoot) {
        handoffController = createCheckoutHandoffController(handoffRoot);
        if (handoffController) {
          handoffController.start();
          if (typeof globalObj === 'object' && globalObj !== null) {
            globalObj.MontagnaAudiobookCheckout.activeController = handoffController;
          }
        }
      }

      const selectorRoot = document.querySelector('[data-audiobook-sku-selector]');
      if (selectorRoot) {
        const selectorController = createDirectCheckoutSelectorController(selectorRoot, {
          onOpenRecover: () => {
            if (handoffController) handoffController.openRecover();
          },
        });
        if (selectorController) {
          selectorController.start();
          if (typeof globalObj === 'object' && globalObj !== null) {
            globalObj.MontagnaAudiobookCheckout.activeSelectorController = selectorController;
          }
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
