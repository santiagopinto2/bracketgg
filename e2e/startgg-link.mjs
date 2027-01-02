// Tests src/app/services/startgg-link.ts against e2e/fixtures/startgg-links.json, the contract for
// turning a start.gg link into a path here: the parser, the link finder for shared text, the Event
// Link box's reading, and the bookmark button's code run with each link as the page it is clicked on.
// Usage: node e2e/startgg-link.mjs   Prints a JSON report and exits 1 if a check fails. Needs Node 22.18+.
import { readFileSync } from 'node:fs';
const { startggPath, findStartggPath, sharedPath, enteredPath, bookmarkletHref, bookmarkFile, deviceOf, shortcutLink } = await import('../src/app/services/startgg-link.ts');

const fixture = JSON.parse(readFileSync(new URL('./fixtures/startgg-links.json', import.meta.url)));
const report = { checks: [] };
const check = (name, ok, detail) => report.checks.push({ name, ok: !!ok, detail });
// The cases a function gets wrong: [link, what it said]
const wrong = (cases, read) => cases.map(({ link, path }) => [link, read(link), path]).filter(([, got, want]) => got !== want).map(([link, got]) => [link, got]);

{
    const bad = wrong(fixture, startggPath);
    check(`the fixture's ${fixture.length} links each give their path, or nothing`, fixture.length >= 14 && bad.length === 0, bad);
}
{
    const bad = wrong(fixture, findStartggPath);
    const inText = wrong(fixture, link => findStartggPath(`Genesis X ${link}`));
    check('the finder agrees with the fixture, for a link alone and after a title', bad.length === 0 && inText.length === 0, { bad, inText });
}
{
    const cases = [
        ['Genesis X https://www.start.gg/tournament/genesis-x', '/tournament/genesis-x'],
        ['Watch (https://www.start.gg/tournament/genesis-x/event/melee-singles).', '/tournament/genesis-x/event/melee-singles'],
        ['https://www.start.gg/user/abc then\nhttps://start.gg/tournament/second/details', '/tournament/second/details'],
        ['https://example.com/a https://twitch.tv/b', null],
        ['start.gg/tournament/genesis-x', '/tournament/genesis-x'],
        ['www.start.gg/tournament/genesis-x/', '/tournament/genesis-x'],
        ['https://www.start.gg/tournament/genesis-x/../../user/abc', null],
        ['https://www.start.gg/tournament/a%2Fb', null],
        ['https://www.start.gg//evil.example/tournament/x', null],
        ['https://www.start.gg/tournament/x/\\evil.example', null],
        ['nothing here', null],
    ];
    const bad = cases.filter(([text, path]) => findStartggPath(text) !== path).map(([text]) => [text, findStartggPath(text)]);
    check('shared text: the first start.gg tournament link in it, whatever is around it', bad.length === 0, bad);
}
{
    const of = params => sharedPath(name => params[name]);
    const results = [
        of({ url: 'https://www.start.gg/tournament/a' }),
        of({ text: 'Look https://www.start.gg/tournament/b', title: 'B' }),
        of({ title: 'https://www.start.gg/tournament/c' }),
        of({ url: 'https://example.com/', text: 'https://www.start.gg/tournament/d' }),
        of({ url: 'https://example.com/', text: 'hello' }),
        of({}),
    ];
    check('/open reads ?url=, then ?text=, then ?title=', JSON.stringify(results) === JSON.stringify(['/tournament/a', '/tournament/b', '/tournament/c', '/tournament/d', null, null]), results);
}
{
    const own = ['localhost:4302'];
    const cases = [
        ['https://bracket.santiagopinto.dev/tournament/genesis-x/event/melee-singles/brackets/1/2?player=5', '/tournament/genesis-x/event/melee-singles/brackets/1/2'],
        ['bracket.santiagopinto.dev/tournament/genesis-x', '/tournament/genesis-x'],
        ['http://localhost:4302/tournament/genesis-x/attendees', '/tournament/genesis-x/attendees'],
        ['tournament/genesis-x/details', '/tournament/genesis-x/details'],
        ['/tournament/genesis-x/', '/tournament/genesis-x'],
        ['  https://www.start.gg/tournament/genesis-x  ', '/tournament/genesis-x'],
        ['https://evil.example/tournament/genesis-x', null],
        ['tournament/', null],
        ['genesis-x', null],
        ['', null],
    ];
    const bad = cases.filter(([text, path]) => enteredPath(text, own) !== path).map(([text]) => [text, enteredPath(text, own)]);
    const fixtureBad = wrong(fixture, link => enteredPath(link, own));
    check('the Event Link box also takes this site\'s own links and bare paths, and nothing else', bad.length === 0 && fixtureBad.length === 0, { bad, fixtureBad });
}
{
    // The bookmark button's code, with `location` as each page it could be clicked on
    const origin = 'https://bracket.example';
    const href = bookmarkletHref(origin);
    const code = decodeURIComponent(href.slice('javascript:'.length));
    const clickedOn = (link, blocked = false) => {
        let at;
        try { at = new URL(link); } catch { return 'not a page'; }
        const location = { protocol: at.protocol, hostname: at.hostname, pathname: at.pathname, href: at.href };
        const opened = [];
        // A browser that opens the tab answers with its window, one that refuses with null
        new Function('location', 'window', code)(location, { open: url => { opened.push(url); return blocked ? null : {}; } });
        return blocked ? location.href : opened.length === 1 && location.href === at.href ? opened[0] : `opened ${JSON.stringify(opened)}, and the page went to ${location.href}`;
    };
    const pages = fixture.filter(({ link }) => /^https?:/.test(link));
    const bad = pages.map(({ link, path }) => [link, clickedOn(link), origin + (path ?? '/')]).filter(([, got, want]) => got !== want);
    check(`the bookmark button opens the same path in a new tab from each of the fixture's ${pages.length} pages, the home page from the rest, and leaves the page it was clicked on`,
        href.startsWith('javascript:') && pages.length >= 11 && bad.length === 0 && clickedOn('https://example.com/tournament/x') === origin + '/', { bad, code });
    const blockedBad = pages.map(({ link, path }) => [link, clickedOn(link, true), origin + (path ?? '/')]).filter(([, got, want]) => got !== want);
    check('where the browser refuses the new tab, the bookmark button opens the page in the same tab', blockedBad.length === 0, blockedBad);
    // The file to import: the same link, on the bookmarks bar, with a PNG icon
    const file = bookmarkFile(origin);
    const entry = file.match(/<DT><A HREF="([^"]*)" ICON="(data:image\/png;base64,[A-Za-z0-9+\/=]+)">Open in BracketGG<\/A>/);
    const png = entry ? Buffer.from(entry[2].split(',')[1], 'base64') : Buffer.alloc(0);
    check('the bookmark file is a bookmarks bar folder holding the button\'s link with a 32px PNG icon',
        file.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>') && /<H3 [^>]*PERSONAL_TOOLBAR_FOLDER="true"/.test(file) && entry?.[1] === href && !/[<>&"\s]/.test(href)
        && png.subarray(1, 4).toString() === 'PNG' && png.readUInt32BE(16) === 32 && png.readUInt32BE(20) === 32, { file: file.slice(0, 700), size: png.length });
    check('the bookmark button\'s code is one expression with the origin quoted', code.startsWith('(function(){') && code.endsWith('})()')
        && bookmarkletHref('https://a"b').includes(encodeURIComponent('"https://a\\"b"')), code);
}
{
    const pixel = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
    const devices = [deviceOf({ userAgent: pixel }), deviceOf({ userAgent: iphone }), deviceOf({ userAgent: mac, platform: 'MacIntel', maxTouchPoints: 0 }),
        deviceOf({ userAgent: mac, platform: 'MacIntel', maxTouchPoints: 5 }), deviceOf({})];
    check('devices: Android, iPhone, a Mac, an iPad (a Mac with a touch screen), and nothing known', JSON.stringify(devices) === JSON.stringify(['android', 'iphone', 'computer', 'iphone', 'computer']), devices);
    const links = ['https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef', '', 'https://evil.example/shortcuts/abc', 'javascript:alert(1)'].map(shortcutLink);
    check('the iPhone Shortcut link counts only as an iCloud shortcut link', links[0] !== '' && links.slice(1).every(link => link === ''), links);
}

report.passed = report.checks.every(c => c.ok);
console.log(JSON.stringify(report, null, 2));
process.exit(report.passed ? 0 : 1);
