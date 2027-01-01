// Runs on start.gg pages: the "Open in BracketGG" button, and the "Always open in BracketGG" setting.
(() => {
    'use strict';

    const links = globalThis.BracketGGLinks;
    const api = globalThis.browser ?? globalThis.chrome;
    const HOST_ID = 'bracketgg-open-host';

    // ---- Always open in BracketGG ----
    // Decided once, as the page loads. Clicks inside start.gg never leave it: someone already using
    // start.gg (registering, say) stays there and has the button.
    const load = performance.getEntriesByType('navigation')[0];
    const arrival = { url: location.href, referrer: document.referrer, type: load ? load.type : 'navigate' };
    if (links.hasStayMark(arrival.url)) {
        history.replaceState(history.state, '', links.withoutStayMark(arrival.url));
    }
    const autoTarget = links.autoOpenUrl(arrival);
    if (autoTarget) {
        Promise.resolve()
            .then(() => api.storage.local.get({ alwaysOpen: false }))
            .then(saved => {
                // replace() leaves no start.gg entry behind, so Back goes to the page before it
                if (saved.alwaysOpen && links.openUrl(location.href) === autoTarget) location.replace(autoTarget);
            })
            .catch(() => { /* the extension was reloaded or removed: stay */ });
    }

    // ---- The button ----
    // It lives in a shadow root on an element beside <body>, so start.gg's styles can't reach it and
    // its own can't reach start.gg. Every rule on the host is !important, which beats the page's.
    // On a wide screen it sits at the bottom right, above the reCAPTCHA badge. Under 1000px start.gg
    // has bars along the bottom, so it sits under the top bar instead. z-index 1040 is below start.gg's
    // menus, bottom bar, and dialogs (1050 and up), so it never covers one.
    const CSS = `
        :host {
            all: initial !important;
            position: fixed !important;
            z-index: 1040 !important;
            right: 20px !important;
            bottom: 84px !important;
            display: block !important;
        }
        @media (max-width: 999px) {
            :host { top: 64px !important; right: 8px !important; bottom: auto !important; }
        }
        @media print {
            :host { display: none !important; }
        }
        a {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            box-sizing: border-box;
            height: 40px;
            padding: 0 16px 0 12px;
            border: 1px solid rgba(255, 255, 255, 0.55);
            border-radius: 20px;
            background: #d81616;
            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
            color: #fff;
            font: 600 14px/1 Roboto, "Helvetica Neue", Arial, sans-serif;
            letter-spacing: normal;
            text-decoration: none;
            white-space: nowrap;
            cursor: pointer;
            -webkit-tap-highlight-color: transparent;
        }
        a:hover { background: #b91212; }
        /* Two rings, so one of them shows on any page color. The outline is for forced-colors modes. */
        a:focus-visible { outline: 2px solid transparent; box-shadow: 0 0 0 2px #fff, 0 0 0 5px #1c1e21; }
        svg { flex: none; width: 18px; height: 18px; }
    `;

    let host = null;
    let anchor = null;
    let reattached = 0;

    function svg(tag, attributes) {
        const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
        return element;
    }

    function build() {
        host = document.createElement('div');
        host.id = HOST_ID;
        const root = host.attachShadow({ mode: 'open' });
        try {
            // A constructed sheet isn't an inline style, so a strict Content-Security-Policy allows it
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(CSS);
            root.adoptedStyleSheets = [sheet];
        } catch {
            const style = document.createElement('style');
            style.textContent = CSS;
            root.append(style);
        }
        anchor = document.createElement('a');
        const mark = svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
        mark.append(svg('path', {
            d: 'M4 6h7v12H4M11 12h9', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.5',
            'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }));
        const label = document.createElement('span');
        label.textContent = 'Open in BracketGG';
        anchor.append(mark, label);
        root.append(anchor);
    }

    // Shows the button for the current address, or takes it away on a page BracketGG doesn't have
    function update() {
        if (!document.documentElement) return;
        const target = links.openUrl(location.href);
        if (!target) {
            if (host) host.remove();
            return;
        }
        if (!host) build();
        if (anchor.href !== target) anchor.href = target;
        if (!host.isConnected) document.documentElement.append(host);
    }

    // start.gg changes pages without reloading. The Navigation API reports that where the browser has
    // it; the timer covers browsers without it.
    let shownFor = null;
    function addressChanged() {
        if (location.href === shownFor) return;
        shownFor = location.href;
        update();
    }

    function start() {
        addressChanged();
        window.addEventListener('popstate', addressChanged);
        window.addEventListener('hashchange', addressChanged);
        window.addEventListener('pageshow', addressChanged);
        if (globalThis.navigation && typeof globalThis.navigation.addEventListener === 'function') {
            globalThis.navigation.addEventListener('currententrychange', addressChanged);
        }
        setInterval(addressChanged, 1000);
        // If start.gg redraws the whole document and drops the button, put it back (a few times at most)
        new MutationObserver(() => {
            if (host && !host.isConnected && reattached < 20 && links.openUrl(location.href)) {
                reattached++;
                update();
            }
        }).observe(document.documentElement, { childList: true });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
})();
