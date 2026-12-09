// ==UserScript==
// @name         Exeygo Helper — fork v4 (Continue → Human check → destination)
// @namespace    exg.fork.local
// @version      4.1.0
// @description  Fork of "Exeygo Helper 3.1.0". Drops the global timer / window.open / Function.prototype.toString / getComputedStyle tampering that can leave the human-check step spinning, adds a hook registry with full restore, a signal-based stage detector, a multi-source destination resolver and an on-page diagnostics API (window.__EXG). v4.1.0: final-page destination resolver for unlisted hosts, legacy #go-link gate, manual-recovery navigation, gentler captcha submit.
// @author       fork
// @license      MIT
// @match        *://exe.io/*
// @match        *://*.exe.io/*
// @match        *://exey.io/*
// @match        *://*.exey.io/*
// @match        *://exeygo.com/*
// @match        *://*.exeygo.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

/*
 * fork v4.1.0 — live-tested against exeygo.com/ENGa1uRZ (step 1 auto-clicked
 * in ~2s; step 2 correctly waited for the human tick in a headless browser)
 * --------------------------------------------------------------------------
 *   - final-page resolver: once no ladder/captcha gate remains, a visible
 *     CTA anchor (.lp-card / #link-view) or a known file-host anchor is
 *     followed even when its host is not on the allowlist — real destinations
 *     are arbitrary hosts (a captured sample target was google.com). Any
 *     other external anchor is offered via the HUD chip / Alt+G for a manual
 *     click instead of being auto-navigated to.
 *   - legacy form#go-link / #go-submit ("Get Link") recognised as a gate form
 *   - go() recovery: HUD open / Alt+G / __EXG.go are manual-trusted and reset
 *     the done latch, so a silently blocked location.replace() (which does
 *     not throw) is no longer a dead end — the offer button actually works
 *   - captcha submit: waits for the site to actually release the button (up
 *     to 4s) before falling back to requestSubmit(); retries at 5s instead of
 *     2.5s because the ladder's guardSubmit re-checks adblock asynchronously
 *     and re-posting inside that window can double-POST the token; scrolls
 *     to the widget once when entering the interactive state, off-view only,
 *     instead of smooth-scrolling every tick
 *   - destination scans throttle to 1.2s while they keep finding nothing;
 *     the one-shot inline-script scan may re-run after 5s if it found
 *     nothing; _token / *-response inputs are skipped by the DOM resolver
 *   - pageshow (bfcache) listener registered once, not once per boot
 *
 * fork v4.0.0 — changelog against upstream v3.1.0
 * --------------------------------------------------------------------------
 * REMOVED (each was a live risk, see the "why" next to it)
 *   - global Function.prototype.toString patch
 *         breaks framework feature-detection and is a bot fingerprint
 *   - global setTimeout/setInterval compression
 *         rewrote Turnstile polling and the site's own retry timers
 *   - window.open returning null
 *         interactive widgets use it; a null return can wedge the challenge
 *   - stopImmediatePropagation on visibilitychange / blur
 *         the widget polls those events to decide when it is visible
 *   - getComputedStyle Proxy + HTMLElement metric overrides, unconditional
 *         corrupted layout math for normal content and was trivial to detect
 *   - 4x Continue clicks plus a forced requestSubmit()
 *         double-POSTed step 1 and tripped the "disable adblock" wall
 *
 * ADDED
 *   - hook registry: every patch registers an undo; restoreAll() runs on
 *     success, on give-up and on pagehide
 *   - signal-based stage detector instead of two hard-coded element ids
 *   - destination resolvers: query string, DOM anchors, form[action],
 *     meta refresh, page globals and inline scripts (bounded), all with
 *     UTF-8 base64 decoding instead of latin-1 atob()
 *   - __EXG.diag() / __EXG.selftest() so the flow can be tuned on a real page
 *   - clickable HUD chip plus Alt+G, so a blocked navigation is recoverable
 *
 * VERIFIED AGAINST (live 2026-12 capture of /u3nVOS, steps 1 and 2)
 *   - step 1: #free-submit-form > #submit-button[data-ladder-release], held
 *     by the ladder through data-held-by/data-busy-by until its countdown
 *     ends; the "Please wait" / "Continue" labels are two spans in one button
 *   - step 2: the same form plus #turnstile-container[data-captcha], an
 *     explicit Cloudflare Turnstile. The page installs a capture-phase submit
 *     listener that prevents every post while that state is not "solved", and
 *     its own release() re-enables the button. The script follows that state
 *     and submits once, after a short settle, instead of racing the release.
 *
 * NOT CHANGED ON PURPOSE
 *   - the human check is solved by a human; this script only waits for the
 *     token and submits it once
 *   - if the site enforces its ad gate server-side, the script stops cleanly
 *     and says so instead of fighting it
 */

(function () {
    'use strict';

    if (window.top !== window.self) { return; }
    if (window.__EXG_FORK__) { return; }
    window.__EXG_FORK__ = true;

    /* ======================================================================
     * 0. Config
     * ====================================================================== */
    const CFG = {
        version: '4.1.0',
        fastTimers: false,      // opt-in: upstream default, kept off here
        blockAds: false,        // opt-in: blocking ad scripts trips the gate
        appeaseBait: false,     // opt-in: faking the bait element metrics
        submitRetryMs: 2500,
        captchaRetryMs: 5000,   // > the ladder guard's async adblock re-check
        captchaReadyWaitMs: 4000,
        scanMinMs: 1200,        // empty destination scans throttle to this
        scriptRescanMs: 5000,
        maxClicks: 2,
        captchaHintMs: 9000,
        tickMs: 350,
        maxAgeMs: 60000,
        restoreOnExit: true
    };

    try {
        if (/[?&]exg=debug(?:&|$)/.test(location.search)) { CFG.debug = true; }
        if (window.localStorage && localStorage.getItem('exgDebug') === '1') { CFG.debug = true; }
    } catch (e) {}

    /* ======================================================================
     * 1. Native references
     * ====================================================================== */
    const _setTimeout = window.setTimeout.bind(window);
    const _clearTimeout = window.clearTimeout.bind(window);
    const _getComputedStyle = window.getComputedStyle.bind(window);
    const _createElement = Document.prototype.createElement;
    const _MutationObserver = window.MutationObserver;

    const NATIVE = 'function () { [native code] }';

    /*
     * Disguise a wrapper without touching Function.prototype. Only the
     * function object itself gets an own toString, so everything else in the
     * page keeps its real behaviour. Function.prototype.toString.call(fn)
     * still reveals the wrapper -- that is an accepted trade-off.
     */
    function masquerade(fn, name) {
        try {
            Object.defineProperty(fn, 'toString', {
                value: function () { return NATIVE; },
                configurable: true
            });
            Object.defineProperty(fn, 'name', { value: name, configurable: true });
        } catch (e) {}
        return fn;
    }

    /* ======================================================================
     * 2. Hook registry
     * ====================================================================== */
    const hooks = [];
    let restored = false;

    function addHook(undo) {
        if (typeof undo === 'function') { hooks.push(undo); }
    }

    function restoreAll() {
        if (restored) { return; }
        restored = true;
        while (hooks.length) {
            const undo = hooks.pop();
            try { undo(); } catch (e) {}
        }
        log('all hooks restored');
    }

    function patch(obj, prop, descriptor) {
        let orig;
        try { orig = Object.getOwnPropertyDescriptor(obj, prop); } catch (e) { return false; }
        try { Object.defineProperty(obj, prop, descriptor); } catch (e) { return false; }
        addHook(function () {
            try {
                if (orig) {
                    Object.defineProperty(obj, prop, orig);
                } else {
                    delete obj[prop];
                }
            } catch (e) {}
        });
        return true;
    }

    /* ======================================================================
     * 3. Utils
     * ====================================================================== */
    function now() { return Date.now(); }

    function log() {
        if (!CFG.debug) { return; }
        try { console.log.apply(console, ['[exg]'].concat(Array.prototype.slice.call(arguments))); } catch (e) {}
    }

    function warn() {
        try { console.warn.apply(console, ['[exg]'].concat(Array.prototype.slice.call(arguments))); } catch (e) {}
    }

    function norm(s) {
        return String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim();
    }

    function short(s, n) {
        s = String(s || '');
        return s.length > n ? s.slice(0, n - 1) + '…' : s;
    }

    function textOf(el) {
        if (!el) { return ''; }
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            return String(el.value === undefined ? '' : el.value);
        }
        return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function urlOf(v) {
        if (!v) { return ''; }
        try { return new URL(String(v), location.href).href; } catch (e) { return ''; }
    }

    function isVisible(el) {
        if (!el || !el.isConnected) { return false; }
        try {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) { return false; }
            const s = _getComputedStyle(el);
            return s.visibility !== 'hidden' && s.display !== 'none';
        } catch (e) {
            return false;
        }
    }

    /*
     * Base64 -> UTF-8 text. atob() alone returns latin-1 and mangles any
     * non-ASCII character in the destination URL.
     */
    function decodeB64(input) {
        if (!input) { return ''; }
        let t = String(input).trim();
        if (!t) { return ''; }
        t = t.replace(/^data:[^,]*;base64,/i, '');
        t = t.replace(/^['"]|['"]$/g, '');
        if (/\s/.test(t)) { t = t.replace(/\s+/g, ''); }
        if (t.length < 8) { return ''; }
        t = t.replace(/-/g, '+').replace(/_/g, '/');
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) { return ''; }
        while (t.length % 4 !== 0) { t += '='; }
        let bin;
        try { bin = atob(t); } catch (e) { return ''; }
        try {
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) { bytes[i] = bin.charCodeAt(i); }
            if (window.TextDecoder) {
                return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
            }
            return decodeURIComponent(escape(bin));
        } catch (e) {
            return bin;
        }
    }

    /* ======================================================================
     * 4. Target rules (host based)
     * ====================================================================== */
    const TARGET_DOMAINS = [
        'pixeldrain.com', 'pixeldrain.net', 'mega.nz', 'mega.co.nz',
        'mediafire.com', 'drive.google.com', 'docs.google.com', '1fichier.com',
        'gofile.io', 'krakenfiles.com', 'qiwi.gg', 'rapidgator.net',
        'ddownload.com', 'katfile.com', 'nitroflare.com', 'turbobit.net',
        'drop.download'
    ];

    const TARGET_HOST_RE = /^(?:www\.)?(?:filecrypt\.(?:co|cc|to)|clicknupload\.(?:club|me|co|to|link|xyz|site|online))$/i;

    /* Host-only, so a target is not rejected just because its query string
     * mentions an ad network. */
    const AD_HOST_RE = /(^|\.)(justkoalas|wingsmob|dampedvisored|cleverwebserver|netpub|popads|popcash|propellerads|adsterra|hilltopads|monetag|onclickads|llvpn|doubleclick|googlesyndication|googleadservices|mgid)\./i;

    function hostIsTarget(host) {
        host = String(host || '').toLowerCase().replace(/\.$/, '');
        if (!host) { return false; }
        for (let i = 0; i < TARGET_DOMAINS.length; i++) {
            const d = TARGET_DOMAINS[i];
            if (host === d || host.slice(-(d.length + 1)) === '.' + d) { return true; }
        }
        return TARGET_HOST_RE.test(host);
    }

    function isTarget(u) {
        if (!u) { return false; }
        let x;
        try { x = new URL(String(u)); } catch (e) { return false; }
        if (x.protocol !== 'http:' && x.protocol !== 'https:') { return false; }
        if (!x.hostname) { return false; }
        if (AD_HOST_RE.test(x.hostname)) { return false; }
        return hostIsTarget(x.hostname);
    }

    /* The shortener's own hosts: never a destination, however pointed-at. */
    const SHORTENER_DOMAINS = ['exe.io', 'exey.io', 'exeygo.com'];

    function hostIsShortener(host) {
        host = String(host || '').toLowerCase().replace(/\.$/, '');
        if (!host) { return false; }
        for (let i = 0; i < SHORTENER_DOMAINS.length; i++) {
            const d = SHORTENER_DOMAINS[i];
            if (host === d || host.slice(-(d.length + 1)) === '.' + d) { return true; }
        }
        return false;
    }

    /* Broader file-host list, consulted ONLY on the final page (all gates
     * passed, see gatesPassed) — never as a mid-flow skim, where an ad
     * iframe/anchor could otherwise hijack the navigation. */
    const KNOWN_FILE_DOMAINS = [
        'filemoon.sx', 'vidhidepro.com', 'streamhide.to', 'voe.sx',
        'doodstream.com', 'dood.wf', 'dood.video', 'dood.cx',
        'mixdrop.co', 'mixdrop.ag', 'filelions.to', 'earnvids.com',
        'streamtape.com', 'tapecontent.net', 'vidguard.to'
    ];

    function hostIsKnownFile(host) {
        host = String(host || '').toLowerCase().replace(/\.$/, '');
        if (!host) { return false; }
        for (let i = 0; i < KNOWN_FILE_DOMAINS.length; i++) {
            const d = KNOWN_FILE_DOMAINS[i];
            if (host === d || host.slice(-(d.length + 1)) === '.' + d) { return true; }
        }
        return false;
    }

    /* ======================================================================
     * 5. HUD
     * ====================================================================== */
    const hud = (function () {
        let host = null;
        let txt = null;
        let dot = null;
        let btn = null;
        let lastMsg = '';
        let lastColor = '';
        let flashTimer = null;
        let pending = '';

        const api = {
            onOpen: null,
            mount: mount,
            set: set,
            flash: flash,
            offer: offer,
            clearOffer: function () { offer(''); },
            pendingUrl: function () { return pending; },
            destroy: destroy
        };

        function mount() {
            if (host || !document.body) { return; }
            host = _createElement.call(document, 'div');
            host.id = '_exg_hud';
            host.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);' +
                'z-index:2147483647;pointer-events:none;';

            const box = _createElement.call(document, 'div');
            box.style.cssText = 'display:flex;align-items:center;gap:8px;' +
                'font:12px/1.35 ui-monospace,Menlo,Consolas,monospace;' +
                'background:rgba(18,18,22,.88);color:#e8e8ea;padding:6px 10px;border-radius:8px;' +
                'box-shadow:0 2px 10px rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.14);' +
                'max-width:72vw;white-space:nowrap;';

            dot = _createElement.call(document, 'span');
            dot.textContent = '●';
            dot.style.color = '#60a5fa';

            txt = _createElement.call(document, 'span');
            txt.textContent = 'ready';
            txt.style.cssText = 'overflow:hidden;text-overflow:ellipsis;';

            btn = _createElement.call(document, 'button');
            btn.type = 'button';
            btn.textContent = 'open';
            btn.style.cssText = 'display:none;pointer-events:auto;cursor:pointer;font:inherit;' +
                'padding:2px 8px;border-radius:6px;border:1px solid rgba(255,255,255,.25);' +
                'background:#2563eb;color:#fff;';
            btn.addEventListener('click', function () {
                const u = pending;
                if (u && typeof api.onOpen === 'function') { api.onOpen(u); }
            });

            box.appendChild(dot);
            box.appendChild(txt);
            box.appendChild(btn);

            if (host.attachShadow) {
                const root = host.attachShadow({ mode: 'closed' });
                root.appendChild(box);
            } else {
                host.appendChild(box);
            }
            document.body.appendChild(host);
        }

        function set(msg, color) {
            color = color || '#4ade80';
            /* Mount before the dedupe check: an early boot fallback can fire
             * before <body> exists, and swallowing the message here would
             * cache it as "shown" while nothing is on screen. */
            if (!host) { mount(); }
            if (msg === lastMsg && color === lastColor && txt) { return; }
            lastMsg = msg;
            lastColor = color;
            if (txt) { txt.textContent = 'exeygo fork: ' + msg; }
            if (dot) { dot.style.color = color; }
        }

        function flash(msg, color) {
            if (flashTimer) { _clearTimeout(flashTimer); }
            set(msg, color || '#fbbf24');
            flashTimer = _setTimeout(function () {
                lastMsg = '';
                set('watching page');
            }, 1800);
        }

        function offer(url) {
            pending = url || '';
            if (!host) { mount(); }
            if (btn) { btn.style.display = pending ? 'inline-block' : 'none'; }
        }

        function destroy() {
            try {
                if (host && host.parentNode) { host.parentNode.removeChild(host); }
            } catch (e) {}
            host = null;
        }

        return api;
    })();

    /* ======================================================================
     * 6. Destination resolvers
     * ====================================================================== */
    function decodeCandidate(raw) {
        const out = [];

        function push(v) {
            if (!v) { return; }
            const u = urlOf(v);
            if (u && out.indexOf(u) === -1) { out.push(u); }
        }

        if (!raw) { return out; }
        let s = String(raw).trim();
        if (!s) { return out; }
        s = s.replace(/^['"]|['"]$/g, '');
        s = s.replace(/^data:[^,]*;base64,/i, '');

        push(s);

        let dec = '';
        try { dec = decodeURIComponent(s); } catch (e) { dec = ''; }
        if (dec && dec !== s) { push(dec); }

        const b1 = decodeB64(s);
        if (b1) {
            push(b1);
            const b2 = decodeB64(b1);
            if (b2) { push(b2); }
        }
        if (dec && dec !== s) {
            const b3 = decodeB64(dec);
            if (b3) { push(b3); }
        }
        return out;
    }

    function firstTarget(cands) {
        for (let i = 0; i < cands.length; i++) {
            if (isTarget(cands[i])) { return cands[i]; }
        }
        return '';
    }

    function fromQuery() {
        let q;
        try { q = new URLSearchParams(location.search); } catch (e) { return ''; }
        const keys = ['url', 'u', 'link', 'target', 'dest', 'destination', 'to', 'r'];
        for (let i = 0; i < keys.length; i++) {
            const raw = q.get(keys[i]);
            if (!raw) { continue; }
            const hit = firstTarget(decodeCandidate(raw));
            if (hit) { return hit; }
        }
        return '';
    }

    function fromDom(root) {
        root = root || document;
        const sel = 'a[href], area[href], iframe[src], input[value], [data-url], [data-href], [data-link]';
        let nodes;
        try { nodes = root.querySelectorAll(sel); } catch (e) { return ''; }
        for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            const tag = el.tagName;
            /* _token / captcha-response values are long base64-ish blobs:
             * decoding them every scan is pure waste (they can never be a
             * target, and the garbage href they resolve to is same-host). */
            if (tag === 'INPUT' && /token|response/i.test(String(el.name || ''))) { continue; }
            let raw = '';
            if (tag === 'A' || tag === 'AREA' || tag === 'IFRAME') {
                raw = el.getAttribute('href') || el.getAttribute('src') || '';
            } else {
                raw = el.getAttribute('data-url') || el.getAttribute('data-href') ||
                    el.getAttribute('data-link') || (tag === 'INPUT' ? el.value : '') || '';
            }
            if (!raw) { continue; }
            const hit = firstTarget(decodeCandidate(raw));
            if (hit) { return hit; }
        }
        return '';
    }

    function fromForms() {
        let forms;
        try { forms = document.querySelectorAll('form[action]'); } catch (e) { forms = []; }
        for (let i = 0; i < forms.length; i++) {
            const u = urlOf(forms[i].getAttribute('action'));
            if (isTarget(u)) { return u; }
        }

        let inputs;
        try { inputs = document.querySelectorAll('form input[type="hidden"]'); } catch (e) { inputs = []; }
        for (let i = 0; i < inputs.length; i++) {
            const name = String(inputs[i].name || '').toLowerCase();
            if (name !== 'url' && name !== 'link' && name !== 'target' && name !== 'dest') { continue; }
            const hit = firstTarget(decodeCandidate(inputs[i].value));
            if (hit) { return hit; }
        }
        return '';
    }

    function fromMetaRefresh() {
        let metas;
        try { metas = document.querySelectorAll('meta[http-equiv]'); } catch (e) { return ''; }
        for (let i = 0; i < metas.length; i++) {
            if (String(metas[i].getAttribute('http-equiv') || '').toLowerCase() !== 'refresh') { continue; }
            const content = metas[i].getAttribute('content') || '';
            const m = /url\s*=\s*['"]?([^'";]+)/i.exec(content);
            if (!m) { continue; }
            const u = urlOf(m[1].trim());
            if (isTarget(u)) { return u; }
        }
        return '';
    }

    function fromGlobals() {
        const names = ['url', 'link', 'target', 'destination', 'dest', 'finalUrl', 'downloadUrl'];
        for (let i = 0; i < names.length; i++) {
            let v;
            try { v = window[names[i]]; } catch (e) { continue; }
            if (typeof v !== 'string') { continue; }
            const hit = firstTarget(decodeCandidate(v));
            if (hit) { return hit; }
        }
        return '';
    }

    let scriptScanDone = false;
    let scriptScanResult = '';
    let scriptScanAt = 0;

    function fromInlineScripts() {
        if (scriptScanDone) {
            if (scriptScanResult) { return scriptScanResult; }
            /* Found nothing — but the first scan may have run before a
             * late inline script was parsed. Allow a bounded re-scan. */
            if ((now() - scriptScanAt) < CFG.scriptRescanMs) { return ''; }
            scriptScanDone = false;
        }
        scriptScanDone = true;
        scriptScanAt = now();

        let scripts;
        try { scripts = document.querySelectorAll('script:not([src])'); } catch (e) { return ''; }

        let budget = 400000;
        for (let i = 0; i < scripts.length && budget > 0; i++) {
            const text = scripts[i].textContent || '';
            budget -= text.length;
            if (!text) { continue; }

            const urls = text.match(/https?:\/\/[^\s"'<>\\]+/g);
            if (urls) {
                for (let j = 0; j < urls.length; j++) {
                    const u = urls[j].replace(/[.,;)\]}]+$/, '');
                    if (isTarget(u)) {
                        scriptScanResult = u;
                        return u;
                    }
                }
            }

            const blobs = text.match(/[A-Za-z0-9+/_-]{24,}={0,2}/g);
            if (blobs) {
                const cap = Math.min(blobs.length, 300);
                for (let k = 0; k < cap; k++) {
                    const dec = decodeB64(blobs[k]);
                    if (!dec) { continue; }
                    const u = urlOf(dec);
                    if (isTarget(u)) {
                        scriptScanResult = u;
                        return u;
                    }
                }
            }
        }
        return scriptScanResult;
    }

    let domVersion = 0;
    let destCache = '';
    let destCacheAt = 0;
    let destCacheVersion = -1;

    function resolveDestination(force) {
        const t = now();
        if (!force && destCacheVersion === domVersion && (t - destCacheAt) < 1500) {
            return destCache;
        }
        /* Ad scripts mutate the DOM constantly on these pages, so domVersion
         * churns every tick. While scans keep finding nothing, a full rescan
         * more often than scanMinMs buys nothing but CPU next to a 100ms
         * Turnstile poll. */
        if (!force && !destCache && destCacheAt && (t - destCacheAt) < CFG.scanMinMs) {
            return destCache;
        }
        destCache = fromQuery() || fromDom() || fromForms() || fromMetaRefresh() ||
            fromGlobals() || fromInlineScripts();
        destCacheAt = t;
        destCacheVersion = domVersion;
        return destCache;
    }

    function collectCandidates(limit) {
        limit = limit || 8;
        const out = [];

        function add(v) {
            const u = urlOf(v);
            if (u && isTarget(u) && out.indexOf(u) === -1 && out.length < limit) { out.push(u); }
        }

        try {
            const nodes = document.querySelectorAll(
                'a[href], iframe[src], form[action], [data-url], [data-href], input[name="url"]'
            );
            for (let i = 0; i < nodes.length && out.length < limit; i++) {
                const el = nodes[i];
                const raw = el.getAttribute('href') || el.getAttribute('src') ||
                    el.getAttribute('action') || el.getAttribute('data-url') ||
                    el.getAttribute('data-href') || el.value || '';
                const cands = decodeCandidate(raw);
                for (let j = 0; j < cands.length; j++) { add(cands[j]); }
            }
        } catch (e) {}

        return out;
    }

    /* ----------------------------------------------------------------------
     * Final-page destination. The allowlist above is the only thing the
     * mid-flow skim trusts, but real destinations are arbitrary hosts (a
     * captured exe.io sample target was google.com) — on the final page
     * that list would wait forever. So: once every gate is gone (no captcha
     * widget, no gate form still on screen, ladder released or absent),
     * score the visible anchors inside <main> and follow the best CTA /
     * known-file-host one. Anything else external is only *offered* (HUD
     * chip / Alt+G), never auto-navigated to.
     * -------------------------------------------------------------------- */
    const FINAL_CTA_RE = /^(get\s*(your\s*)?(link|file)|download|free\s+download|open\s*(link|file)?|visit|go\s*to|continue|proceed|click\s*here)/i;

    function hasCaptchaWidget(root) {
        root = root || document;
        try {
            return !!root.querySelector(
                '[data-captcha], .cf-turnstile, .g-recaptcha, .h-captcha, ' +
                '[name="cf-turnstile-response"], [name="g-recaptcha-response"], [name="h-captcha-response"]'
            );
        } catch (e) {
            return false;
        }
    }

    function gatesPassed(root) {
        root = root || document;
        if (hasCaptchaWidget(root)) { return false; }
        /* A gate form still on screen owns the flow (step 1, or the legacy
         * form#go-link whose POST reveals the destination server-side). */
        const gate = gateForm(root);
        if (gate && gate.querySelector('#submit-button, [data-ladder-release], button[type="submit"], input[type="submit"], button:not([type])')) {
            return false;
        }
        let lad = null;
        try { lad = root.querySelector('[data-ladder]'); } catch (e) {}
        if (lad) {
            const st = lad.getAttribute('data-ladder-state');
            if (st && st !== 'released') { return false; }
        }
        return true;
    }

    function findFinalAnchor(root) {
        root = root || document;
        let scope = root;
        try { scope = root.querySelector('main') || root; } catch (e) {}
        let anchors;
        try { anchors = scope.querySelectorAll('a[href]'); } catch (e) { return null; }

        let best = null;
        for (let i = 0; i < anchors.length; i++) {
            const a = anchors[i];
            const href = urlOf(a.getAttribute('href'));
            if (!href) { continue; }
            let host = '';
            try { host = new URL(href).hostname; } catch (e) { continue; }
            if (!host || host === location.hostname) { continue; }
            if (hostIsShortener(host) || AD_HOST_RE.test(host)) { continue; }
            if (!isVisible(a)) { continue; }

            const label = norm(textOf(a));
            const cls = String(a.className || '');
            let inCard = false;
            try { inCard = !!(a.closest && a.closest('#link-view, #go-link, .lp-card, .link-container')); } catch (e) {}
            const btnClass = /(^|\s)(lp-button|btn|button)(\s|$|-)/.test(cls);
            const cta = FINAL_CTA_RE.test(label);
            const trusted = isTarget(href);
            const knownFile = hostIsKnownFile(host);

            /* Auto-navigate only on a positive signal; a merely external
             * anchor is an offer candidate for a manual click. */
            const auto = trusted || knownFile || (cta && (inCard || btnClass));
            let score = 0;
            if (trusted) { score += 100; }
            if (knownFile) { score += 60; }
            if (inCard) { score += 30; }
            if (cta) { score += 20; }
            if (btnClass) { score += 10; }
            if (/(link|download|get)/i.test(String(a.id || ''))) { score += 10; }

            if (!best || score > best.score) {
                best = { url: href, score: score, auto: auto };
            }
        }
        return best;
    }

    function finalDestination(root) {
        if (!gatesPassed(root || document)) { return ''; }
        const f = findFinalAnchor(root || document);
        return (f && f.auto) ? f.url : '';
    }

    function finalOfferUrl(root) {
        if (!gatesPassed(root || document)) { return ''; }
        const f = findFinalAnchor(root || document);
        return f ? f.url : '';
    }

    /* ======================================================================
     * 7. Stage detection
     * ====================================================================== */
    const CAPTCHA_FIELDS = ['cf-turnstile-response', 'g-recaptcha-response', 'h-captcha-response', 'fc-token'];

    function asForm(el) {
        if (!el) { return null; }
        if (el.tagName === 'FORM') { return el; }
        try { return el.closest ? el.closest('form') : null; } catch (e) { return null; }
    }

    function findSubmitButton(scope) {
        if (!scope) { return null; }
        let b = null;
        try {
            b = scope.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        } catch (e) {}
        if (b) { return b; }
        try { return scope.querySelector('a.btn, [role="button"], button'); } catch (e) { return null; }
    }

    function buttonReady(btn) {
        if (!btn) { return false; }
        if (btn.disabled) { return false; }
        if (btn.getAttribute) {
            if (btn.getAttribute('aria-disabled') === 'true') { return false; }
            /* The site's hold protocol: a control is closed while any reason
             * is listed here (the ladder, then the captcha widget). */
            if (String(btn.getAttribute('data-held-by') || '').trim() !== '') { return false; }
            if (String(btn.getAttribute('data-busy-by') || '').trim() !== '') { return false; }
        }
        const cls = String(btn.className || '');
        if (/\b(disabled|is-disabled|btn-disabled)\b/.test(cls)) { return false; }
        const label = norm(textOf(btn));
        if (/please\s+wait/i.test(label) && !/continue/i.test(label)) { return false; }
        if (btn.tagName === 'A' && !btn.getAttribute('href') && !btn.getAttribute('data-href')) { return false; }
        return true;
    }

    function gateForm(root) {
        root = root || document;
        try {
            /* #go-link is the pre-ladder layout's final timer form
             * (#go-submit, "Get Link", POSTs to reveal the destination);
             * recognising it keeps handleContinue owning that click, and
             * keeps gatesPassed() from treating the page as anchor-final. */
            return root.querySelector('#free-submit-form, form[data-ladder-target], [data-ladder] form, #go-link');
        } catch (e) {
            return null;
        }
    }

    function formHasCaptcha(form) {
        if (!form) { return false; }
        try {
            return !!form.querySelector(
                '[data-captcha], .cf-turnstile, [name="cf-turnstile-response"], .g-recaptcha, .h-captcha'
            );
        } catch (e) {
            return false;
        }
    }

    function findContinueStage(root) {
        root = root || document;
        /* 2026 flow: #free-submit-form with #submit-button[data-ladder-release].
         * Once the same form carries a captcha container it is the human-check
         * step instead, and findCaptchaStage owns it. */
        const gate = gateForm(root);
        if (gate) {
            if (formHasCaptcha(gate)) { return null; }
            let btn = null;
            try { btn = gate.querySelector('#submit-button, [data-ladder-release]'); } catch (e) {}
            if (!btn) { btn = findSubmitButton(gate); }
            if (btn) { return { form: gate, btn: btn, node: gate }; }
        }

        const box = root.querySelector('#before-captcha');
        if (box) {
            const form = asForm(box);
            const btn = findSubmitButton(form || box);
            if (btn) { return { form: form, btn: btn, node: box }; }
            /* Empty #before-captcha shell: fall through to the generic scans. */
        }

        let cands;
        try {
            cands = root.querySelectorAll('form button, form input[type="submit"], form a.btn, form [role="button"]');
        } catch (e) {
            return null;
        }
        for (let i = 0; i < cands.length; i++) {
            const el = cands[i];
            const label = norm(textOf(el));
            if (!/^(please\s+wait|continue)\b/i.test(label)) { continue; }
            const form = asForm(el);
            if (!form) { continue; }
            let guarded = null;
            try {
                guarded = form.querySelector(
                    '[name="cf-turnstile-response"], [name="g-recaptcha-response"], [name="h-captcha-response"]'
                );
            } catch (e) {}
            if (guarded) { continue; }
            return { form: form, btn: el, node: form };
        }

        /* Last resort: a gate button that is not wrapped in a form (JS driven).
         * Skipped when the surrounding form carries a captcha field, so the
         * human-check submit is never clicked without a token. */
        let loose;
        try { loose = root.querySelectorAll('button, a.btn, [role="button"]'); } catch (e) { loose = []; }
        for (let i = 0; i < loose.length; i++) {
            const el = loose[i];
            const label = norm(textOf(el));
            if (!/^(please\s+wait|continue)\b/i.test(label)) { continue; }
            if (!isVisible(el)) { continue; }
            const form = asForm(el);
            if (form && form.querySelector(
                '[name="cf-turnstile-response"], [name="g-recaptcha-response"], [name="h-captcha-response"]'
            )) { continue; }
            return { form: form, btn: el, node: el };
        }
        return null;
    }

    function findCaptchaField(root) {
        root = root || document;
        for (let i = 0; i < CAPTCHA_FIELDS.length; i++) {
            let f = null;
            try { f = root.querySelector('[name="' + CAPTCHA_FIELDS[i] + '"]'); } catch (e) {}
            if (f) { return f; }
        }
        return null;
    }

    function findCaptchaStage(root) {
        root = root || document;
        const field = findCaptchaField(root);
        const widget = root.querySelector(
            '[data-captcha], .cf-turnstile, .g-recaptcha, .h-captcha, iframe[src*="challenges.cloudflare.com"]'
        );

        if (!field && !widget) {
            /* Text fallback: a form that talks about a human check. */
            let forms;
            try { forms = root.querySelectorAll('form'); } catch (e) { forms = []; }
            for (let i = 0; i < forms.length; i++) {
                const f = forms[i];
                if (!/human|verify|captcha|robot/i.test(textOf(f))) { continue; }
                if (!f.querySelector('button[type="submit"], input[type="submit"]')) { continue; }
                return { form: f, field: null, widget: null, node: f };
            }
            return null;
        }

        const form = asForm(field || widget);
        return { form: form, field: field, widget: widget, node: widget || form || field };
    }

    function findClickable(re) {
        const list = document.querySelectorAll(
            'a, button, input[type="button"], input[type="submit"], [role="button"]'
        );
        let best = null;
        for (let i = 0; i < list.length; i++) {
            const el = list[i];
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') { continue; }
            if (!isVisible(el)) { continue; }
            if (re.test(norm(textOf(el)))) { best = el; }
        }
        return best;
    }

    /* ======================================================================
     * 8. Navigation
     * ====================================================================== */
    let navigating = false;
    let done = false;

    /* trust=true (manual HUD/Alt+G/__EXG.go clicks, and final-page anchors
     * already vetted by finalDestination) bypasses the allowlist and resets
     * the done/navigating latch. location.replace() does not throw when a
     * navigation is silently blocked, so without this the recovery offer
     * could never actually navigate — go() would return false forever. */
    function go(url, trust) {
        if (!url) { return false; }
        if (!trust && (done || navigating)) { return false; }
        if (trust) { done = false; navigating = false; }
        if (url === location.href) { return false; }

        let parsed = null;
        try { parsed = new URL(String(url)); } catch (e) { return false; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { return false; }
        if (!parsed.hostname || AD_HOST_RE.test(parsed.hostname) ||
            hostIsShortener(parsed.hostname)) {
            log('refused ad/shortener host', url);
            return false;
        }
        if (!trust && !isTarget(url)) { log('refused non-target', url); return false; }

        done = true;
        navigating = true;
        hud.set('→ ' + short(url, 70), '#22d3ee');
        hud.clearOffer();
        log('navigating', url);

        if (CFG.restoreOnExit) { restoreAll(); }

        try { location.replace(url); return true; } catch (e) {}
        try { location.assign(url); return true; } catch (e) {}

        try {
            const a = _createElement.call(document, 'a');
            a.href = url;
            a.rel = 'noreferrer';
            a.target = '_self';
            document.body.appendChild(a);
            a.click();
            a.remove();
            return true;
        } catch (e) {}

        done = false;
        navigating = false;
        hud.set('navigation blocked — press Alt+G', '#f87171');
        hud.offer(url);
        return false;
    }

    /* ======================================================================
     * 9. Handlers
     * ====================================================================== */
    let clickCount = 0;
    let lastClickKey = '';
    let lastClickAt = 0;
    let awaitingNavSince = 0;

    function handleContinue(stage) {
        const btn = stage.btn;
        if (!btn) {
            hud.set('continue gate has no button — click it yourself', '#f59e0b');
            return;
        }

        /* Never click a control that is not actually on screen: hidden
         * templates on these pages carry a copy of the gate. */
        if (!isVisible(btn) && !isVisible(stage.node)) {
            hud.set('continue gate is hidden — waiting', '#f59e0b');
            return;
        }

        if (!buttonReady(btn)) {
            const label = norm(textOf(btn)) || 'Continue';
            if ((now() - startedAt) > 30000) {
                hud.set('gate still locked — click “' + short(label, 20) + '” yourself', '#f59e0b');
            } else {
                hud.set('waiting for “' + short(label, 22) + '” to unlock…', '#f59e0b');
            }
            return;
        }

        if (awaitingNavSince) {
            if ((now() - awaitingNavSince) < 6000) {
                hud.set('Continue sent — waiting…', '#22d3ee');
                return;
            }
            awaitingNavSince = 0;
        }

        if (clickCount >= CFG.maxClicks) {
            hud.set('gate stuck — click Continue yourself', '#f87171');
            return;
        }

        const key = (btn.id || '') + '|' + norm(textOf(btn)) + '|' + (stage.form ? stage.form.action : '');
        if (key === lastClickKey && (now() - lastClickAt) < CFG.submitRetryMs) { return; }

        lastClickKey = key;
        lastClickAt = now();
        clickCount++;
        hud.set('clicking Continue', '#38bdf8');
        log('click Continue, attempt', clickCount);
        try { btn.click(); } catch (e) {}
        awaitingNavSince = now();
    }

    let captchaSince = 0;
    let captchaState = '';
    let captchaSeenAt = 0;
    let captchaSubmits = 0;
    let captchaLastAt = 0;

    function submitForm(form) {
        if (!form) { return false; }

        let btn = null;
        try {
            btn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        } catch (e) {}

        if (btn && buttonReady(btn)) {
            try { btn.click(); return true; } catch (e) {}
        }
        /* No ready button: requestSubmit() with no submitter. (Passing a
         * disabled button as submitter throws InvalidStateError, and
         * click() on a disabled button is a silent no-op that used to be
         * counted here as a successful submit.) The page's own capture
         * guards still see this submit and may prevent it — callers must
         * only reach here once the human check has actually solved. */
        if (form.tagName === 'FORM' && typeof form.requestSubmit === 'function') {
            try { form.requestSubmit(); return true; } catch (e) {}
        }
        /* Last resort only: native submit() fires no submit event, so none
         * of the page's guards (or send.js bookkeeping) run. */
        if (form.tagName === 'FORM') {
            try { HTMLFormElement.prototype.submit.call(form); return true; } catch (e) {}
        }
        return false;
    }

    /*
     * The 2026 captcha step publishes its own state on the widget container
     * (data-captcha = loading | unsolved | interactive | solved | unavailable)
     * and blocks every submit itself until the state is "solved". Follow that
     * state instead of guessing from the token field, and never submit before
     * it flips -- otherwise the site's capture listener prevents the post and
     * the button looks broken.
     */
    function handleCaptcha(stage) {
        const widget = stage.widget || document.querySelector('[data-captcha]');
        const state = (widget && widget.getAttribute) ? String(widget.getAttribute('data-captcha') || '') : '';
        const field = stage.field || findCaptchaField();
        const form = stage.form || asForm(field || widget);
        const token = field ? String(field.value || '') : '';
        const solved = state === 'solved' || token.length > 10;

        if (!captchaSince) { captchaSince = now(); }
        const entered = state !== captchaState;
        if (entered) {
            captchaState = state;
            captchaSince = now();
        }

        if (state === 'unavailable') {
            hud.set('CAPTCHA failed to load — reload the page', '#f87171');
            return;
        }

        if (solved) {
            if (!captchaSeenAt) { captchaSeenAt = now(); }
            const solvedFor = now() - captchaSeenAt;
            /* Give the page's own release() a beat so it re-enables the submit
             * button before we click it. */
            if (solvedFor < 800) {
                hud.set('human check solved', '#22d3ee');
                return;
            }
            /* If the button is still held (the site releases on its own
             * 100ms poll, and another waiter may hold it too), wait for the
             * real release instead of forcing requestSubmit() into the
             * page's capture guard. Only after the ready-wait expires do we
             * fall back — by then a still-held button means a stuck page. */
            let btn = null;
            try {
                btn = form ? form.querySelector('button[type="submit"], input[type="submit"], button:not([type])') : null;
            } catch (e) {}
            if (btn && !buttonReady(btn) && solvedFor < CFG.captchaReadyWaitMs) {
                hud.set('human check solved — waiting for button…', '#22d3ee');
                return;
            }
            if (captchaSubmits >= 3) {
                hud.set('submit rejected — reload the page', '#f87171');
                return;
            }
            /* 5s, not 2.5s: the ladder's guardSubmit intercepts the first
             * submit and re-checks adblock asynchronously before
             * re-submitting. Posting again inside that window queues a
             * second real submit of a single-use token. */
            if ((now() - captchaLastAt) < CFG.captchaRetryMs) { return; }

            captchaLastAt = now();
            captchaSubmits++;
            hud.set('human check ok → submitting', '#22d3ee');
            log('submit human check, attempt', captchaSubmits);
            if (!submitForm(form)) {
                hud.set('press the Continue button yourself', '#f59e0b');
            }
            return;
        }

        captchaSeenAt = 0;

        if (state === 'interactive') {
            hud.set('tick the human check', '#f87171');
            /* Once, on entering the state, and only if off-screen: this runs
             * every tick, and a smooth scrollIntoView per tick fights the
             * visitor's own scrolling around the widget. */
            if (entered && widget) {
                try {
                    const r = widget.getBoundingClientRect();
                    const offView = r.bottom < 0 || r.top > window.innerHeight;
                    if (offView) { widget.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
                } catch (e) {}
            }
            return;
        }

        const waited = now() - captchaSince;
        if (waited > CFG.captchaHintMs) {
            hud.set('tick the human check if it appears', '#f59e0b');
        } else {
            hud.set('waiting for CAPTCHA…', '#f59e0b');
        }
    }

    const CTRL_RE = /^(get\s*link|get\s*your\s*link|continue|click here to continue|proceed|go to link|download|open link|skip ad)$/i;

    const clicked = new WeakMap();
    function clickOnce(el) {
        const t = now();
        const rec = clicked.get(el) || { n: 0, t: 0 };
        if (rec.n >= 3 || (t - rec.t) < 1600) { return; }
        rec.n++;
        rec.t = t;
        clicked.set(el, rec);
        hud.set('clicking “' + short(textOf(el), 26) + '”', '#38bdf8');
        try { el.click(); } catch (e) {}
    }

    function handleFinal() {
        const ctrl = findClickable(CTRL_RE);
        if (ctrl) {
            const href = urlOf(ctrl.getAttribute('href') || ctrl.getAttribute('data-href') || '');
            if (isTarget(href)) { go(href); return; }
            clickOnce(ctrl);
            return;
        }

        /* Unlisted external anchor on the final page: offer it for a manual
         * click (HUD chip / Alt+G) instead of auto-navigating to a host we
         * have no positive signal for. */
        const offerUrl = finalOfferUrl();
        if (offerUrl) { hud.offer(offerUrl); }

        const timer = document.getElementById('timer') || document.querySelector(
            '[id*="timer"], [id*="Timer"], [class*="countdown"], [class*="Countdown"]'
        );
        if (timer && isVisible(timer)) {
            const secs = textOf(timer).replace(/\D+/g, '');
            hud.set(secs ? 'countdown ' + secs + 's' : 'finishing…', '#f59e0b');
            return;
        }

        if ((now() - startedAt) > CFG.maxAgeMs) {
            hud.set('unknown layout — run __EXG.diag()', '#f59e0b');
            return;
        }
        hud.set('watching page', '#4ade80');
    }

    /* ======================================================================
     * 10. Ad-block wall
     * ====================================================================== */
    const WALL_RE = /turn\s+off\s+(?:your\s+)?ad[\s-]?block|disab[li]e\s+(?:your\s+)?ad[\s-]?block|ad[\s-]?block(?:er|ing)?\s+(?:has been|was|is)\s+detected|ad[\s-]?block(?:er)?\s+(?:private\s+dns|vpn)/i;

    let wallCacheAt = 0;
    let wallCache = false;
    let brave = false;

    try {
        if (navigator.brave && typeof navigator.brave.isBrave === 'function') {
            navigator.brave.isBrave().then(function (v) { brave = !!v; }).catch(function () {});
        }
    } catch (e) {}

    function wallVisible() {
        const t = now();
        if ((t - wallCacheAt) < 1200) { return wallCache; }
        wallCacheAt = t;
        wallCache = false;

        let nodes;
        try {
            /* The 2026 wall is the <template data-ladder-wall> cloned in as
             * .ab[role=alert]; the template itself is inert and never matched. */
            nodes = document.querySelectorAll(
                '.alert, .alert-danger, .error, .notice, .ab, .error-message, [role="alert"], .modal'
            );
        } catch (e) { nodes = []; }

        for (let i = 0; i < nodes.length; i++) {
            if (WALL_RE.test(nodes[i].textContent || '')) {
                wallCache = true;
                return true;
            }
        }

        if (!document.querySelector('#free-submit-form, [data-ladder], #link-view, #before-captcha')) {
            return false;
        }

        if (document.body) {
            const txt = String(document.body.innerText || '');
            if (txt.length < 20000 && WALL_RE.test(txt)) { wallCache = true; }
        }
        return wallCache;
    }

    function onWall() {
        if (stopped) { return; }
        stopped = true;
        hud.set(
            brave ? 'Brave Shields detected → turn off for this site'
                : 'ad blocker detected → whitelist this site',
            '#f87171'
        );
        try { document.title = '⚠ ad blocker — ' + location.hostname; } catch (e) {}
        warn('ad-block wall; stopping');
        if (CFG.restoreOnExit) { restoreAll(); }
    }

    /* ======================================================================
     * 11. Opt-in patches (all off by default)
     * ====================================================================== */
    function installFastTimers() {
        const rawTO = window.setTimeout;
        const rawTI = window.setInterval;

        function compress(delay) {
            if (typeof delay !== 'number') { return delay; }
            if (delay >= 900 && delay <= 1100) { return Math.max(250, Math.round(delay * 0.7)); }
            return delay;
        }

        patch(window, 'setTimeout', {
            configurable: true,
            writable: true,
            value: masquerade(function setTimeout(fn, delay) {
                const extra = Array.prototype.slice.call(arguments, 2);
                return rawTO.apply(window, [fn, compress(delay)].concat(extra));
            }, 'setTimeout')
        });

        patch(window, 'setInterval', {
            configurable: true,
            writable: true,
            value: masquerade(function setInterval(fn, delay) {
                const extra = Array.prototype.slice.call(arguments, 2);
                return rawTI.apply(window, [fn, compress(delay)].concat(extra));
            }, 'setInterval')
        });
    }

    function installScriptBlock() {
        /* AD_HOST_RE is written for hostnames; test the parsed host, not the
         * raw URL string (a leading "https://" would never match). */
        function isAdUrl(v) {
            const raw = String(v || '');
            try { return AD_HOST_RE.test(new URL(raw, location.href).hostname); } catch (e) {}
            return AD_HOST_RE.test(raw);
        }

        const desc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
        if (desc && desc.set) {
            patch(HTMLScriptElement.prototype, 'src', {
                configurable: true,
                get: desc.get,
                set: function (v) {
                    if (isAdUrl(v)) { return; }
                    desc.set.call(this, v);
                }
            });
        }

        const rawSetAttribute = Element.prototype.setAttribute;
        patch(Element.prototype, 'setAttribute', {
            configurable: true,
            writable: true,
            value: function (name, value) {
                if (this && this.tagName === 'SCRIPT' && String(name).toLowerCase() === 'src' &&
                    isAdUrl(value)) {
                    return;
                }
                return rawSetAttribute.call(this, name, value);
            }
        });
    }

    function installBaitPatch() {
        const BAIT_RE = /(^|[\s_-])(ads?box|ad-?banner|ad-?container|ad-?placement|adsbygoogle|text-?ad|advertisement|ad_?rect|ad_?element|sponsor|banner)([\s_-]|$)/i;

        function isBait(el) {
            if (!el || el.nodeType !== 1) { return false; }
            const id = el.id || '';
            const cls = typeof el.className === 'string' ? el.className : '';
            const name = (id + ' ' + cls).trim();
            if (name.length <= 2) { return false; }
            return BAIT_RE.test(name) || name.indexOf('google_ads_iframe') !== -1;
        }

        const dims = [['offsetHeight', 250], ['offsetWidth', 300], ['clientHeight', 250], ['clientWidth', 300]];
        for (let i = 0; i < dims.length; i++) {
            const prop = dims[i][0];
            const val = dims[i][1];
            const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
            if (!desc || !desc.get) { continue; }
            patch(HTMLElement.prototype, prop, {
                configurable: true,
                get: function () {
                    try { if (isBait(this)) { return val; } } catch (e) {}
                    return desc.get.call(this);
                }
            });
        }

        patch(window, 'getComputedStyle', {
            configurable: true,
            writable: true,
            value: masquerade(function getComputedStyle(el, pseudo) {
                const s = _getComputedStyle(el, pseudo);
                let bait = false;
                try { bait = isBait(el); } catch (e) {}
                if (!bait) { return s; }
                return new Proxy(s, {
                    get: function (target, prop) {
                        if (prop === 'display') { return 'block'; }
                        if (prop === 'visibility') { return 'visible'; }
                        if (prop === 'opacity') { return '1'; }
                        const v = target[prop];
                        return typeof v === 'function' ? v.bind(target) : v;
                    }
                });
            }, 'getComputedStyle')
        });
    }

    /* ======================================================================
     * 12. Diagnostics
     * ====================================================================== */
    function diag() {
        const cont = findContinueStage();
        const cap = findCaptchaStage();
        const dest = resolveDestination(true);
        const ladEl = document.querySelector('[data-ladder]');
        const fin = gatesPassed(document) ? findFinalAnchor(document) : null;

        return {
            version: CFG.version,
            url: location.href,
            stage: lastStage,
            stopped: stopped,
            done: done,
            hooks: hooks.length,
            restored: restored,
            query: (function () {
                try { return new URLSearchParams(location.search).toString(); } catch (e) { return ''; }
            })(),
            continueStage: cont ? {
                node: cont.node ? (cont.node.id || cont.node.tagName) : '',
                button: cont.btn ? norm(textOf(cont.btn)) : '',
                ready: cont.btn ? buttonReady(cont.btn) : false,
                visible: isVisible(cont.node)
            } : null,
            captchaStage: cap ? {
                field: cap.field ? cap.field.name : '',
                tokenLength: cap.field ? String(cap.field.value || '').length : 0,
                state: (cap.widget && cap.widget.getAttribute) ? (cap.widget.getAttribute('data-captcha') || '') : '',
                form: cap.form ? (cap.form.id || cap.form.tagName) : '',
                visible: isVisible(cap.node)
            } : null,
            destination: dest,
            final: fin ? { url: fin.url, auto: fin.auto, score: fin.score } : null,
            gatesPassed: gatesPassed(document),
            ladder: ladEl ? {
                state: ladEl.getAttribute('data-ladder-state') || '',
                countdown: ladEl.getAttribute('data-countdown') || '',
                allowsAdblock: ladEl.getAttribute('data-allows-adblock') || ''
            } : null,
            candidates: collectCandidates(10)
        };
    }

    function selftest() {
        const results = [];
        function ok(name, cond) { results.push({ name: name, pass: !!cond }); }
        function eq(name, got, want) { results.push({ name: name, pass: got === want, got: got, want: want }); }

        const plain = 'https://pixeldrain.com/u/abc123';
        const b64 = btoa(plain);

        eq('b64 padded', decodeB64(b64), plain);
        eq('b64 unpadded', decodeB64(b64.replace(/=+$/, '')), plain);
        eq('b64 urlsafe', decodeB64(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')), plain);
        eq('b64 rejects text', decodeB64('not base64 at all!!'), '');

        let uniB64 = '';
        const uni = 'https://pixeldrain.com/u/é123';
        try {
            const bytes = new TextEncoder().encode(uni);
            let bin = '';
            for (let i = 0; i < bytes.length; i++) { bin += String.fromCharCode(bytes[i]); }
            uniB64 = btoa(bin);
        } catch (e) {}
        eq('b64 utf8', decodeB64(uniB64), uni);

        ok('target pixeldrain', isTarget('https://pixeldrain.com/u/abc'));
        ok('target keeps query', isTarget('https://pixeldrain.com/u/abc?utm_source=adsterra'));
        ok('target subdomain', hostIsTarget('cdn.pixeldrain.com'));
        ok('target filecrypt', hostIsTarget('filecrypt.cc'));
        ok('rejects shortener', !isTarget('https://exe.io/abc'));
        ok('rejects ad host', !isTarget('https://adsterra.com/x'));
        ok('rejects js scheme', !isTarget('javascript:alert(1)'));
        ok('rejects empty', !isTarget(''));

        if (!document.body) {
            /* Headless call (no DOM): the pure half still gives a verdict. */
            const pureFailed = results.filter(function (r) { return !r.pass; });
            const pureOut = {
                pass: pureFailed.length === 0,
                total: results.length,
                skipped: 'dom fixtures',
                failed: pureFailed.map(function (r) { return r.name; })
            };
            try { console.log('[exg] selftest (pure only)', pureOut); } catch (e) {}
            return pureOut;
        }

        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;overflow:hidden;';
        document.body.appendChild(box);
        try {
            box.innerHTML = '<form id="before-captcha"><button type="submit">Please wait</button></form>';
            const s1 = findContinueStage(box);
            ok('detect continue stage', !!s1);
            ok('continue locked on "Please wait"', s1 ? !buttonReady(s1.btn) : false);

            box.innerHTML = '<form id="before-captcha"><button type="submit">Continue</button></form>';
            const s1b = findContinueStage(box);
            ok('continue unlocks on "Continue"', s1b ? buttonReady(s1b.btn) : false);

            /* The real step 1: ladder-held button with both labels inside. */
            box.innerHTML = '<form id="free-submit-form" data-ladder-target><button id="submit-button" type="submit" disabled data-held-by="ladder" data-busy-by="ladder"><span>Please wait</span><span>Continue</span></button></form>';
            const s1c = findContinueStage(box);
            ok('detect 2026 ladder gate', !!(s1c && s1c.btn));
            ok('held ladder button is not ready', s1c ? !buttonReady(s1c.btn) : false);

            box.innerHTML = '<div id="link-view"><form id="free-submit-form" data-ladder-target><div id="turnstile-container" data-captcha="loading" class="cf-turnstile"></div><button id="submit-button" type="submit" disabled data-held-by="captcha">Please wait</button></form></div>';
            const s2a = findCaptchaStage(box);
            ok('detect 2026 captcha step', !!s2a);
            ok('captcha step is not a continue gate', findContinueStage(box) === null);

            box.innerHTML = '<form id="link-view"><input type="hidden" name="cf-turnstile-response" value=""></form>';
            ok('detect human check stage', !!findCaptchaStage(box));

            box.innerHTML = '<form id="link-view"><input type="hidden" name="cf-turnstile-response" value="0.abcdefghijklmnop"></form>';
            const s2 = findCaptchaStage(box);
            ok('captcha token seen', !!(s2 && s2.field && String(s2.field.value).length > 10));

            box.innerHTML = '<div id="link-view"><a href="https://pixeldrain.com/u/zzz">Get link</a></div>';
            eq('resolve destination from DOM', fromDom(box), 'https://pixeldrain.com/u/zzz');
            eq('decode candidate to target', firstTarget(decodeCandidate('aHR0cHM6Ly9waXhlbGRyYWluLmNvbS91L3p6eg==')), 'https://pixeldrain.com/u/zzz');

            /* Final page: gates gone, unlisted hosts become reachable. */
            box.innerHTML = '<main><div class="lp-card"><a class="lp-button" href="https://filemoon.sx/d/xyz">Download</a></div></main>';
            eq('final known-file anchor auto', finalDestination(box), 'https://filemoon.sx/d/xyz');

            box.innerHTML = '<main><div class="lp-card"><a href="https://exe.io/subscription">Premium</a></div></main>';
            eq('final ignores shortener links', finalDestination(box), '');

            box.innerHTML = '<main><div class="lp-card"><a class="lp-button" href="https://example.org/abc">Download your file</a></div></main>';
            eq('final CTA anchor auto', finalDestination(box), 'https://example.org/abc');

            box.innerHTML = '<main><div class="lp-card"><a href="https://example.org/abc">something</a></div></main>';
            eq('final non-CTA not auto', finalDestination(box), '');
            eq('final non-CTA offered', finalOfferUrl(box), 'https://example.org/abc');

            box.innerHTML = '<main><form id="free-submit-form"><button type="submit">Continue</button></form><div class="lp-card"><a class="lp-button" href="https://pixeldrain.com/u/zzz">Get link</a></div></main>';
            eq('final blocked while gate form present', finalDestination(box), '');

            box.innerHTML = '<main><div class="cf-turnstile" data-captcha="unsolved"></div><div class="lp-card"><a class="lp-button" href="https://pixeldrain.com/u/zzz">Get link</a></div></main>';
            eq('final blocked while captcha present', finalDestination(box), '');

            /* Legacy final timer form (pre-ladder layout). */
            box.innerHTML = '<form id="go-link"><button id="go-submit" type="submit">Get Link</button></form>';
            const s3 = findContinueStage(box);
            ok('detect legacy go-link gate', !!(s3 && s3.btn));
            ok('go-link button ready when enabled', s3 ? buttonReady(s3.btn) : false);
        } finally {
            try { box.parentNode.removeChild(box); } catch (e) {}
            destCacheVersion = -1;
        }

        const failed = results.filter(function (r) { return !r.pass; });
        const out = {
            pass: failed.length === 0,
            total: results.length,
            failed: failed.map(function (r) { return r.name; })
        };
        try {
            if (window.console && console.table) { console.table(results); }
            console.log('[exg] selftest', out);
        } catch (e) {}
        return out;
    }

    /* ======================================================================
     * 13. Lifecycle
     * ====================================================================== */
    let booted = false;
    let stopped = false;
    let startedAt = 0;
    let lastStage = -1;
    let lastTickAt = 0;

    function isSharePath() {
        const p = location.pathname.replace(/\/+$/, '');
        if (!p || p === '/') { return false; }
        const segs = p.split('/').filter(function (s) { return !!s; });
        if (!segs.length) { return false; }
        const first = segs[0].toLowerCase();
        const blocked = [
            'img', 'js', 'css', 'assets', 'static', 'api', 'login', 'register',
            'subscription', 'terms', 'privacy', 'faq', 'contact', 'about',
            'blog', 'page', 'go', 'ad', 'ads', 'favicon.ico', 'robots.txt'
        ];
        if (blocked.indexOf(first) !== -1) { return false; }
        return /^[A-Za-z0-9_-]{3,}$/.test(segs[0]);
    }

    function shouldActivate() {
        if (fromQuery()) { return true; }
        return isSharePath();
    }

    function setStage(n) {
        if (n === lastStage) { return; }
        log('stage', lastStage, '->', n);
        lastStage = n;
        if (n !== 1 && awaitingNavSince) { awaitingNavSince = 0; }
    }

    function run() {
        if (wallVisible()) { onWall(); return; }

        const dest = resolveDestination();
        if (dest) { go(dest); return; }

        /* Final-page anchors vetted by finalDestination (gates all passed):
         * trusted navigation, so the allowlist check in go() is bypassed —
         * but only for URLs findFinalAnchor positively scored. */
        const fin = finalDestination();
        if (fin) { go(fin, true); return; }

        /* findContinueStage() already returns null when the gate form has been
         * upgraded to the captcha step, so the two never fight. */
        const cap = findCaptchaStage();
        if (cap && (isVisible(cap.node) || isVisible(cap.form))) {
            setStage(2);
            handleCaptcha(cap);
            return;
        }

        const cont = findContinueStage();
        if (cont) {
            setStage(1);
            handleContinue(cont);
            return;
        }

        if (cap) { setStage(2); handleCaptcha(cap); return; }

        setStage(3);
        handleFinal();
    }

    function tick() {
        if (stopped || done) { return; }
        const t = now();
        if ((t - lastTickAt) < CFG.tickMs) { return; }
        lastTickAt = t;
        try { run(); } catch (e) { warn('tick failed', e); }
    }

    function loop() {
        if (stopped || done) { return; }
        _setTimeout(function () {
            tick();
            if (!stopped && !done) { loop(); }
        }, CFG.tickMs + Math.random() * 120);
    }

    function onKey(e) {
        if (!e || !e.altKey || e.ctrlKey || e.metaKey) { return; }
        if (e.key !== 'g' && e.key !== 'G') { return; }
        const u = hud.pendingUrl();
        if (u) {
            /* Manual recovery: trust=true resets the done latch and allows
             * the unlisted final-page hosts the HUD offered. */
            e.preventDefault();
            go(u, true);
        }
    }

    function onPageShow(e) {
        if (!e || !e.persisted) { return; }
        log('pageshow persisted — reinitialising');
        done = false;
        navigating = false;
        stopped = false;
        booted = false;
        restored = false;
        startedAt = now();
        lastStage = -1;
        clickCount = 0;
        lastClickKey = '';
        awaitingNavSince = 0;
        captchaSince = 0;
        captchaState = '';
        captchaSeenAt = 0;
        captchaSubmits = 0;
        captchaLastAt = 0;
        destCacheVersion = -1;
        boot();
    }

    function boot() {
        if (booted || stopped || done) { return; }
        booted = true;
        startedAt = now();

        if (!shouldActivate()) {
            log('not a share path — staying inert');
            return;
        }

        hud.mount();
        hud.set('fork ' + CFG.version + ' — ready', '#60a5fa');
        hud.onOpen = function (u) { go(u, true); };

        const early = fromQuery();
        if (early) { go(early); return; }

        if (CFG.appeaseBait) { installBaitPatch(); }
        if (CFG.blockAds) { installScriptBlock(); }
        if (CFG.fastTimers) { installFastTimers(); }

        let mo = null;
        try {
            mo = new _MutationObserver(function () {
                domVersion++;
                tick();
            });
            mo.observe(document.documentElement, { childList: true, subtree: true });
            addHook(function () { try { mo.disconnect(); } catch (e) {} });
        } catch (e) {}

        document.addEventListener('keydown', onKey, true);
        addHook(function () { document.removeEventListener('keydown', onKey, true); });

        /* pageshow is registered once at the bottom of the script, not per
         * boot — boot() runs again on every bfcache restore and would
         * otherwise stack a duplicate handler each time. */

        log('active on', location.href);
        tick();
        loop();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
        _setTimeout(boot, 1500);
    } else {
        boot();
    }

    window.addEventListener('pagehide', function () {
        if (CFG.restoreOnExit) { restoreAll(); }
    });

    window.addEventListener('pageshow', onPageShow);

    /* ======================================================================
     * 14. Public surface
     * ====================================================================== */
    try {
        window.__EXG = {
            version: CFG.version,
            config: CFG,
            diag: diag,
            selftest: selftest,
            restore: restoreAll,
            /* Manual-trusted (resets the done latch, bypasses the allowlist
             * but not the ad/shortener refusals) — same path as HUD/Alt+G. */
            go: function (u) { return go(u, true); },
            final: function () { return finalDestination(); },
            offer: function () { return finalOfferUrl(); }
        };
    } catch (e) {}
})();
