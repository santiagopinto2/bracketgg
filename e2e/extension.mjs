// Tests the browser extension (extension/): first its link logic against the contract in
// e2e/fixtures/startgg-links.json, then the extension itself, loaded in Chromium against fake start.gg
// and BracketGG pages. No request leaves the machine: every address is answered here.
//
//   node e2e/extension.mjs [out dir]      everything; screenshots go to the out dir (e2e-out/extension)
//   node e2e/extension.mjs --logic        only the link logic (needs no browser)
//
// The browser part needs the playwright package and its Chromium. Prints a JSON report, exits 1 if a check fails.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';

const links = createRequire(import.meta.url)('../extension/links.js');
const logicOnly = process.argv.includes('--logic');
const outDir = path.resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'e2e-out/extension');

const report = { checks: [] };
const check = (name, ok, detail) => report.checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });

const SGG = 'https://www.start.gg';
const BGG = 'https://bracket.santiagopinto.dev';
const ELSEWHERE = 'https://elsewhere.example';

// ---- The link logic ----
const contract = JSON.parse(readFileSync(new URL('./fixtures/startgg-links.json', import.meta.url)));
for (const { link, path: expected } of contract) {
    const got = links.bracketPath(link);
    check(`contract: ${JSON.stringify(link)}`, got === expected, { expected, got });
}

// Where the button shows: every page the contract has a path for, except registering, paying, and managing
const buttonCases = [
    [`${SGG}/tournament/genesis-x`, `${BGG}/tournament/genesis-x`],
    [`${SGG}/tournament/genesis-x/event/melee-singles/brackets/1/2?tab=sets#top`, `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`],
    [`${SGG}/tournament/genesis-x/event/melee-singles/matches`, `${BGG}/tournament/genesis-x/event/melee-singles/matches`],
    [`${SGG}/tournament/register/details`, `${BGG}/tournament/register/details`], // a tournament called "register"
    [`${SGG}/tournament/genesis-x/event/shop/overview`, `${BGG}/tournament/genesis-x/event/shop/overview`], // an event called "shop"
    [`${SGG}/tournament/genesis-x/register`, null],
    [`${SGG}/tournament/genesis-x/Register/checkout`, null],
    [`${SGG}/tournament/genesis-x/shop/merch-store-73`, null],
    [`${SGG}/tournament/genesis-x/event/melee-singles/register`, null],
    [`${SGG}/admin/tournament/genesis-x/brackets`, null],
    [`${SGG}/user/abc123`, null],
    [`${BGG}/tournament/genesis-x`, null],
];
for (const [link, expected] of buttonCases) {
    const got = links.openUrl(link);
    check(`button: ${link}`, got === expected, { expected, got });
}

// "Always open in BracketGG": only BracketGG's own kinds of page, only on a fresh arrival from somewhere
// other than BracketGG and start.gg
const arrive = (url, referrer = '', type = 'navigate') => links.autoOpenUrl({ url, referrer, type });
const autoCases = [
    ['a tournament', arrive(`${SGG}/tournament/genesis-x`), `${BGG}/tournament/genesis-x`],
    ['its details', arrive(`${SGG}/tournament/genesis-x/details`), `${BGG}/tournament/genesis-x/details`],
    ['its events', arrive(`${SGG}/tournament/genesis-x/events`), `${BGG}/tournament/genesis-x/events`],
    ['its attendees', arrive(`${SGG}/tournament/genesis-x/attendees`), `${BGG}/tournament/genesis-x/attendees`],
    ['an event', arrive(`${SGG}/tournament/genesis-x/event/melee-singles`), `${BGG}/tournament/genesis-x/event/melee-singles`],
    ['an event overview', arrive(`${SGG}/tournament/genesis-x/event/melee-singles/overview`), `${BGG}/tournament/genesis-x/event/melee-singles/overview`],
    ['a bracket', arrive(`${SGG}/tournament/genesis-x/event/melee-singles/brackets/1/2?x=1#y`, 'https://www.google.com/'), `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`],
    ['a prerendered page', arrive(`${SGG}/tournament/genesis-x`, '', 'prerender'), `${BGG}/tournament/genesis-x`],
    ['a page BracketGG has no kind for', arrive(`${SGG}/tournament/genesis-x/event/melee-singles/matches`), null],
    ['another tournament tab', arrive(`${SGG}/tournament/genesis-x/schedule`), null],
    ['registration', arrive(`${SGG}/tournament/genesis-x/register`), null],
    ['checkout', arrive(`${SGG}/tournament/genesis-x/register/checkout`), null],
    ['a shop', arrive(`${SGG}/tournament/genesis-x/shop/merch-store-73`), null],
    ['admin', arrive(`${SGG}/admin/tournament/genesis-x`), null],
    ['the home page', arrive(`${SGG}/`), null],
    ['from BracketGG', arrive(`${SGG}/tournament/genesis-x`, `${BGG}/`), null],
    ['from start.gg', arrive(`${SGG}/tournament/genesis-x`, `${SGG}/user/abc`), null],
    ['from a start.gg subdomain', arrive(`${SGG}/tournament/genesis-x`, 'https://login.start.gg/'), null],
    ['from a look-alike of BracketGG', arrive(`${SGG}/tournament/genesis-x`, 'https://bracket.santiagopinto.dev.evil.example/'), `${BGG}/tournament/genesis-x`],
    ['with the stay mark and no referrer', arrive(`${SGG}/tournament/genesis-x${links.STAY_MARK}`), null],
    ['a reload', arrive(`${SGG}/tournament/genesis-x`, '', 'reload'), null],
    ['Back or Forward', arrive(`${SGG}/tournament/genesis-x`, '', 'back_forward'), null],
];
for (const [name, got, expected] of autoCases) check(`always open: ${name}`, got === expected, { expected, got });
check('the stay mark comes off the address', links.withoutStayMark(`${SGG}/tournament/genesis-x?a=1${links.STAY_MARK}`) === `${SGG}/tournament/genesis-x?a=1`);

// The manifest asks for nothing beyond storage and start.gg
const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url)));
const startggOnly = list => Array.isArray(list) && list.length > 0 && list.every(pattern => /^https:\/\/(www\.)?start\.gg\/\*$/.test(pattern));
check('manifest: version 3', manifest.manifest_version === 3);
check('manifest: the only permission is storage', JSON.stringify(manifest.permissions) === '["storage"]', manifest.permissions);
check('manifest: host access is start.gg only', startggOnly(manifest.host_permissions) && !manifest.optional_host_permissions && !manifest.optional_permissions, manifest.host_permissions);
check('manifest: content scripts run on start.gg only', manifest.content_scripts.every(script => startggOnly(script.matches)));
check('manifest: no background script', !manifest.background);

if (!logicOnly) await browserChecks();

const failed = report.checks.filter(c => !c.ok);
report.summary = { checks: report.checks.length, failed: failed.length };
console.log(JSON.stringify(logicOnly && failed.length === 0 ? report.summary : report, null, 2));
process.exit(failed.length ? 1 : 0);

// ---- The extension in Chromium ----
async function browserChecks() {
    const { chromium } = await import('playwright');
    mkdirSync(outDir, { recursive: true });
    const extensionDir = realpathSync(path.resolve(import.meta.dirname, '../extension'));
    // Chromium names an unpacked extension after its folder: the first 32 hex digits of the path's SHA-256, as a to p
    const extensionId = [...createHash('sha256').update(extensionDir).digest('hex').slice(0, 32)]
        .map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join('');
    const popupUrl = `chrome-extension://${extensionId}/popup.html`;

    // Extensions load only in a persistent context, in the full Chromium (its new headless mode)
    const context = await chromium.launchPersistentContext(mkdtempSync(path.join(tmpdir(), 'bgg-extension-')), {
        channel: 'chromium',
        headless: true,
        viewport: { width: 1280, height: 800 },
        args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    context.setDefaultTimeout(10000);

    // A fake start.gg: one page for every address, which changes address without reloading like the
    // real one. Its bars are where the real site's were measured (2027-01-01): a 56px top bar; under
    // 1000px a 59px bottom bar with a 56px "Register" bar on it; a badge at the bottom right. Its
    // stylesheet tries to restyle every link and div, and its Content-Security-Policy allows no inline style.
    const startggCss = `
        body { margin: 0; padding: 72px 16px 140px; font-family: Georgia, serif; }
        a { color: rgb(0, 0, 255) !important; font-size: 40px !important; text-transform: uppercase !important; background: lime !important; border: 5px dashed purple !important; }
        div { outline: 3px solid lime; }
        span { letter-spacing: 9px !important; }
        #bracketgg-open-host { display: none; position: static; top: 0; left: 0; opacity: 0.1; transform: rotate(9deg); }
        .bar { position: fixed; left: 0; width: 100%; box-sizing: border-box; padding: 0 16px; display: flex; align-items: center; background: #101828; color: #fff; outline: 0; }
        #top { top: 0; height: 56px; z-index: 50; }
        #bottom-nav { bottom: 0; height: 59px; z-index: 1051; display: none; }
        #register-bar { bottom: 59px; height: 56px; z-index: 50; background: #2563eb; display: none; }
        #badge { position: fixed; right: 0; bottom: 14px; width: 70px; height: 60px; background: #ccc; outline: 0; }
        @media (max-width: 999px) { #bottom-nav, #register-bar { display: flex; } }
    `;
    const startggJs = `
        window.loadId = String(Math.random());
        const draw = () => { document.getElementById('where').textContent = location.pathname; };
        window.go = path => { history.pushState({}, '', path); draw(); };
        window.addEventListener('popstate', draw);
        document.addEventListener('DOMContentLoaded', draw);
    `;
    const startggHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>fake start.gg</title>
        <link rel="stylesheet" href="/site.css"><script src="/site.js"></script></head><body>
        <div id="top" class="bar">fake start.gg</div>
        <h1 id="where"></h1>
        <p><a id="own" href="/tournament/genesis-x/details">a link of start.gg's own</a></p>
        <div id="register-bar" class="bar">Register</div>
        <div id="bottom-nav" class="bar">Menu · Home · Search · Rankings · Log in</div>
        <div id="badge"></div>
        </body></html>`;
    // A fake BracketGG, with the ways back to start.gg: a plain link as the site makes them (rel="noopener",
    // and the server's Referrer-Policy), the same in a new tab, and one that sends no referrer but has the stay mark
    const bracketggHtml = `<!doctype html><html><head><meta charset="utf-8"><title>fake BracketGG</title></head><body style="background:#303030;color:#fff;font-family:sans-serif">
        <h1>fake BracketGG</h1>
        <p><a id="back" href="${SGG}/tournament/genesis-x/details" rel="noopener">View on start.gg</a></p>
        <p><a id="back-new-tab" href="${SGG}/tournament/genesis-x/details" target="_blank" rel="noopener">View on start.gg (new tab)</a></p>
        <p><a id="back-marked" href="${SGG}/tournament/genesis-x/details${links.STAY_MARK}" rel="noopener noreferrer">View on start.gg (no referrer, marked)</a></p>
        </body></html>`;
    const elsewhereHtml = `<!doctype html><html><head><meta charset="utf-8"><title>elsewhere</title></head><body>
        <a id="bracket" href="${SGG}/tournament/genesis-x/event/melee-singles/brackets/1/2?tab=sets#top">a bracket on start.gg</a>
        </body></html>`;

    const outside = [];
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.protocol === 'chrome-extension:') return route.continue();
        if (url.origin === SGG) {
            if (url.pathname === '/site.css') return route.fulfill({ contentType: 'text/css', body: startggCss });
            if (url.pathname === '/site.js') return route.fulfill({ contentType: 'text/javascript', body: startggJs });
            return route.fulfill({ contentType: 'text/html', body: startggHtml, headers: { 'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'" } });
        }
        if (url.origin === BGG) return route.fulfill({ contentType: 'text/html', body: bracketggHtml, headers: { 'referrer-policy': 'strict-origin-when-cross-origin' } });
        if (url.origin === ELSEWHERE) return route.fulfill({ contentType: 'text/html', body: elsewhereHtml });
        outside.push(url.href);
        return route.abort();
    });

    // What the page itself can see of the button (its shadow root is open)
    const buttonHref = page => page.evaluate(() => document.getElementById('bracketgg-open-host')?.shadowRoot?.querySelector('a')?.href ?? null).catch(() => undefined);
    const button = page => page.locator('#bracketgg-open-host a');
    async function until(read, wanted, ms = 5000) {
        const end = Date.now() + ms;
        let got = await read();
        while (got !== wanted && Date.now() < end) {
            await sleep(100);
            got = await read();
        }
        return got;
    }
    // A page the extension may leave while it loads, so the load itself may not finish
    const visit = (page, url) => page.goto(url, { waitUntil: 'commit' }).catch(() => {});
    const urlBecomes = (page, wanted) => until(async () => page.url(), wanted);
    // Long enough for the extension to have left, if it was going to
    async function stays(page, wanted) {
        await until(async () => page.url(), wanted);
        await sleep(1200);
        return page.url();
    }
    const box = (page, selector) => page.evaluate(sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return r.width && r.height ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
    }, selector);
    const overlap = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

    try {
        const page = context.pages()[0] ?? await context.newPage();

        // ---- The button, with the setting off ----
        await page.goto(`${SGG}/tournament/genesis-x/details?tab=1#top`);
        let href = await until(() => buttonHref(page), `${BGG}/tournament/genesis-x/details`);
        check('button: a tournament page links to the same page on BracketGG', href === `${BGG}/tournament/genesis-x/details`, href);
        check('setting off: the page stays on start.gg', page.url() === `${SGG}/tournament/genesis-x/details?tab=1#top`, page.url());
        check('button: says "Open in BracketGG"', (await button(page).innerText()).trim() === 'Open in BracketGG');
        const loadId = await page.evaluate(() => window.loadId);

        // start.gg's styles don't change it, and it adds none to start.gg
        const look = await page.evaluate(() => {
            const host = document.getElementById('bracketgg-open-host');
            const a = getComputedStyle(host.shadowRoot.querySelector('a'));
            const label = getComputedStyle(host.shadowRoot.querySelector('span'));
            const hostStyle = getComputedStyle(host);
            const own = getComputedStyle(document.getElementById('own'));
            return {
                fontSize: a.fontSize, background: a.backgroundColor, color: a.color, transform: a.textTransform, borderStyle: a.borderTopStyle, borderWidth: a.borderTopWidth,
                spacing: label.letterSpacing, hostDisplay: hostStyle.display, hostPosition: hostStyle.position, hostOpacity: hostStyle.opacity, hostTransform: hostStyle.transform, hostOutline: hostStyle.outlineStyle,
                ownColor: own.color, ownFontSize: own.fontSize, pageSheets: document.styleSheets.length, pageStyleTags: document.querySelectorAll('style').length,
            };
        });
        check("button: start.gg's styles don't change it",
            look.fontSize === '14px' && look.background === 'rgb(216, 22, 22)' && look.color === 'rgb(255, 255, 255)' && look.transform === 'none' && look.borderStyle === 'solid' && look.borderWidth === '1px'
            && look.spacing === 'normal' && look.hostDisplay === 'block' && look.hostPosition === 'fixed' && look.hostOpacity === '1' && look.hostTransform === 'none' && look.hostOutline === 'none', look);
        check("button: its styles don't reach start.gg", look.ownColor === 'rgb(0, 0, 255)' && look.ownFontSize === '40px' && look.pageSheets === 1 && look.pageStyleTags === 0, look);

        // Where it sits on a wide screen: inside the window, clear of start.gg's bar and badge
        let spot = await page.evaluate(() => { const r = document.getElementById('bracketgg-open-host').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
        check('button (wide): inside the window, clear of the top bar and the badge',
            spot.left >= 0 && spot.top >= 0 && spot.right <= 1280 && spot.bottom <= 800 && !overlap(spot, await box(page, '#top')) && !overlap(spot, await box(page, '#badge')), spot);
        await page.screenshot({ path: path.join(outDir, 'button-desktop.png') });
        await button(page).screenshot({ path: path.join(outDir, 'button.png') });
        await button(page).hover();
        await button(page).screenshot({ path: path.join(outDir, 'button-hover.png') });
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        await page.mouse.move(5, 300);
        const focused = await page.evaluate(() => {
            const host = document.activeElement;
            return { id: host?.id, ring: host?.shadowRoot ? getComputedStyle(host.shadowRoot.querySelector('a')).boxShadow : null, visible: !!host?.shadowRoot?.querySelector('a:focus-visible') };
        });
        check('button: the keyboard reaches it, and it shows a focus ring', focused.id === 'bracketgg-open-host' && focused.visible && /5px/.test(focused.ring ?? ''), focused);
        const ringBox = await button(page).boundingBox();
        await page.screenshot({ path: path.join(outDir, 'button-focus.png'), clip: { x: ringBox.x - 10, y: ringBox.y - 10, width: ringBox.width + 20, height: ringBox.height + 20 } });

        // Address changes without a reload
        const follow = async (name, to, wanted) => {
            await page.evaluate(p => window.go(p), to);
            const got = await until(() => buttonHref(page), wanted);
            check(`no reload: ${name}`, got === wanted, { to, wanted, got });
        };
        await follow('an event', '/tournament/genesis-x/event/melee-singles', `${BGG}/tournament/genesis-x/event/melee-singles`);
        await follow('a bracket', '/tournament/genesis-x/event/melee-singles/brackets/1/2?tab=sets', `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`);
        await follow('the attendees', '/tournament/genesis-x/attendees', `${BGG}/tournament/genesis-x/attendees`);
        await follow('a profile has no button', '/user/abc123', null);
        await follow('a tournament again', '/tournament/port-priority-dx', `${BGG}/tournament/port-priority-dx`);
        await follow('registration has no button', '/tournament/port-priority-dx/register', null);
        await follow('admin has no button', '/admin/tournament/port-priority-dx/brackets', null);
        await follow('a shop has no button', '/tournament/port-priority-dx/shop/merch', null);
        await follow('the home page has no button', '/', null);
        await follow('an event once more', '/tournament/port-priority-dx/event/melee-singles', `${BGG}/tournament/port-priority-dx/event/melee-singles`);
        await page.goBack();
        href = await until(() => buttonHref(page), null);
        check('no reload: Back to a page without a button takes it away', href === null, href);
        await page.goForward();
        href = await until(() => buttonHref(page), `${BGG}/tournament/port-priority-dx/event/melee-singles`);
        check('no reload: Forward brings it back', href === `${BGG}/tournament/port-priority-dx/event/melee-singles`, href);
        check('no reload: the page never reloaded', await page.evaluate(() => window.loadId) === loadId);
        check('button: only one on the page', await page.evaluate(() => document.querySelectorAll('#bracketgg-open-host').length) === 1);

        // start.gg redrawing the whole document doesn't lose it
        await page.evaluate(() => document.getElementById('bracketgg-open-host').remove());
        href = await until(() => buttonHref(page), `${BGG}/tournament/port-priority-dx/event/melee-singles`);
        check('button: comes back if start.gg removes it', href === `${BGG}/tournament/port-priority-dx/event/melee-singles`, href);

        // A phone: under the top bar, clear of the bars along the bottom
        await page.setViewportSize({ width: 390, height: 844 });
        await sleep(200);
        spot = await page.evaluate(() => { const r = document.getElementById('bracketgg-open-host').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
        const bars = [await box(page, '#top'), await box(page, '#register-bar'), await box(page, '#bottom-nav')];
        check('button (phone): inside the window, clear of the top, Register, and bottom bars',
            spot.left >= 0 && spot.top >= 0 && spot.right <= 390 && spot.bottom <= 844 && bars.every(bar => bar && !overlap(spot, bar)), { spot, bars });
        await page.screenshot({ path: path.join(outDir, 'button-phone.png') });
        await page.setViewportSize({ width: 1280, height: 800 });

        // A click opens BracketGG in the same tab, and Back returns
        const tabsBefore = context.pages().length;
        await button(page).click();
        let at = await urlBecomes(page, `${BGG}/tournament/port-priority-dx/event/melee-singles`);
        check('button: a click opens BracketGG in the same tab', at === `${BGG}/tournament/port-priority-dx/event/melee-singles` && context.pages().length === tabsBefore, at);
        await page.goBack();
        at = await stays(page, `${SGG}/tournament/port-priority-dx/event/melee-singles`);
        check('button: Back returns to start.gg', at === `${SGG}/tournament/port-priority-dx/event/melee-singles`, at);

        // ---- The popup ----
        await page.goto(`${SGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`);
        const popup = await context.newPage();
        await popup.setViewportSize({ width: 320, height: 330 });
        await popup.emulateMedia({ colorScheme: 'dark' });
        const opened = await popup.goto(popupUrl).then(() => true, error => String(error));
        check('popup: opens', opened === true, { popupUrl, opened });
        // The popup sees an address only for start.gg tabs, which is how the test finds the tab
        const tabs = await popup.evaluate(() => chrome.tabs.query({}));
        const tab = tabs.find(t => t.url?.startsWith('https://www.start.gg/'));
        check('popup: sees the address of a start.gg tab and of no other', !!tab && tabs.filter(t => t.url && !t.url.startsWith('https://www.start.gg/') && !t.url.startsWith('chrome-extension://')).length === 0, tabs.map(t => t.url ?? null));
        await popup.goto(`${popupUrl}?tab=${tab.id}`);
        await popup.waitForFunction(() => !document.getElementById('open').disabled).catch(() => {});
        check('popup: the open button is on for a tournament page', await popup.locator('#open').isEnabled());
        check('popup: no hint then', await popup.locator('#hint').isHidden());
        check('popup: "Always open in BracketGG" starts off', !(await popup.locator('#always').isChecked()));
        check('popup: nothing is saved before the setting is touched', JSON.stringify(await popup.evaluate(() => chrome.storage.local.get())) === '{}');
        await popup.screenshot({ path: path.join(outDir, 'popup-dark.png'), fullPage: true });
        await popup.emulateMedia({ colorScheme: 'light' });
        await popup.screenshot({ path: path.join(outDir, 'popup-light.png'), fullPage: true });
        await popup.emulateMedia({ colorScheme: 'dark' });

        const closed = popup.waitForEvent('close').then(() => true, () => false);
        await popup.locator('#open').click();
        at = await urlBecomes(page, `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`);
        check("popup: the open button opens BracketGG in the tab it's for", at === `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`, at);
        check('popup: closes after opening', await closed);

        // On a tab that isn't a start.gg tournament the button is off. The setting is turned on here.
        const popup2 = await context.newPage();
        await popup2.setViewportSize({ width: 320, height: 330 });
        await popup2.emulateMedia({ colorScheme: 'dark' });
        await popup2.goto(`${popupUrl}?tab=${tab.id}`);
        await popup2.waitForFunction(() => !document.getElementById('hint').hidden).catch(() => {});
        check('popup: the open button is off on another site', await popup2.locator('#open').isDisabled(), await popup2.locator('#hint').innerText());
        await popup2.locator('#always').click();
        const saved = await until(() => popup2.evaluate(() => chrome.storage.local.get().then(s => s.alwaysOpen)), true);
        check('popup: turning the setting on saves it', saved === true, saved);
        await sleep(400); // the switch slides
        const switchColor = await popup2.evaluate(() => getComputedStyle(document.getElementById('always')).backgroundColor);
        check('popup: the switch turns green when on', switchColor === 'rgb(0, 168, 0)', switchColor);
        await popup2.screenshot({ path: path.join(outDir, 'popup-other-site-on.png'), fullPage: true });
        await popup2.reload();
        check('popup: the setting is still on when the popup opens again', await until(() => popup2.locator('#always').isChecked(), true) === true);
        await page.goto(`${SGG}/user/abc123`);
        await popup2.reload();
        await popup2.waitForFunction(() => !document.getElementById('hint').hidden).catch(() => {});
        const noVersion = await popup2.locator('#hint').innerText();
        check('popup: says so on a start.gg page BracketGG has no version of', await popup2.locator('#open').isDisabled() && /no BracketGG version/.test(noVersion), noVersion);

        // ---- "Always open in BracketGG" on ----
        // A link from another site goes straight to BracketGG, and Back goes to that site, not to start.gg
        await page.goto(`${ELSEWHERE}/`);
        await page.locator('#bracket').click();
        at = await urlBecomes(page, `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`);
        check('setting on: a bracket link from another site opens in BracketGG', at === `${BGG}/tournament/genesis-x/event/melee-singles/brackets/1/2`, at);
        await page.goBack();
        at = await stays(page, `${ELSEWHERE}/`);
        check("setting on: Back returns to the site the link was on, and stays there", at === `${ELSEWHERE}/`, at);

        for (const [name, from] of [['a tournament', '/tournament/genesis-x'], ['the attendees', '/tournament/genesis-x/attendees'], ['an event', '/tournament/genesis-x/event/melee-singles/overview']]) {
            await page.goto(`${ELSEWHERE}/`);
            await visit(page, SGG + from);
            at = await urlBecomes(page, BGG + from);
            check(`setting on: ${name} opens in BracketGG`, at === BGG + from, at);
        }
        for (const [name, from, hasButton] of [
            ['registration', '/tournament/genesis-x/register', false],
            ['checkout', '/tournament/genesis-x/register/checkout', false],
            ['a shop', '/tournament/genesis-x/shop/merch-store-73', false],
            ['admin', '/admin/tournament/genesis-x/brackets', false],
            ['a profile', '/user/abc123', false],
            ['the home page', '/', false],
            ["a tournament tab BracketGG has no page for", '/tournament/genesis-x/schedule', true],
        ]) {
            await page.goto(`${ELSEWHERE}/`);
            await visit(page, SGG + from);
            at = await stays(page, SGG + from);
            href = await buttonHref(page);
            check(`setting on: ${name} stays on start.gg`, at === SGG + from && (href !== null) === hasButton, { at, button: href });
        }

        // Arriving from BracketGG: stay on start.gg, with the button
        const arrived = async name => {
            const target = await until(() => buttonHref(page), `${BGG}/tournament/genesis-x/details`);
            check(`from BracketGG (${name}): the button is there`, target === `${BGG}/tournament/genesis-x/details`, target);
        };
        await page.goto(`${BGG}/tournament/genesis-x/details`);
        await page.locator('#back').click();
        at = await stays(page, `${SGG}/tournament/genesis-x/details`);
        check('from BracketGG (a plain link): stays on start.gg', at === `${SGG}/tournament/genesis-x/details`, { at, referrer: await page.evaluate(() => document.referrer).catch(() => null) });
        await arrived('a plain link');
        await page.reload();
        at = await stays(page, `${SGG}/tournament/genesis-x/details`);
        check('from BracketGG: a reload stays on start.gg', at === `${SGG}/tournament/genesis-x/details`, at);

        await page.goto(`${BGG}/tournament/genesis-x/details`);
        await page.locator('#back-marked').click();
        at = await stays(page, `${SGG}/tournament/genesis-x/details`);
        check('from BracketGG (no referrer, stay mark): stays on start.gg, and the mark comes off the address', at === `${SGG}/tournament/genesis-x/details`, { at, referrer: await page.evaluate(() => document.referrer).catch(() => null) });
        await arrived('no referrer, stay mark');

        await page.goto(`${BGG}/tournament/genesis-x/details`);
        const [newTab] = await Promise.all([context.waitForEvent('page'), page.locator('#back-new-tab').click()]);
        at = await stays(newTab, `${SGG}/tournament/genesis-x/details`);
        check('from BracketGG (a new tab): stays on start.gg', at === `${SGG}/tournament/genesis-x/details`, at);
        await newTab.close();

        // Inside start.gg: a click that changes the address never leaves, nor does a reload, Back, or Forward
        await page.goto(`${SGG}/user/abc123`);
        await page.evaluate(() => window.go('/tournament/genesis-x'));
        at = await stays(page, `${SGG}/tournament/genesis-x`);
        check('setting on: a click inside start.gg stays on start.gg', at === `${SGG}/tournament/genesis-x`, at);
        href = await until(() => buttonHref(page), `${BGG}/tournament/genesis-x`);
        check('setting on: the button is still there', href === `${BGG}/tournament/genesis-x`, href);
        await page.reload();
        at = await stays(page, `${SGG}/tournament/genesis-x`);
        check('setting on: a reload stays on start.gg', at === `${SGG}/tournament/genesis-x`, at);
        await page.goto(`${ELSEWHERE}/`);
        await page.goBack();
        at = await stays(page, `${SGG}/tournament/genesis-x`);
        check('setting on: Back to a start.gg page stays on it', at === `${SGG}/tournament/genesis-x`, at);

        // Off again
        await popup2.reload();
        await until(() => popup2.locator('#always').isChecked(), true);
        await popup2.locator('#always').click();
        const off = await until(() => popup2.evaluate(() => chrome.storage.local.get().then(s => s.alwaysOpen)), false);
        check('popup: turning the setting off saves it', off === false, off);
        await page.goto(`${ELSEWHERE}/`);
        await page.locator('#bracket').click();
        at = await stays(page, `${SGG}/tournament/genesis-x/event/melee-singles/brackets/1/2?tab=sets#top`);
        check('setting off again: the link opens start.gg', at === `${SGG}/tournament/genesis-x/event/melee-singles/brackets/1/2?tab=sets#top`, at);

        check('no request went anywhere but the fake sites', outside.length === 0, outside);
    } catch (error) {
        check('the browser checks ran to the end', false, String(error?.stack ?? error));
    } finally {
        await context.close().catch(() => {});
    }
}
