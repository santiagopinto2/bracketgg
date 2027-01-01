# Open in BracketGG

A browser extension for Chrome, Edge, and Firefox. It adds an "Open in BracketGG" button to start.gg tournament pages, which opens the same page on https://bracket.santiagopinto.dev in the same tab.

It isn't in any store yet. This folder is the whole extension: plain JavaScript, Manifest V3, and no build step. All three browsers load the same files.

## What it does

- **The button.** On a start.gg tournament, event, bracket, or attendees page, a red "Open in BracketGG" button sits at the bottom right of the window. Under 1000px wide, where start.gg has bars along the bottom, it sits at the top right, under start.gg's top bar. It follows start.gg's address as you click around, and it goes away on pages BracketGG doesn't have (profiles, the home page) and on registration, checkout, shop, and admin pages.
- **Always open in BracketGG.** A setting in the popup, off by default. When it's on, a link to a start.gg tournament, event, bracket, or attendees page opens in BracketGG instead. The start.gg page leaves no history entry, so Back goes to the page the link was on.
- **The popup.** The toolbar icon opens a small window with the same open button for the current tab and the setting.

"Always open in BracketGG" stays on start.gg when:

- The page is for registering, checking out, a shop, or managing a tournament.
- You came from BracketGG. BracketGG's links back to start.gg must keep working.
- You were already on start.gg. Clicks inside start.gg, a reload, Back, and Forward never leave it.

The extension knows you came from BracketGG by the referrer the browser sends. BracketGG's links to start.gg must not use `rel="noreferrer"`. A link can also end in `#from-bracketgg`, which works in browsers that send no referrer; the extension takes it off the address when the page loads.

## Files

- `manifest.json`: the one manifest for all three browsers.
- `links.js`: turns a start.gg address into a BracketGG one, and decides where the button shows and when the setting acts. `e2e/fixtures/startgg-links.json` is the contract it shares with the site.
- `content.js`: runs on start.gg. It draws the button in a shadow root, so start.gg's styles can't change it and its styles can't reach start.gg.
- `popup.html`, `popup.css`, `popup.js`: the toolbar popup.
- `icons/`: `icon.svg` and the PNGs made from it (16, 32, 48, 96, and 128 pixels). To remake one: `rsvg-convert -w 128 -h 128 icon.svg -o icon-128.png`.

## Load it unpacked

Chrome and Edge:

1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Turn on "Developer mode".
3. Click "Load unpacked" and choose this `extension` folder.
4. After changing a file, click the reload arrow on the extension's card.

Firefox (140 or later):

1. Open `about:debugging#/runtime/this-firefox`.
2. Click "Load Temporary Add-on…" and choose `manifest.json` in this folder.
3. Firefox removes a temporary add-on when it closes, so load it again next time.
4. If the button doesn't show, open the popup and click "Allow on start.gg". Firefox lets you turn an extension's access to a site off.

## Tests and the zip

- `node e2e/extension.mjs --logic` checks the link logic against the contract. It needs no browser.
- `node e2e/extension.mjs` also loads the extension in Chromium against fake start.gg and BracketGG pages, and saves screenshots of the button and the popup. CI runs it in the `build-and-e2e` job; the screenshots are in the `e2e-out-branch` artifact under `extension/`.
- `sh scripts/extension-zip.sh` writes `dist/extension/bracketgg-extension-<version>.zip`, the file all three stores take. CI uploads it as the `extension` artifact and runs `web-ext lint` on this folder.

To release a new version, raise `version` in `manifest.json`. Every store needs a higher number than the last upload.

## Store listing

Nothing is submitted. Santi decides whether and where. This is the text the stores ask for.

Name: Open in BracketGG

Short description (132 characters at most for Chrome):

> Adds an "Open in BracketGG" button to start.gg tournament pages.

Description:

> BracketGG (https://bracket.santiagopinto.dev) is a viewer for start.gg brackets. This extension adds an "Open in BracketGG" button to start.gg tournament, event, bracket, and attendees pages. One click opens the same page on BracketGG in the same tab.
>
> Turn on "Always open in BracketGG" in the popup to skip the click: links to start.gg tournaments, events, brackets, and attendee lists open in BracketGG. Registration, checkout, and admin pages always stay on start.gg, and so do you when you come back to start.gg from BracketGG.
>
> The extension collects nothing. It sends no data anywhere and has no analytics. It isn't made by or affiliated with start.gg.

Category: Productivity (Chrome and Edge), Other (Firefox).

Single purpose (Chrome asks for one): open the start.gg tournament page you're on in BracketGG.

### Permission reasons

- `storage`: saves one setting, whether "Always open in BracketGG" is on. It stays in the browser.
- Host access to `https://www.start.gg/*` and `https://start.gg/*`: draws the button on start.gg pages, reads the page's address to build the BracketGG link, and lets the popup read the address of a start.gg tab. The extension reads nothing else from the page.
- Remote code: none. Every script is in the package.

It doesn't ask for `tabs`, `activeTab`, `scripting`, `webNavigation`, or access to any other site, BracketGG included.

### Privacy answers

- Data collected: none. Firefox's manifest says so (`data_collection_permissions: none`).
- The setting is the only thing saved, in the browser's own extension storage.
- The extension makes no network requests. Opening BracketGG is an ordinary page visit, covered by https://bracket.santiagopinto.dev/privacy.

### What the stores need besides this folder

- Chrome Web Store: a developer account (a one-time $5 fee), the 128px icon, and at least one 1280x800 or 640x400 screenshot.
- Edge Add-ons: a free Partner Center account, and the same zip and screenshots.
- Firefox Add-ons: a free account and the same zip. The add-on's ID is `open-in-bracketgg@santiagopinto.dev`, in `manifest.json`.
