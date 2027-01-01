// Turns a start.gg address into the same page on BracketGG. The page button, the "Always open in
// BracketGG" setting, and the popup all use this file; it touches no page and no browser API.
// e2e/fixtures/startgg-links.json is the contract for bracketPath, shared with the site.
(() => {
    'use strict';

    const BRACKETGG_ORIGIN = 'https://bracket.santiagopinto.dev';
    const BRACKETGG_HOST = new URL(BRACKETGG_ORIGIN).hostname;
    const STARTGG_HOSTS = ['start.gg', 'www.start.gg', 'smash.gg', 'www.smash.gg'];
    // A BracketGG link to start.gg can end in this, for visitors whose browser sends no referrer
    const STAY_MARK = '#from-bracketgg';

    // Registering, paying, and managing happen only on start.gg. A page with one of these words as a
    // part of its path gets no button and is never left.
    const STARTGG_ONLY = new Set([
        'register', 'registration', 'checkout', 'cart', 'shop', 'shops', 'payment', 'payments', 'pay',
        'order', 'orders', 'admin', 'manage', 'settings', 'edit', 'dashboard', 'login', 'signup',
        'check-in', 'checkin', 'waiver', 'invite', 'join', 'create',
    ]);
    // The pages "Always open in BracketGG" leaves start.gg for: the ones BracketGG has its own page for
    const TOURNAMENT_PAGES = new Set(['details', 'events', 'attendees']);
    const EVENT_PAGES = new Set(['overview', 'standings', 'brackets']);

    function parse(link) {
        try {
            return new URL(link);
        } catch {
            return null;
        }
    }

    // The BracketGG path for a start.gg link, or null when BracketGG has no such page
    function bracketPath(link) {
        const url = parse(link);
        if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
        if (!STARTGG_HOSTS.includes(url.hostname)) return null;
        const parts = url.pathname.split('/').filter(part => part.length > 0);
        if (parts[0] !== 'tournament' || parts.length < 2) return null;
        return '/' + parts.join('/');
    }

    // The parts of a BracketGG path after the tournament's name, in lowercase
    const pageParts = path => path.split('/').slice(3).map(part => part.toLowerCase());

    // True when a page is for registering, paying, or managing. The tournament's and the event's own
    // names don't count: a tournament can be called "register".
    function startggOnly(path) {
        const parts = pageParts(path);
        return parts.some((part, i) => STARTGG_ONLY.has(part) && !(i === 1 && parts[0] === 'event'));
    }

    // Where the button and the popup send a start.gg page, or null for a page with no button
    function openUrl(link) {
        const path = bracketPath(link);
        return path && !startggOnly(path) ? BRACKETGG_ORIGIN + path : null;
    }

    function knownPage(path) {
        const parts = pageParts(path);
        if (parts.length === 0) return true;
        if (parts[0] === 'event') return parts.length >= 2 && (parts.length === 2 || EVENT_PAGES.has(parts[2]));
        return parts.length === 1 && TOURNAMENT_PAGES.has(parts[0]);
    }

    function hostOf(link) {
        const url = parse(link);
        return url ? url.hostname : '';
    }

    // A visitor who came from BracketGG chose start.gg, and one who came from start.gg is already using it
    function cameFromBracketGGOrStartgg(referrer) {
        const host = hostOf(referrer);
        return host === BRACKETGG_HOST || STARTGG_HOSTS.includes(host) || host.endsWith('.start.gg');
    }

    const hasStayMark = link => (parse(link)?.hash ?? '') === STAY_MARK;

    function withoutStayMark(link) {
        const url = parse(link);
        if (!url) return link;
        url.hash = '';
        return url.href;
    }

    // Where "Always open in BracketGG" sends a page that has just loaded, or null to stay on start.gg.
    // `type` is the page load's kind (PerformanceNavigationTiming.type): only a fresh arrival leaves,
    // never a reload, Back, or Forward.
    function autoOpenUrl({ url, referrer, type }) {
        if (type === 'reload' || type === 'back_forward') return null;
        if (hasStayMark(url) || cameFromBracketGGOrStartgg(referrer)) return null;
        const target = openUrl(url);
        return target && knownPage(bracketPath(url)) ? target : null;
    }

    const api = { BRACKETGG_ORIGIN, STAY_MARK, bracketPath, openUrl, autoOpenUrl, hasStayMark, withoutStayMark };
    globalThis.BracketGGLinks = api;
    if (typeof module === 'object' && module.exports) module.exports = api;
})();
