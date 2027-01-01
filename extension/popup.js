// The toolbar popup: the open button for the current tab, and the "Always open in BracketGG" setting.
(() => {
    'use strict';

    const links = globalThis.BracketGGLinks;
    const api = globalThis.browser ?? globalThis.chrome;
    const STARTGG = { origins: ['https://www.start.gg/*', 'https://start.gg/*'] };

    const open = document.getElementById('open');
    const hint = document.getElementById('hint');
    const allow = document.getElementById('allow');
    const always = document.getElementById('always');

    function say(text) {
        hint.textContent = text;
        hint.hidden = !text;
    }

    // The tab the popup is for. The tests open popup.html?tab=<id> as a page of its own.
    async function currentTab() {
        const asked = Number(new URLSearchParams(location.search).get('tab'));
        if (asked) return api.tabs.get(asked);
        const [tab] = await api.tabs.query({ active: true, currentWindow: true });
        return tab;
    }

    async function showTab() {
        // Firefox lets people turn an extension's access to a site off. Without it the button can't
        // show on start.gg and the popup can't see the tab's address.
        const allowed = await api.permissions.contains(STARTGG).catch(() => true);
        allow.hidden = allowed;
        if (!allowed) {
            open.disabled = true;
            say('This extension needs access to start.gg to work.');
            return;
        }
        // The address is there only for start.gg tabs: the extension can't see any other site
        const tab = await currentTab().catch(() => null);
        const target = tab && tab.url ? links.openUrl(tab.url) : null;
        open.disabled = !target;
        if (target) {
            say('');
            open.onclick = async () => {
                await api.tabs.update(tab.id, { url: target });
                window.close();
            };
        } else if (tab && tab.url) {
            say('This start.gg page has no BracketGG version.');
        } else {
            say('Go to a tournament on start.gg to open it in BracketGG.');
        }
    }

    allow.addEventListener('click', async () => {
        await api.permissions.request(STARTGG).catch(() => false);
        showTab();
    });

    always.addEventListener('change', () => api.storage.local.set({ alwaysOpen: always.checked }));
    api.storage.local.get({ alwaysOpen: false }).then(saved => { always.checked = saved.alwaysOpen === true; });

    showTab();
})();
