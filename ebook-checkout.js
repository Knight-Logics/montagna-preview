'use strict';
/**
 * Live Direct eBook Storefront checkout, bundle selector, post-checkout confirmation,
 * and Turnstile-protected lost-link recovery controller for /ebooks/.
 *
 * Security & Privacy Guarantees:
 * - Server-authoritative pricing: NEVER submits prices, currencies, or redirect URLs.
 *   All pricing & Stripe Checkout URLs come strictly from `https://audio.stephenfmontagnabooks.com`.
 * - Strictly allowlists Stripe Checkout redirects to `https://checkout.stripe.com`.
 * - Scrubs `session_id` from browser URL via `history.replaceState` after saving to `sessionStorage`.
 * - Zero `innerHTML` with untrusted API strings; strictly `createElement` + `textContent`.
 * - Resets Cloudflare Turnstile widget on every recovery attempt.
 */
(function (globalObj) {
  const SESSION_ID_RE = /^cs_(?:test|live)_[a-zA-Z0-9_]{8,128}$/;
  const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}$/;
  const STORAGE_KEY = 'sfm_eb_checkout_session_v1';
  const STORAGE_TTL_MS = 30 * 60 * 1000;
  const MAX_POLL_ATTEMPTS = 24;
  const WIND_SLUGS = new Set(['birth-of-wind', 'the-wind-s-breathe', 'night-wind']);
  const SCORPION_SLUGS = new Set(['eagle-s-talon', 'the-scorpion-sting', 'daughter-of-the-scorpion']);

  function formatUsdCents(cents) {
    if (!Number.isInteger(cents) || cents <= 0) return null;
    return `$${(cents / 100).toFixed(2)}`;
  }

  function isValidEmail(val) {
    if (typeof val !== 'string') return false;
    const t = val.trim();
    return t.length > 0 && t.length <= 254 && !/[\r\n\0]/.test(t) && EMAIL_RE.test(t);
  }

  function isValidStripeUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
      const p = new URL(rawUrl.trim());
      return p.protocol === 'https:' && p.hostname.toLowerCase() === 'checkout.stripe.com' && !p.username && !p.password;
    } catch {
      return false;
    }
  }

  function resetTurnstile() {
    try {
      if (globalObj && globalObj.turnstile && typeof globalObj.turnstile.reset === 'function') {
        globalObj.turnstile.reset();
      }
    } catch {
      // Ignore if Turnstile widget not yet initialized.
    }
  }

  function generateIdemKey() {
    const bytes = new Uint8Array(16);
    if (globalObj && globalObj.crypto && typeof globalObj.crypto.getRandomValues === 'function') {
      globalObj.crypto.getRandomValues(bytes);
    }
    return 'sfm_eb_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function boot() {
    const doc = globalObj.document;
    if (!doc) return;

    const handoffEl = doc.querySelector('#ebook-checkout-handoff[data-ebook-checkout]');
    const selectorEl = doc.querySelector('#direct-ebook-checkout [data-ebook-selector]');
    if (!handoffEl && !selectorEl) return;

    const apiBase = ((selectorEl || handoffEl).getAttribute('data-api-base') || '').trim().replace(/\/+$/, '');
    const libraryUrl = ((selectorEl || handoffEl).getAttribute('data-library-url') || 'https://audio.stephenfmontagnabooks.com/ebooks/').trim();
    const supportEmail = ((selectorEl || handoffEl).getAttribute('data-support-email') || 'contact@stephenfmontagnabooks.com').trim();

    // ----- 1. Post-checkout handoff & lost-link recovery -----
    const hBadge = handoffEl ? handoffEl.querySelector('[data-checkout-badge]') : null;
    const hTitle = handoffEl ? handoffEl.querySelector('[data-checkout-title]') : null;
    const hLead = handoffEl ? handoffEl.querySelector('[data-checkout-lead]') : null;
    const hBooksWrap = handoffEl ? handoffEl.querySelector('[data-checkout-books-wrap]') : null;
    const hBooksList = handoffEl ? handoffEl.querySelector('[data-checkout-books]') : null;
    const hDetail = handoffEl ? handoffEl.querySelector('[data-checkout-detail]') : null;
    const hLibLink = handoffEl ? handoffEl.querySelector('[data-checkout-library-link]') : null;
    const hRetryBtn = handoffEl ? handoffEl.querySelector('[data-checkout-retry]') : null;
    const hDismiss = handoffEl ? handoffEl.querySelector('[data-checkout-dismiss]') : null;
    const hResendBox = handoffEl ? handoffEl.querySelector('[data-checkout-resend-box]') : null;
    const hResendForm = handoffEl ? handoffEl.querySelector('[data-checkout-resend-form]') : null;
    const hResendEmail = handoffEl ? handoffEl.querySelector('[data-checkout-resend-email]') : null;
    const hResendSubmit = handoffEl ? handoffEl.querySelector('[data-checkout-resend-submit]') : null;
    const hResendStatus = handoffEl ? handoffEl.querySelector('[data-checkout-resend-status]') : null;

    let activeSessionId = '';
    let pollTimer = null;
    let pollCount = 0;

    function clearPoll() {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    }

    function openRecoveryPanel() {
      if (!handoffEl) return;
      clearPoll();
      handoffEl.hidden = false;
      if (hBadge) hBadge.textContent = 'LIBRARY RECOVERY';
      if (hTitle) hTitle.textContent = 'Recover your personal eBook library link';
      if (hLead) hLead.textContent = 'Enter the email address used at Stripe Checkout and complete the quick security check below to receive a fresh personal download link.';
      if (hBooksWrap) hBooksWrap.hidden = true;
      if (hDetail) hDetail.textContent = '';
      if (hLibLink) hLibLink.hidden = false;
      if (hRetryBtn) hRetryBtn.hidden = true;
      if (hResendBox) {
        hResendBox.hidden = false;
        hResendBox.open = true;
      }
      handoffEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (hResendEmail) hResendEmail.focus();
    }

    function renderStatusBooks(ebooks) {
      if (!hBooksWrap || !hBooksList) return;
      hBooksList.textContent = '';
      if (!Array.isArray(ebooks) || ebooks.length === 0) {
        hBooksWrap.hidden = true;
        return;
      }
      for (const bk of ebooks) {
        const li = doc.createElement('li');
        li.textContent = bk.title + (bk.seriesLabel ? ` (${bk.seriesLabel})` : '');
        hBooksList.append(li);
      }
      hBooksWrap.hidden = false;
    }

    async function pollCheckoutStatus() {
      if (!activeSessionId || !apiBase || !handoffEl) return;
      pollCount += 1;
      try {
        const res = await fetch(`${apiBase}/api/checkout/status?session_id=${encodeURIComponent(activeSessionId)}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'omit',
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          if (hBadge) hBadge.textContent = 'CHECKOUT STATUS';
          if (hTitle) hTitle.textContent = 'We could not verify that session yet.';
          if (hLead) hLead.textContent = `Check your email for your personal eBook library link, or request a fresh link below.`;
          if (hRetryBtn) hRetryBtn.hidden = false;
          if (hResendBox) hResendBox.hidden = false;
          return;
        }
        if (data.state === 'fulfilled') {
          clearPoll();
          try { sessionStorage.removeItem(STORAGE_KEY); } catch {}
          handoffEl.dataset.tone = 'success';
          if (hBadge) hBadge.textContent = 'ORDER CONFIRMED · EBOOKS UNLOCKED';
          if (hTitle) hTitle.textContent = 'Your personal eBook library link is on the way!';
          if (hLead) {
            hLead.textContent = data.emailSent
              ? 'We just emailed your personal library link from audio@stephenfmontagnabooks.com. Check your Inbox and Junk/Spam folder, then click the link in your email to download your watermarked EPUB file(s) for Kindle, Apple Books, or Kobo.'
              : 'Your order is confirmed! Your personal download link email from audio@stephenfmontagnabooks.com is being dispatched — check your Inbox and Junk/Spam folder shortly.';
          }
          renderStatusBooks(data.ebooks);
          if (hDetail) {
            hDetail.textContent = `Don’t see your email from audio@stephenfmontagnabooks.com within 2 minutes? Use the Turnstile Resend recovery form right below, or email ${supportEmail} if you entered an incorrect email address. To read on Kindle, upload your downloaded .epub file via Send to Kindle or email it to your @kindle.com address.`;
          }
          if (hLibLink) {
            hLibLink.href = data.ebookLibraryUrl || libraryUrl;
            hLibLink.hidden = false;
          }
          if (hRetryBtn) hRetryBtn.hidden = true;
          if (hResendBox) {
            hResendBox.hidden = false;
            hResendBox.open = true;
          }
          return;
        }
        if (data.state === 'revoked') {
          clearPoll();
          if (hBadge) hBadge.textContent = 'ORDER REFUNDED';
          if (hTitle) hTitle.textContent = 'This digital edition license is no longer active.';
          if (hLead) hLead.textContent = `Contact ${supportEmail} if you have questions about your order.`;
          return;
        }
        if (hBadge) hBadge.textContent = 'FINALIZING ORDER';
        if (hTitle) hTitle.textContent = 'Confirming payment and preparing your eBook library…';
        if (hLead) hLead.textContent = 'Usually takes 2–5 seconds after Stripe Checkout.';
        if (pollCount < MAX_POLL_ATTEMPTS) {
          pollTimer = setTimeout(pollCheckoutStatus, data.pollIntervalMs || 2500);
        } else if (hRetryBtn) {
          hRetryBtn.hidden = false;
          if (hResendBox) hResendBox.hidden = false;
        }
      } catch {
        if (hRetryBtn) hRetryBtn.hidden = false;
        if (hResendBox) hResendBox.hidden = false;
      }
    }

    if (hDismiss) {
      hDismiss.addEventListener('click', () => {
        clearPoll();
        handoffEl.hidden = true;
      });
    }
    if (hRetryBtn) {
      hRetryBtn.addEventListener('click', () => {
        pollCount = 0;
        pollCheckoutStatus();
      });
    }
    if (hResendForm) {
      hResendForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (!apiBase || !hResendEmail || !hResendStatus) return;
        const email = hResendEmail.value.trim();
        if (!isValidEmail(email)) {
          hResendStatus.textContent = 'Please enter a valid email address.';
          return;
        }
        const tsInp = hResendForm.querySelector('input[name="cf-turnstile-response"]');
        const turnstileToken = tsInp && typeof tsInp.value === 'string' ? tsInp.value.trim() : '';
        if (hResendSubmit) hResendSubmit.disabled = true;
        try {
          const res = await fetch(`${apiBase}/api/access/resend`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            cache: 'no-store',
            credentials: 'omit',
            body: JSON.stringify({ email, turnstileToken }),
          });
          let data = {};
          try { data = await res.json(); } catch {}
          resetTurnstile();
          if (res.status === 202 && data.accepted) {
            hResendStatus.textContent = data.message || 'If an active purchase matches that email, a fresh personal library link will arrive shortly.';
            hResendForm.reset();
          } else if (res.status === 403 && (data.error === 'TURNSTILE_REQUIRED' || data.error === 'TURNSTILE_VERIFICATION_FAILED')) {
            hResendStatus.textContent = `Please complete the Cloudflare Turnstile check before requesting a link, or email ${supportEmail}.`;
          } else if (res.status === 429) {
            hResendStatus.textContent = 'Too many recovery requests. Please wait a few minutes and try again.';
          } else {
            hResendStatus.textContent = `Recovery request could not be completed (${data.error || res.status}).`;
          }
        } catch {
          resetTurnstile();
          hResendStatus.textContent = `Could not reach the recovery service right now. Please email ${supportEmail}.`;
        } finally {
          if (hResendSubmit) hResendSubmit.disabled = false;
        }
      });
    }

    // Handle ?checkout=success / ?checkout=cancelled return intent
    const urlParams = new URLSearchParams(globalObj.location.search || '');
    const checkoutParam = (urlParams.get('checkout') || '').trim().toLowerCase();
    const rawSessionId = (urlParams.get('session_id') || '').trim();
    const preselectSlug = (urlParams.get('book') || '').trim().toLowerCase();

    if (checkoutParam === 'success' && SESSION_ID_RE.test(rawSessionId) && handoffEl) {
      activeSessionId = rawSessionId;
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionId: rawSessionId, ts: Date.now() }));
        const cleanParams = new URLSearchParams(globalObj.location.search || '');
        cleanParams.delete('checkout');
        cleanParams.delete('session_id');
        const nextSearch = cleanParams.toString() ? `?${cleanParams.toString()}` : '';
        globalObj.history.replaceState(null, '', globalObj.location.pathname + nextSearch + globalObj.location.hash);
      } catch {}
      handoffEl.hidden = false;
      pollCheckoutStatus();
    } else if (checkoutParam === 'cancelled' && handoffEl) {
      try {
        const cleanParams = new URLSearchParams(globalObj.location.search || '');
        cleanParams.delete('checkout');
        const nextSearch = cleanParams.toString() ? `?${cleanParams.toString()}` : '';
        globalObj.history.replaceState(null, '', globalObj.location.pathname + nextSearch + globalObj.location.hash);
      } catch {}
      handoffEl.hidden = false;
      if (hBadge) hBadge.textContent = 'CHECKOUT CANCELLED';
      if (hTitle) hTitle.textContent = 'No charge was made.';
      if (hLead) hLead.textContent = 'Choose any individual eBook or bundle below whenever you are ready.';
    } else if (handoffEl) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
        if (saved && SESSION_ID_RE.test(saved.sessionId) && Date.now() - saved.ts < STORAGE_TTL_MS) {
          activeSessionId = saved.sessionId;
          handoffEl.hidden = false;
          pollCheckoutStatus();
        }
      } catch {}
    }

    // ----- 2. Live Bundle & Individual eBook Selector -----
    if (!selectorEl) return;

    const statusBadge = selectorEl.querySelector('[data-ebook-status-badge]');
    const modeBtns = Array.from(selectorEl.querySelectorAll('[data-ebook-mode]'));
    const panels = Array.from(selectorEl.querySelectorAll('[data-ebook-panel]'));
    const checkboxes = Array.from(selectorEl.querySelectorAll('input[data-ebook-checkbox]'));
    const quickPickBtns = Array.from(doc.querySelectorAll('[data-ebook-pick]'));
    const recoverBtns = Array.from(doc.querySelectorAll('[data-ebook-open-recover]'));
    const nudgeBox = selectorEl.querySelector('[data-ebook-nudge]');
    const nudgeText = selectorEl.querySelector('[data-ebook-nudge-text]');
    const nudgeBtn = selectorEl.querySelector('[data-ebook-nudge-apply]');
    const summaryTitle = selectorEl.querySelector('[data-ebook-summary-title]');
    const summaryMeta = selectorEl.querySelector('[data-ebook-summary-meta]');
    const summaryTotal = selectorEl.querySelector('[data-ebook-summary-total]');
    const buyerEmailInp = selectorEl.querySelector('#ebook-buyer-email');
    const buyerEmailConfirmInp = selectorEl.querySelector('#ebook-buyer-email-confirm, [data-ebook-buyer-email-confirm]');
    const emailMatchHint = selectorEl.querySelector('[data-ebook-email-match-hint]');
    const submitBtn = selectorEl.querySelector('#ebook-checkout-submit');
    const statusMsg = selectorEl.querySelector('#ebook-checkout-status');
    const checkoutForm = selectorEl.querySelector('#direct-ebook-form');

    function setCheckoutStatus(message, isError = false) {
      if (!statusMsg) return;
      statusMsg.textContent = message;
      statusMsg.classList.toggle('is-error', Boolean(isError));
    }

    function setInputState(inputEl, { match = false, mismatch = false } = {}) {
      if (!inputEl) return;
      inputEl.classList.toggle('is-match', Boolean(match));
      inputEl.classList.toggle('is-mismatch', Boolean(mismatch));
      inputEl.setAttribute('aria-invalid', mismatch ? 'true' : 'false');
    }

    function setEmailMatchHint(message, state = 'neutral') {
      if (!emailMatchHint) return;
      emailMatchHint.textContent = message;
      emailMatchHint.classList.toggle('is-match', state === 'match');
      emailMatchHint.classList.toggle('is-mismatch', state === 'mismatch');
    }

    function updateEmailMatchHint({ showEmptyErrors = false } = {}) {
      if (!buyerEmailConfirmInp) return;
      const rawEmail = buyerEmailInp ? buyerEmailInp.value.trim() : '';
      const rawConfirm = buyerEmailConfirmInp.value.trim();

      if (!rawEmail && !rawConfirm) {
        if (showEmptyErrors) {
          setInputState(buyerEmailInp, { mismatch: true });
          setInputState(buyerEmailConfirmInp, { mismatch: false });
          setEmailMatchHint('Please enter your delivery email address in both boxes before continuing.', 'mismatch');
        } else {
          setInputState(buyerEmailInp, {});
          setInputState(buyerEmailConfirmInp, {});
          setEmailMatchHint(
            'Enter your email twice so we pre-fill Stripe Checkout and send your personal EPUB download link to the right inbox.',
            'neutral'
          );
        }
        return;
      }

      if (!rawEmail && rawConfirm) {
        setInputState(buyerEmailInp, { mismatch: true });
        setInputState(buyerEmailConfirmInp, { mismatch: true });
        setEmailMatchHint('Emails do not match — please check spelling', 'mismatch');
        return;
      }

      if (!isValidEmail(rawEmail)) {
        setInputState(buyerEmailInp, { mismatch: Boolean(rawConfirm || showEmptyErrors) });
        setInputState(buyerEmailConfirmInp, { mismatch: Boolean(rawConfirm) });
        setEmailMatchHint(
          rawConfirm || showEmptyErrors
            ? 'Please enter a valid email address (for example, name@example.com).'
            : 'Keep typing a valid delivery email address (for example, name@example.com).',
          rawConfirm || showEmptyErrors ? 'mismatch' : 'neutral'
        );
        return;
      }

      if (!rawConfirm) {
        setInputState(buyerEmailInp, {});
        setInputState(buyerEmailConfirmInp, { mismatch: showEmptyErrors });
        setEmailMatchHint(
          showEmptyErrors
            ? 'Please re-enter your email in Confirm Delivery Email to prevent typos.'
            : 'Now re-enter the same email in Confirm Delivery Email to verify spelling.',
          showEmptyErrors ? 'mismatch' : 'neutral'
        );
        return;
      }

      if (rawEmail.toLowerCase() === rawConfirm.toLowerCase()) {
        setInputState(buyerEmailInp, { match: true });
        setInputState(buyerEmailConfirmInp, { match: true });
        setEmailMatchHint('✓ Emails match — your personal link will be sent here', 'match');
      } else {
        setInputState(buyerEmailInp, {});
        setInputState(buyerEmailConfirmInp, { mismatch: true });
        setEmailMatchHint('Emails do not match — please check spelling', 'mismatch');
      }
    }

    function evaluateEmailInputs() {
      const rawEmail = buyerEmailInp ? buyerEmailInp.value.trim() : '';

      // Backward compatibility if confirm input is absent
      if (!buyerEmailConfirmInp) {
        if (rawEmail && !isValidEmail(rawEmail)) {
          return {
            ok: false,
            focusTarget: buyerEmailInp,
            message: 'Please enter a valid email address or leave the email field blank.',
          };
        }
        return { ok: true, email: rawEmail ? rawEmail.toLowerCase() : '' };
      }

      const rawConfirm = buyerEmailConfirmInp.value.trim();
      if (!rawEmail) {
        return {
          ok: false,
          focusTarget: buyerEmailInp,
          message: 'Please enter your delivery email address so we know where to send your personal EPUB download link.',
        };
      }
      if (!isValidEmail(rawEmail)) {
        return {
          ok: false,
          focusTarget: buyerEmailInp,
          message: 'Please enter a valid delivery email address (for example, name@example.com).',
        };
      }
      if (!rawConfirm) {
        return {
          ok: false,
          focusTarget: buyerEmailConfirmInp,
          message: 'Please re-enter your email in the Confirm Delivery Email box to prevent typos.',
        };
      }
      if (rawEmail.toLowerCase() !== rawConfirm.toLowerCase()) {
        return {
          ok: false,
          focusTarget: buyerEmailConfirmInp,
          message: 'Emails do not match — please check spelling in both email boxes before continuing.',
        };
      }
      return { ok: true, email: rawEmail.toLowerCase() };
    }

    function clearEmailErrorStatusIfFixed() {
      if (statusMsg && statusMsg.classList && statusMsg.classList.contains('is-error')) {
        const chk = evaluateEmailInputs();
        if (chk.ok) {
          setCheckoutStatus('Your email is confirmed — click Continue to Stripe Checkout when ready.', false);
        }
      }
    }

    if (buyerEmailInp) {
      buyerEmailInp.addEventListener('input', () => {
        updateEmailMatchHint();
        clearEmailErrorStatusIfFixed();
      });
      buyerEmailInp.addEventListener('blur', () => updateEmailMatchHint());
    }
    if (buyerEmailConfirmInp) {
      buyerEmailConfirmInp.addEventListener('input', () => {
        updateEmailMatchHint();
        clearEmailErrorStatusIfFixed();
      });
      buyerEmailConfirmInp.addEventListener('blur', () => updateEmailMatchHint());
    }

    let catalog = null;
    let activeMode = 'vault';
    let nudgeTargetMode = 'vault';
    let submitting = false;

    const priceMap = new Map();
    function getPriceCents(sku, fallback) {
      return priceMap.has(sku) ? priceMap.get(sku) : fallback;
    }

    function setMode(mode) {
      activeMode = mode;
      for (const b of modeBtns) {
        b.setAttribute('aria-pressed', String(b.getAttribute('data-ebook-mode') === mode));
      }
      for (const p of panels) {
        p.hidden = p.getAttribute('data-ebook-panel') !== mode;
      }
      updateSummary();
    }

    function selectedIndividualSkus() {
      return checkboxes.filter((cb) => cb.checked).map((cb) => cb.value);
    }

    function updateSummary() {
      const liveReady = Boolean(catalog && catalog.livePaymentsEnabled);
      let skus = [];
      let totalCents = 0;
      let titleText = '';
      let metaText = '';

      if (nudgeBox) nudgeBox.hidden = true;

      if (activeMode === 'vault') {
        skus = ['ebook-complete-21'];
        totalCents = getPriceCents('ebook-complete-21', 7999);
        titleText = 'Complete 21-Book Digital Vault';
        metaText = 'All 21 unabridged EPUB 3 novels · Save $45.80 vs buying individually';
      } else if (activeMode === 'wind') {
        skus = ['ebook-wind-trilogy'];
        totalCents = getPriceCents('ebook-wind-trilogy', 1499);
        titleText = 'The Wind Trilogy (3 eBooks)';
        metaText = "Birth of Wind, The Wind's Breathe & Night Wind · Save $2.98";
      } else if (activeMode === 'scorpion') {
        skus = ['ebook-scorpion-trilogy'];
        totalCents = getPriceCents('ebook-scorpion-trilogy', 1499);
        titleText = 'The Scorpion Trilogy (3 eBooks)';
        metaText = "Eagle's Talon, The Scorpion Sting & Daughter of the Scorpion · Save $2.98";
      } else {
        skus = selectedIndividualSkus();
        const slugs = skus.map((s) => s.replace(/^ebook-/, ''));
        for (const s of skus) totalCents += getPriceCents(s, 599);
        if (skus.length === 0) {
          titleText = 'Select one or more novels';
          metaText = 'Check any title above to build your personal EPUB order';
        } else if (skus.length === 1) {
          const cb = checkboxes.find((c) => c.value === skus[0]);
          titleText = `${cb ? cb.getAttribute('data-book-title') : skus[0]} (Direct eBook)`;
          metaText = '1 unabridged EPUB 3 novel · Kindle, Apple Books & Kobo compatible';
        } else {
          titleText = `${skus.length} Individual eBooks Selected`;
          metaText = 'Unabridged EPUB 3 novels · Instant personal download link via email';
        }

        // Smart bundle savings nudge
        const allWindChecked = slugs.filter((s) => WIND_SLUGS.has(s)).length === 3 && slugs.length === 3;
        const allScorpionChecked = slugs.filter((s) => SCORPION_SLUGS.has(s)).length === 3 && slugs.length === 3;
        if (nudgeBox && nudgeText && nudgeBtn) {
          if (skus.length >= 14 && totalCents > getPriceCents('ebook-complete-21', 7999)) {
            nudgeTargetMode = 'vault';
            nudgeText.textContent = `You selected ${skus.length} books (${formatUsdCents(totalCents)}). Get ALL 21 novels in the Complete Digital Vault for just ${formatUsdCents(getPriceCents('ebook-complete-21', 7999))}!`;
            nudgeBtn.textContent = 'Switch to Complete 21-Book Vault ($79.99)';
            nudgeBox.hidden = false;
          } else if (allWindChecked) {
            nudgeTargetMode = 'wind';
            nudgeText.textContent = 'Save $2.98 with The Wind Trilogy 3-Book eBook Bundle ($14.99 instead of $17.97)!';
            nudgeBtn.textContent = 'Switch to Wind Trilogy Bundle ($14.99)';
            nudgeBox.hidden = false;
          } else if (allScorpionChecked) {
            nudgeTargetMode = 'scorpion';
            nudgeText.textContent = 'Save $2.98 with The Scorpion Trilogy 3-Book eBook Bundle ($14.99 instead of $17.97)!';
            nudgeBtn.textContent = 'Switch to Scorpion Trilogy Bundle ($14.99)';
            nudgeBox.hidden = false;
          }
        }
      }

      if (summaryTitle) summaryTitle.textContent = titleText;
      if (summaryMeta) summaryMeta.textContent = metaText;
      if (summaryTotal) summaryTotal.textContent = totalCents > 0 ? `${formatUsdCents(totalCents)} USD` : '—';

      if (submitBtn) {
        if (!liveReady) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Loading Live Checkout…';
        } else if (skus.length === 0) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Select at Least One eBook';
        } else if (submitting) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Connecting to Stripe Checkout…';
        } else {
          submitBtn.disabled = false;
          submitBtn.textContent = `Continue to Stripe Checkout — ${formatUsdCents(totalCents)}`;
        }
      }
    }

    for (const b of modeBtns) {
      b.addEventListener('click', () => setMode(b.getAttribute('data-ebook-mode') || 'vault'));
    }
    for (const cb of checkboxes) {
      cb.addEventListener('change', updateSummary);
    }
    if (nudgeBtn) {
      nudgeBtn.addEventListener('click', () => setMode(nudgeTargetMode));
    }
    for (const btn of recoverBtns) {
      btn.addEventListener('click', openRecoveryPanel);
    }
    for (const btn of quickPickBtns) {
      btn.addEventListener('click', () => {
        const slug = btn.getAttribute('data-ebook-pick') || '';
        const targetSku = `ebook-${slug}`;
        for (const cb of checkboxes) {
          cb.checked = cb.value === targetSku;
        }
        setMode('individual');
        selectorEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    if (preselectSlug) {
      const targetSku = `ebook-${preselectSlug}`;
      const found = checkboxes.find((cb) => cb.value === targetSku);
      if (found) {
        for (const cb of checkboxes) cb.checked = cb.value === targetSku;
        setMode('individual');
      }
    }

    if (checkoutForm) {
      checkoutForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (submitting || !apiBase || !catalog || !catalog.livePaymentsEnabled) return;
        let skus = [];
        if (activeMode === 'vault') skus = ['ebook-complete-21'];
        else if (activeMode === 'wind') skus = ['ebook-wind-trilogy'];
        else if (activeMode === 'scorpion') skus = ['ebook-scorpion-trilogy'];
        else skus = selectedIndividualSkus();

        if (skus.length === 0) {
          setCheckoutStatus('Select at least one eBook to continue.', true);
          return;
        }

        const emailCheck = evaluateEmailInputs();
        if (!emailCheck.ok) {
          updateEmailMatchHint({ showEmptyErrors: true });
          setCheckoutStatus(emailCheck.message, true);
          if (emailCheck.focusTarget && typeof emailCheck.focusTarget.focus === 'function') {
            emailCheck.focusTarget.focus();
          }
          return;
        }

        const payload = { skus, idempotencyKey: generateIdemKey() };
        if (emailCheck.email) {
          payload.customerEmail = emailCheck.email;
        }

        submitting = true;
        updateSummary();
        setCheckoutStatus('Creating secure Stripe Checkout session…', false);
        try {
          const res = await fetch(`${apiBase}/api/checkout`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            cache: 'no-store',
            credentials: 'omit',
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok || !data.ok || !isValidStripeUrl(data.checkoutUrl)) {
            submitting = false;
            updateSummary();
            setCheckoutStatus(`Checkout could not be started (${data.error || res.status}). Please try again or email ${supportEmail}.`, true);
            return;
          }
          globalObj.location.assign(data.checkoutUrl);
        } catch {
          submitting = false;
          updateSummary();
          setCheckoutStatus(`Network error reaching checkout service. Please try again or email ${supportEmail}.`, true);
        }
      });
    }

    // Hydrate live catalog from Worker
    if (apiBase) {
      fetch(`${apiBase}/api/ebooks/catalog`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'omit',
      })
        .then((r) => r.json())
        .then((data) => {
          catalog = data;
          for (const b of data.bundles || []) priceMap.set(b.sku, b.priceCents);
          for (const bk of data.books || []) priceMap.set(bk.sku, bk.priceCents);

          for (const el of selectorEl.querySelectorAll('[data-ebook-price]')) {
            const sku = el.getAttribute('data-ebook-price');
            if (sku === 'individual-unit') {
              el.textContent = `${formatUsdCents(599)} / book`;
            } else if (priceMap.has(sku)) {
              el.textContent = formatUsdCents(priceMap.get(sku));
            }
          }
          if (statusBadge) {
            statusBadge.textContent = data.livePaymentsEnabled ? 'DIRECT EBOOKS · LIVE' : 'EBOOKS · STAGED';
          }
          if (statusMsg) {
            statusMsg.textContent = data.livePaymentsEnabled
              ? 'Choose any bundle or individual title above and continue to Stripe Checkout. Your personal EPUB library link is emailed immediately after payment.'
              : 'Direct eBook checkout is staged locally.';
          }
          updateSummary();
        })
        .catch(() => {
          if (statusBadge) statusBadge.textContent = 'CHECKOUT TEMPORARILY UNAVAILABLE';
          if (statusMsg) statusMsg.textContent = `Could not load live pricing right now. Please refresh or email ${supportEmail}.`;
        });
    }
  }

  if (globalObj.document && globalObj.document.readyState === 'loading') {
    globalObj.document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(typeof window !== 'undefined' ? window : globalThis);
