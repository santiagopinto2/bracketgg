// Turns a start.gg link into the path of the same page here. BracketGG's paths copy start.gg's, so the
// path is the link's own, without its query, hash, or trailing slash. e2e/fixtures/startgg-links.json
// is the contract (the browser extension follows the same file); e2e/startgg-link.mjs checks it.
//
// No imports: node runs this file as it is for the checks.

// start.gg's hosts (smash.gg is its old name and still redirects), and a tournament page's path
const HOST_PATTERN = '^(www\\.)?(start|smash)\\.gg$';
const PATH_PATTERN = '^/tournament(/[A-Za-z0-9_.~-]+)+$';
const HOST = new RegExp(HOST_PATTERN);
const PATH = new RegExp(PATH_PATTERN);

// The site's public address, for links to it pasted on another copy of the site (a dev build)
export const SITE_HOST = 'bracket.santiagopinto.dev';

// A path of this site's tournament pages, or null: "/tournament/<slug>" and anything under it
function tournamentPath(pathname: string): string | null {
    const path = pathname.replace(/\/+$/, '');
    return PATH.test(path) ? path : null;
}

function parse(link: string, hostOk: (url: URL) => boolean): string | null {
    const text = String(link ?? '').trim();
    let url: URL;
    try {
        // A link copied without its scheme: "start.gg/tournament/genesis-x"
        url = new URL(/^(www\.)?(start|smash)\.gg\//i.test(text) ? `https://${text}` : text);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return hostOk(url) ? tournamentPath(url.pathname) : null;
}

// The path for one start.gg link, or null when it isn't a start.gg tournament page
export function startggPath(link: string): string | null {
    return parse(link, url => HOST.test(url.hostname));
}

// The pieces of a shared or pasted text that could be links: split at spaces, without the
// punctuation around them ("(https://start.gg/tournament/x).")
function pieces(text: string): string[] {
    return String(text ?? '').split(/\s+/).map(piece => piece.replace(/^[<(\["']+/, '').replace(/[>)\]"',.!?;:]+$/, '')).filter(piece => piece.length > 0);
}

// The path for the first start.gg tournament link in a text, such as what a phone's share menu
// sends: "Genesis X https://www.start.gg/tournament/genesis-x"
export function findStartggPath(text: string): string | null {
    for (const piece of pieces(text)) {
        const path = startggPath(piece);
        if (path) return path;
    }
    return null;
}

// What /open was given: the first start.gg link in ?url=, ?text=, or ?title=. Android's share menu
// fills those three, and puts a shared page's link in `text` as often as in `url`.
export function sharedPath(param: (name: string) => string | null | undefined): string | null {
    for (const name of ['url', 'text', 'title']) {
        const path = findStartggPath(param(name) ?? '');
        if (path) return path;
    }
    return null;
}

// What the Event Link box and the paste box take: a start.gg link, a link to this site (`ownHosts`:
// the host the page is on, and the public one), or a bare path ("tournament/genesis-x")
export function enteredPath(text: string, ownHosts: string[] = []): string | null {
    const found = findStartggPath(text);
    if (found) return found;
    const hosts = [SITE_HOST, ...ownHosts].map(host => host.toLowerCase());
    // `host` has the port, which a dev build's address needs
    const isOwn = (url: URL) => hosts.includes(url.host);
    for (const piece of pieces(text)) {
        const bare = /^\/?tournament\//.test(piece) ? tournamentPath(`/${piece.replace(/^\//, '').split(/[?#]/)[0]}`) : null;
        const own = bare ?? parse(piece, isOwn) ?? parse(`https://${piece}`, isOwn);
        if (own) return own;
    }
    return null;
}

// The bookmark button's link. Clicked on a start.gg tournament page it opens the same path on `origin`
// in a new tab, and start.gg stays open in its own; on any other page it opens the home page. Where
// the browser refuses the new tab, the page opens in the same one. A browser runs a bookmark like this
// only on a plain click (Chrome ignores a middle click and Ctrl+click on one, measured 2027-01-01), so
// the new tab is the code's doing. It follows the same two patterns as the parser above.
export function bookmarkletHref(origin: string): string {
    const code = `(function(){var l=location,p=l.pathname.replace(/\\/+$/,""),`
        + `u=${JSON.stringify(origin)}+(/^https?:$/.test(l.protocol)&&new RegExp(${JSON.stringify(HOST_PATTERN)}).test(l.hostname)&&new RegExp(${JSON.stringify(PATH_PATTERN)}).test(p)?p:"/");`
        + `window.open(u)||(l.href=u)})()`;
    return `javascript:${encodeURIComponent(code)}`;
}

// The site's icon at 32px (src/assets/icons/icon.svg through rsvg-convert), for the bookmark file
const BOOKMARK_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABmJLR0QA/wD/AP+gvaeTAAABz0lEQVRYhdWXsU4bQRCGvxkbGvvcBQMWDXHCK1DwBlAmlpCoXNGY56B3Q5OOJsiiCSmhoOIZUBAFOiMjJMTZpyhgdlIEWwj5YnQ+Z5VPump29v93ZnWjFV7QLZfnnOoOIusCH4AC2RAbnGP2XZ1rBp3OzSAgQ/FK5bOZfQGCjEST6IpIPQjD1tDAs/jXl4amjIlILQjDlnTL5TnL5X4w/ZO/JhLnqupUdzyIA5ScakNFZMOD+IANBd77UheoKlD0ZQAI8kmRmVqN2UYDcrnk9KcnHppNHg8OUjuQaHHRRgUKJyfoysrYDdzlJfHaWmoDiRV42Nv7awW0UoF8/s83AYkVGEfh7AxdWsJdXRGvrqY2oKkzM8K7gckaCEixyMzWVvKCOKZ/fIxF0ej8Se/AW+ifnvJzc3Nk7P9vgd3d8Wt3N3nBcwumZ6DX43F/P3W+9xZ4N5B6GOnCwnQNzG5vo8vL43fo96djYNwwAobjeBJS/4iyQoGuR/1IDS58qRtcKGZHvgwA33w+TO6Bqgadzo2I1IF/eRlNzOqldvtWAYIwbIlIDRg9tLPlXsw+BdfXh/DqMdqdn3/nVBsK6wYfye7N0BM4d3Ak0Cy127eDwG82PJ8dP7pUxAAAAABJRU5ErkJggg==';
export const BOOKMARK_FILE_NAME = 'bracketgg-bookmark.html';

// The bookmark as a file a browser's bookmark manager imports (the Netscape bookmark format every
// browser reads). A bookmark dragged from a page never has an icon, since its address isn't a page;
// one that is imported keeps the file's ICON (Chrome 153, measured 2027-01-01). The folder line puts
// it on the bookmarks bar. encodeURIComponent leaves nothing in the address that an attribute can't hold.
export function bookmarkFile(origin: string): string {
    return `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
<DT><H3 ADD_DATE="1700000000" LAST_MODIFIED="1700000000" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
<DL><p>
<DT><A HREF="${bookmarkletHref(origin)}" ICON="${BOOKMARK_ICON}">Open in BracketGG</A>
</DL><p>
</DL><p>
`;
}

// The visitor's device, for which way of opening links /open puts first. An iPad counts as an
// iPhone: it has the same share menu (and says it is a Mac, with a touch screen).
export type Device = 'android' | 'iphone' | 'computer';
export function deviceOf(nav: { userAgent?: string; platform?: string; maxTouchPoints?: number }): Device {
    const agent = nav.userAgent ?? '';
    if (/iPhone|iPad|iPod/.test(agent) || (nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1)) return 'iphone';
    if (/Android/.test(agent)) return 'android';
    return 'computer';
}

// The iPhone Shortcut's iCloud link, only if it is one
export function shortcutLink(link: string): string {
    return /^https:\/\/www\.icloud\.com\/shortcuts\/[A-Za-z0-9]+\/?$/.test(link) ? link : '';
}
