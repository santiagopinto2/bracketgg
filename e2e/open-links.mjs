// Getting from a start.gg page to the same page here, for e2e/api-calls.mjs: /open with good, bad, and
// off-site links, the "Paste link" button with the clipboard granted, refused, and missing, the bookmark
// button's code run on faked start.gg pages, the Event Link box, and the web app manifest.
// Saves /open in both themes on a computer, an Android phone, and an iPhone to e2e-out/open-links/.
import { mkdirSync, readFileSync } from 'node:fs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const bracketLink = 'https://www.start.gg/tournament/test-tourney/event/test-event/brackets/1001/2001';
const bracketPath = '/tournament/test-tourney/event/test-event/brackets/1001/2001';
const eventLink = 'https://www.start.gg/tournament/test-tourney/event/test-event';
const eventPagePath = '/tournament/test-tourney/event/test-event';
const openWith = params => '/open?' + new URLSearchParams(params).toString();

// What /open shows: the ways in full, the ways behind a line to tap, and the message for a bad link
const shown = page => page.evaluate(() => ({
    first: [...document.querySelectorAll('.open-card')].map(el => el.dataset.way),
    rest: [...document.querySelectorAll('.open-more')].map(el => el.dataset.way),
    bad: document.querySelector('.open-bad')?.innerText.trim() ?? null,
    title: document.querySelector('.open h1')?.innerText.trim() ?? null,
}));
// The paste box: whether its text box is shown and has the focus, and what it says
const pasteState = page => page.evaluate(() => {
    const box = document.querySelector('.paste-box');
    return {
        boxShown: !!box && box.getBoundingClientRect().width > 0,
        focused: !!box && document.activeElement === box,
        message: document.querySelector('.paste-message')?.innerText.trim() ?? null,
    };
});
const arrived = (page, appUrl, path, timeout = 8000) => page.waitForURL(appUrl + path, { timeout }).then(() => true, () => false);
// Console errors that say something about the page: not the fonts these tests leave out
const watchErrors = page => {
    const errors = [];
    page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text().slice(0, 300)); });
    page.on('pageerror', e => errors.push(String(e.message).slice(0, 300)));
    return errors;
};
const pathOf = (page, appUrl) => page.url().startsWith(appUrl) ? page.url().slice(appUrl.length) : page.url();

export async function openLinkChecks({ browser, openPage, appUrl, check, report, devices }) {
    report.openLinks = {};
    const out = report.openLinks;
    const guarded = async (name, run) => {
        try {
            await run();
        } catch (e) {
            out[`${name} crashed`] = String(e.message).slice(0, 400);
            check(`open links: ${name}`, false, out[`${name} crashed`]);
        }
    };
    const desktop = { viewport: { width: 1280, height: 1000 }, colorScheme: 'dark' };
    const pixel = { ...devices['Pixel 7'], colorScheme: 'dark' };
    const iphone = { ...devices['iPhone 13'], colorScheme: 'dark' };

    // /open with a start.gg link goes to the same page here, in place of /open in the history
    await guarded('a good link', async () => {
        const { context, page, log, quiet } = await openPage(browser, () => null, desktop);
        await page.goto(appUrl + '/privacy');
        await page.goto(appUrl + openWith({ url: bracketLink + '/?tab=sets#top' }));
        const there = await arrived(page, appUrl, bracketPath);
        await quiet();
        const drawn = await page.locator('.set-tag').allInnerTexts();
        await page.goBack();
        await page.waitForTimeout(500);
        out.good = { there, at: pathOf(page, appUrl), drawn: drawn.includes('Alpha'), requests: log.length };
        check('open links: /open?url=<a start.gg bracket link> draws that bracket here, and Back skips /open', there && out.good.drawn && out.good.at === '/privacy', out.good);

        // As Android's share menu sends it: the link inside `text`, after the page's title
        await page.goto(appUrl + openWith({ title: 'Test Event', text: `Test Event ${eventLink}`, url: '' }));
        const fromText = await arrived(page, appUrl, eventPagePath);
        await page.goto(appUrl + openWith({ title: eventLink }));
        const fromTitle = await arrived(page, appUrl, eventPagePath);
        out.shared = { fromText, fromTitle };
        check('open links: the link is found in ?text= after a title, and in ?title=', fromText && fromTitle, out.shared);
        await context.close();
    });

    // Links that aren't start.gg tournament pages stay on /open, on this site, with a message
    await guarded('bad links', async () => {
        const { context, page, log, quiet } = await openPage(browser, () => null, desktop);
        const visited = [], dialogs = [], errors = watchErrors(page);
        page.on('framenavigated', frame => { if (frame === page.mainFrame()) visited.push(frame.url()); });
        page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss().catch(() => { }); });
        const bad = [
            { url: 'https://www.start.gg/user/abc123' },
            { url: 'https://www.start.gg/tournament/' },
            { url: 'https://evil.example/?u=https://www.start.gg/tournament/genesis-x' },
            { url: 'https://www.start.gg.evil.example/tournament/genesis-x' },
            { url: '//evil.example/tournament/genesis-x' },
            { url: 'javascript:alert(1)//start.gg/tournament/x' },
            { text: 'no link in this at all' },
        ];
        out.bad = [];
        for (const params of bad) {
            await page.goto(appUrl + openWith(params));
            await quiet(600);
            out.bad.push({ params, at: pathOf(page, appUrl).split('?')[0], ...await shown(page), pasteButton: await page.locator('.paste-button').count() });
        }
        out.badVisited = visited.filter(url => !url.startsWith(appUrl + '/'));
        out.badRequests = log.length;
        check('open links: a link that isn\'t a start.gg tournament page stays on /open, says so in plain words, and keeps the paste button',
            out.bad.length === bad.length && out.bad.every(b => b.at === '/open' && /isn't a start\.gg tournament page/.test(b.bad ?? '') && b.pasteButton === 1), out.bad);
        check('open links: an off-site or script link never leaves this site, runs nothing, and asks start.gg nothing',
            out.badVisited.length === 0 && dialogs.length === 0 && errors.length === 0 && log.length === 0, { visited: out.badVisited, dialogs, errors, requests: log.map(r => r.kind) });
        await context.close();
    });

    // The how-to page puts what fits the device first and keeps the rest a tap away
    await guarded('the how-to page', async () => {
        out.howTo = {};
        for (const [name, device] of Object.entries({ desktop, pixel, iphone })) {
            const { context, page, quiet } = await openPage(browser, () => null, device, { fonts: true });
            await page.goto(appUrl + '/open');
            await quiet(600);
            const state = await shown(page);
            // Every way behind a line opens with a tap on that line, and nothing is wider than the screen
            for (const line of await page.locator('.open-more summary').all()) await line.click();
            state.restOpen = await page.locator('.open-more[open] .open-more-body').count();
            state.fits = await page.evaluate(() => [...document.querySelectorAll('.open, .open *')].every(el => el.getBoundingClientRect().right <= innerWidth + 0.5));
            state.pasteHeight = await page.locator('.paste-button').first().evaluate(el => Math.round(el.getBoundingClientRect().height));
            state.iphoneSteps = await page.locator('[data-way="iphone"] ol').count();
            state.text = await page.locator('.open').innerText();
            out.howTo[name] = state;
            await context.close();
        }
        const { desktop: d, pixel: p, iphone: i } = out.howTo;
        check('open links: on a computer /open leads with the bookmark button, then the paste button, with the phones\' steps behind a line each',
            same(d.first, ['bookmark', 'paste']) && same(d.rest, ['android', 'iphone']) && d.restOpen === 2 && d.bad === null && d.fits, { ...d, text: undefined });
        check('open links: on an Android phone it leads with the paste button and Android\'s share menu steps, and fits the screen',
            same(p.first, ['paste', 'android']) && same(p.rest, ['bookmark', 'iphone']) && p.restOpen === 2 && p.fits && p.pasteHeight >= 44
            && /Add to Home screen/.test(p.text) && /Share, then BracketGG/.test(p.text), { ...p, text: undefined });
        check('open links: on an iPhone, with no Shortcut link yet, it leads with the paste button and shows no iPhone share steps anywhere',
            same(i.first, ['paste']) && same(i.rest, ['bookmark', 'android']) && i.fits && i.pasteHeight >= 44
            && [d, p, i].every(state => state.iphoneSteps === 0) && !/Shortcut/i.test(d.text + p.text + i.text), { ...i, text: undefined });
        check('open links: the bookmark steps name the keys that show the bookmarks bar', /Ctrl\s*\+\s*Shift\s*\+\s*B/.test(d.text) && /Cmd\s*\+\s*Shift\s*\+\s*B/.test(d.text), d.text.slice(0, 600));
    });

    // The bookmark button: a real link to drag, whose code opens the same path from a start.gg page
    await guarded('the bookmark button', async () => {
        const { context, page, quiet } = await openPage(browser, () => null, desktop);
        const errors = watchErrors(page);
        // Every other site is a blank page made here
        await context.route(url => !url.href.startsWith(appUrl), route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Not BracketGG</title><p>Another site</p>' }));
        await page.goto(appUrl + '/open');
        await quiet(600);
        const button = page.locator('a.open-bookmarklet');
        const href = await button.getAttribute('href') ?? '';
        const label = (await button.innerText()).trim();
        const code = decodeURIComponent(href.replace(/^javascript:/, ''));
        await button.click();
        await page.waitForTimeout(300);
        out.bookmark = { label, code, hint: await page.locator('.open-hint').innerText().catch(() => null), at: pathOf(page, appUrl), errors };
        check('open links: the bookmark button is a javascript: link named "Open in BracketGG" that carries this site\'s address',
            href.startsWith('javascript:') && label === 'Open in BracketGG' && code.includes(JSON.stringify(new URL(appUrl).origin)), { label, code });
        check('open links: clicking the bookmark button on /open explains that it is meant to be dragged, and goes nowhere',
            /Drag it to your bookmarks bar/.test(out.bookmark.hint ?? '') && out.bookmark.at === '/open' && errors.length === 0, out.bookmark);

        // The button's link followed on other pages, as a click on the bookmark does
        const clicks = [
            [bracketLink + '/?tab=sets#top', bracketPath],
            ['https://start.gg/tournament/test-tourney/details', '/tournament/test-tourney/details'],
            ['https://www.smash.gg/tournament/test-tourney', '/tournament/test-tourney'],
            ['https://www.start.gg/user/abc123', '/'],
            ['https://www.start.gg/', '/'],
            ['https://notstart.gg/tournament/test-tourney', '/'],
            ['https://example.com/tournament/test-tourney', '/'],
        ];
        out.bookmark.clicks = [];
        for (const [from, path] of clicks) {
            await page.goto(from);
            const [tab] = await Promise.all([
                context.waitForEvent('page', { timeout: 8000 }).catch(() => null),
                page.evaluate(link => { location.href = link; }, href).catch(() => { }),
            ]);
            const there = !!tab && await arrived(tab, appUrl, path);
            const at = tab ? pathOf(tab, appUrl) : null;
            await tab?.close();
            out.bookmark.clicks.push({ from, want: path, there, at, stayed: page.url(), tabs: context.pages().length });
        }
        check('open links: clicked on a start.gg tournament page the bookmark opens the same path here in a new tab, and start.gg stays open in its own',
            out.bookmark.clicks.slice(0, 3).every(c => c.there && c.stayed === c.from && c.tabs === 1), out.bookmark.clicks.slice(0, 3));
        check('open links: clicked on any other page the bookmark opens the home page in a new tab',
            out.bookmark.clicks.slice(3).every(c => c.there && c.at === '/' && c.stayed === c.from), out.bookmark.clicks.slice(3));

        // Where the browser refuses the new tab, the page opens in the same one
        await page.goto(clicks[0][0]);
        await page.evaluate(() => { window.open = () => null; });
        await page.evaluate(link => { location.href = link; }, href).catch(() => { });
        out.bookmark.refused = { there: await arrived(page, appUrl, clicks[0][1]), at: pathOf(page, appUrl), tabs: context.pages().length };
        check('open links: where the browser refuses the new tab, the bookmark opens the page in the same tab', out.bookmark.refused.there && out.bookmark.refused.tabs === 1, out.bookmark.refused);

        // The same bookmark as a file to import, for its icon
        await page.goto(appUrl + '/open');
        await quiet(600);
        const [download] = await Promise.all([
            page.waitForEvent('download', { timeout: 8000 }).catch(() => null),
            page.locator('button.open-download').click(),
        ]);
        const saved = download ? readFileSync(await download.path(), 'utf8') : '';
        out.bookmark.file = { name: download?.suggestedFilename() ?? null, text: saved.slice(0, 400) };
        check('open links: "Download the bookmark" saves a bookmark file with the button\'s own link and an icon',
            out.bookmark.file.name === 'bracketgg-bookmark.html' && saved.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>') && saved.includes(`<A HREF="${href}" ICON="data:image/png;base64,`)
            && pathOf(page, appUrl) === '/open', out.bookmark.file);
        await context.close();
    });

    // "Paste link" with the clipboard granted: Chromium's real clipboard
    await guarded('paste, clipboard granted', async () => {
        const { context, page, quiet } = await openPage(browser, () => null, { ...pixel, permissions: ['clipboard-read', 'clipboard-write'] });
        await page.goto(appUrl + '/open');
        await quiet(600);
        await page.evaluate(text => navigator.clipboard.writeText(text), `Test Event ${eventLink}`);
        await page.locator('.paste-button').click();
        const there = await arrived(page, appUrl, eventPagePath);

        await page.goto(appUrl + '/open');
        await quiet(600);
        await page.evaluate(() => navigator.clipboard.writeText('no link here'));
        await page.locator('.paste-button').click();
        await page.locator('.paste-message').waitFor({ timeout: 5000 }).catch(() => { });
        const noLink = { ...await pasteState(page), at: pathOf(page, appUrl) };
        out.pasteGranted = { there, noLink };
        check('open links: "Paste link" with the clipboard granted opens the start.gg link in it', there, out.pasteGranted);
        check('open links: when the clipboard has no start.gg link, the page says so and shows a text box with the focus',
            noLink.at === '/open' && noLink.boxShown && noLink.focused && /no start\.gg tournament link/.test(noLink.message ?? ''), noLink);
        await context.close();
    });

    // Refused (the browser's answer to readText is no) and unsupported (no navigator.clipboard at all)
    await guarded('paste, clipboard refused', async () => {
        out.pasteFallback = {};
        const refuse = () => { navigator.clipboard.readText = () => Promise.reject(new DOMException('Read permission denied.', 'NotAllowedError')); };
        const remove = () => { Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: true }); };
        for (const [name, script] of Object.entries({ refused: refuse, unsupported: remove })) {
            const { context, page, quiet } = await openPage(browser, () => null, pixel);
            await page.addInitScript(script);
            await page.goto(appUrl + '/open');
            await quiet(600);
            const before = await pasteState(page);
            await page.locator('.paste-button').click();
            await page.locator('.paste-message').waitFor({ timeout: 5000 }).catch(() => { });
            const after = await pasteState(page);
            // A link that isn't start.gg's, typed: the page says so and stays
            await page.keyboard.type('https://example.com/tournament/test-tourney');
            await page.keyboard.press('Enter');
            await page.waitForTimeout(300);
            const wrong = { ...await pasteState(page), at: pathOf(page, appUrl) };
            // Then a real one, typed into the same box
            await page.locator('.paste-box').fill(bracketLink);
            await page.locator('.paste-open').click();
            const there = await arrived(page, appUrl, bracketPath);
            out.pasteFallback[name] = { before, after, wrong, there };
            await context.close();
        }
        const ok = state => !state.before.boxShown && state.after.boxShown && state.after.focused && /Paste the link here/.test(state.after.message ?? '')
            && state.wrong.at === '/open' && /isn't a start\.gg tournament link/.test(state.wrong.message ?? '') && state.there;
        check('open links: when the browser refuses the clipboard, a text box appears with the focus, refuses a link that isn\'t start.gg\'s, and opens one that is', ok(out.pasteFallback.refused), out.pasteFallback.refused);
        check('open links: the same when the browser has no clipboard reading at all', ok(out.pasteFallback.unsupported), out.pasteFallback.unsupported);

        // A link pasted into the text box opens without pressing anything
        const { context, page, quiet } = await openPage(browser, () => null, pixel);
        await page.addInitScript(refuse);
        await page.goto(appUrl + '/open');
        await quiet(600);
        await page.locator('.paste-button').click();
        await page.locator('.paste-message').waitFor({ timeout: 5000 }).catch(() => { });
        await page.locator('.paste-box').evaluate((box, link) => {
            const data = new DataTransfer();
            data.setData('text', link);
            box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        }, eventLink);
        out.pasteIntoBox = await arrived(page, appUrl, eventPagePath);
        check('open links: a link pasted into the text box opens right away', out.pasteIntoBox, out.pasteIntoBox);
        await context.close();
    });

    // The ways in: the home page's paste button and link, the menu's entry, and the Event Link box
    await guarded('ways in', async () => {
        const { context, page, quiet } = await openPage(browser, () => null, desktop);
        await page.addInitScript(() => { navigator.clipboard.readText = () => Promise.resolve('https://www.start.gg/tournament/test-tourney/attendees'); });
        await page.goto(appUrl + '/');
        await quiet(600);
        const home = { text: await page.locator('app-about').innerText(), pasteButtons: await page.locator('app-about .paste-button').count() };
        await page.locator('app-about a[href="/open"]').click();
        home.link = await arrived(page, appUrl, '/open');
        await page.goto(appUrl + '/');
        await quiet(600);
        await page.locator('a.menu-open').click();
        home.menu = await arrived(page, appUrl, '/open');
        await page.goto(appUrl + '/');
        await quiet(600);
        await page.locator('app-about .paste-button').click();
        home.paste = await arrived(page, appUrl, '/tournament/test-tourney/attendees');
        out.home = home;
        check('open links: the home page has the paste button and a link to /open in place of "about works!", and the menu has an entry to /open',
            !/about works/.test(home.text) && home.pasteButtons === 1 && home.link && home.menu && home.paste, home);

        // The Event Link box
        const box = page.locator('app-search input');
        const enter = async text => {
            await box.fill(text);
            await box.press('Enter');
            await page.waitForTimeout(400);
        };
        await page.goto(appUrl + '/privacy');
        await quiet(600);
        await enter('https://example.com/brackets');
        const wrong = { at: pathOf(page, appUrl), error: await page.locator('app-search mat-error').innerText().catch(() => null) };
        await enter('   ');
        const empty = pathOf(page, appUrl);
        const results = [];
        for (const [text, path] of [
            ['https://www.start.gg/tournament/test-tourney/details?tab=1#top', '/tournament/test-tourney/details'],
            [`${appUrl}${eventPagePath}`, eventPagePath],
            ['https://bracket.santiagopinto.dev/tournament/test-tourney/attendees', '/tournament/test-tourney/attendees'],
            ['tournament/test-tourney', '/tournament/test-tourney'],
        ]) {
            await box.fill(text);
            await box.press('Enter');
            results.push({ text, there: await arrived(page, appUrl, path), at: pathOf(page, appUrl) });
        }
        out.eventLinkBox = { wrong, empty, results };
        check('open links: the Event Link box says "Not a start.gg tournament link." for any other text and stays on the page',
            wrong.at === '/privacy' && wrong.error === 'Not a start.gg tournament link.' && empty === '/privacy', { wrong, empty });
        check('open links: the Event Link box opens a start.gg link, this site\'s own links, and a bare "tournament/..." path', results.every(r => r.there), results);
        await context.close();
    });

    // The web app manifest: what Android needs to install the site and list it in the share menu
    await guarded('the manifest', async () => {
        const { context, page, quiet } = await openPage(browser, () => null, pixel);
        const errors = watchErrors(page);
        await page.goto(appUrl + '/open');
        await quiet(600);
        const linked = await page.locator('link[rel="manifest"]').getAttribute('href');
        const address = new URL(linked ?? 'missing', appUrl + '/').href;
        const answer = await page.request.get(address);
        const type = answer.headers()['content-type'] ?? '';
        const manifest = await answer.json().catch(() => null);
        const icons = [];
        for (const icon of manifest?.icons ?? []) {
            const file = await page.request.get(new URL(icon.src, address).href);
            const bytes = await file.body().catch(() => Buffer.alloc(0));
            // A PNG's width and height are the two numbers after its IHDR mark
            const size = bytes.length > 24 && bytes.toString('latin1', 12, 16) === 'IHDR' ? `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}` : null;
            icons.push({ src: icon.src, sizes: icon.sizes, purpose: icon.purpose, status: file.status(), type: file.headers()['content-type'], size });
        }
        out.manifest = { linked, status: answer.status(), type, nosniff: answer.headers()['x-content-type-options'], manifest, icons };
        check('open links: the manifest is linked from the page and served as application/manifest+json',
            linked === 'manifest.webmanifest' && answer.status() === 200 && type.startsWith('application/manifest+json'), { linked, status: answer.status(), type });
        check('open links: the manifest shares to /open with GET, as title, text, and url, and opens the site as an app',
            same(manifest?.share_target, { action: '/open', method: 'GET', enctype: 'application/x-www-form-urlencoded', params: { title: 'title', text: 'text', url: 'url' } })
            && manifest?.name === 'BracketGG' && manifest?.start_url === '/' && manifest?.display === 'standalone', manifest);
        check('open links: the manifest\'s icons are PNGs of the sizes they claim: 192 and 512 px for any use, and a maskable 512',
            icons.length === 3 && icons.every(i => i.status === 200 && i.type === 'image/png' && i.size === i.sizes)
            && same(icons.map(i => `${i.sizes} ${i.purpose}`).sort(), ['192x192 any', '512x512 any', '512x512 maskable']), icons);

        // Chromium's own reading of it, through the page's Content Security Policy
        const cdp = await context.newCDPSession(page);
        const read = await cdp.send('Page.getAppManifest').catch(e => ({ failed: String(e.message).slice(0, 200) }));
        const installable = await cdp.send('Page.getInstallabilityErrors').catch(e => ({ failed: String(e.message).slice(0, 200) }));
        out.manifest.chromium = { url: read.url, errors: read.errors, failed: read.failed, parsed: !!read.data, installability: installable };
        const blockers = (installable.installabilityErrors ?? []).map(e => e.errorId).filter(id => /manifest|icon|display|start-url|secure/.test(id));
        check('open links: Chromium loads and reads the manifest under the page\'s Content Security Policy, with no errors in it or its icons',
            !read.failed && read.url === address && (read.errors ?? []).length === 0 && !!read.data && blockers.length === 0 && !errors.some(e => /Content Security Policy/i.test(e)),
            { ...out.manifest.chromium, console: errors });
        await context.close();
    });

    // /open top to bottom, in both themes: e2e-out/open-links/
    {
        const dir = 'e2e-out/open-links';
        mkdirSync(dir, { recursive: true });
        const sizes = {
            desktop: { viewport: { width: 1280, height: 1100 } },
            android: { ...devices['Pixel 7'], viewport: { width: 412, height: 1100 } },
            iphone: { ...devices['iPhone 13'], viewport: { width: 390, height: 900 } },
        };
        const openAll = page => page.evaluate(() => document.querySelectorAll('.open-more').forEach(more => { more.open = true; }));
        const refused = async page => {
            await page.evaluate(() => { navigator.clipboard.readText = () => Promise.reject(new DOMException('Read permission denied.', 'NotAllowedError')); });
            await page.locator('.paste-button').first().click();
        };
        // Each picture: the page, what to do on it first, and the sizes and themes it is taken in
        const pictures = {
            open: { path: '/open' },
            'open-everything': { path: '/open', act: openAll, tall: 700, sizes: ['desktop', 'android'] },
            'open-bad-link': { path: openWith({ url: 'https://www.start.gg/user/abc123' }), sizes: ['desktop', 'android'], schemes: ['dark'] },
            'open-paste-refused': { path: '/open', act: refused, sizes: ['android', 'iphone'] },
            'open-drag-hint': { path: '/open', act: page => page.locator('a.open-bookmarklet').click(), sizes: ['desktop'] },
            home: { path: '/', sizes: ['desktop', 'android'] },
            'menu-wrong-link': { path: '/privacy', sizes: ['desktop'], act: async page => {
                await page.locator('app-search input').fill('https://example.com/brackets');
                await page.locator('app-search input').press('Enter');
            } },
        };
        out.screenshots = {};
        for (const [name, picture] of Object.entries(pictures)) {
            for (const [size, device] of Object.entries(sizes)) {
                for (const scheme of picture.schemes ?? ['dark', 'light']) {
                    if (picture.sizes && !picture.sizes.includes(size)) continue;
                    const file = `${name}-${size}-${scheme}`;
                    const viewport = { width: device.viewport.width, height: device.viewport.height + (picture.tall ?? 0) };
                    const { context, page, quiet } = await openPage(browser, () => null, { ...device, viewport, colorScheme: scheme, reducedMotion: 'reduce' }, { fonts: true });
                    try {
                        if (scheme === 'light') await page.addInitScript(() => localStorage.setItem('bgg-theme', 'light'));
                        await page.goto(appUrl + picture.path);
                        await quiet(600);
                        await page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 15000 }).catch(() => { });
                        if (picture.act) await picture.act(page);
                        await page.waitForTimeout(500);
                        await page.screenshot({ path: `${dir}/${file}.png`, animations: 'disabled', caret: 'hide' });
                        out.screenshots[file] = 'ok';
                    } catch (e) {
                        out.screenshots[file] = String(e.message).slice(0, 200);
                    }
                    await context.close();
                }
            }
        }
    }
}
