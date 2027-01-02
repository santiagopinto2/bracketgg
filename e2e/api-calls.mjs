// Browser test of how the app talks to start.gg, against a fake start.gg.
// Counts the requests a bracket view and an event landing page cost, and checks rate-limit and error handling.
//
//   node e2e/api-calls.mjs <app url> [--report-only]
//   node e2e/api-calls.mjs <app url> --screenshots <dir>   (only the screenshots e2e/visual-diff.mjs compares)
//
// The app must be served (STATIC_DIR=dist/bracketgg/browser node proxy-server.js). Needs the
// playwright package and Chromium (npm install --no-save playwright && npx playwright install chromium).
// Prints a JSON report. Without --report-only it exits 1 if a check fails.
import { chromium, webkit, devices } from 'playwright';
import { readFileSync } from 'node:fs';
import { attendeeAnswer, attendeeChecks, attendeeEventPhases, attendeeKind, attendeeTournament } from './attendees.mjs';
import { handleAt, scriptedDrag, scrollBehind, sheetPane, touchDrag, touchMoves, watchTouchMoves } from './touch-drag.mjs';
import { openLinkChecks } from './open-links.mjs';
import { tournamentPageChecks, tournamentPageKind, tournamentPageTournament, tournamentResultsAnswer } from './tournament-page.mjs';

const appUrl = process.argv[2] ?? 'http://localhost:4300';
const reportOnly = process.argv.includes('--report-only');
const eventPath = '/tournament/test-tourney/event/test-event/brackets';

const entrants = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((name, i) => ({
    id: i + 1, name, initialSeedNum: i + 1, participants: [{ gamerTag: name, user: null }]
}));

// A played slot, and an empty one waiting on another set's winner (placement 1) or loser (2)
const slot = (entrantId, score) => {
    const e = entrants[entrantId - 1];
    return { entrant: { id: e.id, name: e.name, initialSeedNum: e.initialSeedNum }, standing: { stats: { score: { value: score } } } };
};
const from = (setId, placement) => ({ prereqType: 'set', prereqId: String(setId), prereqPlacement: placement, entrant: null, standing: null });

// A finished 4-player double elimination pool, in start.gg's ROUND order (losers first), with the
// placements start.gg gives each set's winner and loser
function poolSets(idBase) {
    return [
        { id: idBase + 5, round: -2, fullRoundText: 'Losers Final', winnerId: 2, wPlacement: 2, lPlacement: 3, slots: [slot(2, 2), slot(3, 1)] },
        { id: idBase + 4, round: -1, fullRoundText: 'Losers Round 1', winnerId: 3, wPlacement: 3, lPlacement: 4, slots: [slot(4, 0), slot(3, 2)] },
        { id: idBase + 1, round: 1, fullRoundText: 'Winners Semi-Final', winnerId: 1, wPlacement: 2, lPlacement: 4, slots: [slot(1, 2), slot(4, 0)] },
        { id: idBase + 2, round: 1, fullRoundText: 'Winners Semi-Final', winnerId: 2, wPlacement: 2, lPlacement: 4, slots: [slot(2, 2), slot(3, 1)] },
        { id: idBase + 3, round: 2, fullRoundText: 'Winners Final', winnerId: 1, wPlacement: 2, lPlacement: 3, slots: [slot(1, 2), slot(2, 0)] },
        { id: idBase + 6, round: 3, fullRoundText: 'Grand Final', winnerId: 1, wPlacement: 1, lPlacement: 2, slots: [slot(1, 3), slot(2, 1)] },
    ];
}

// The same pool with a grand final reset that start.gg lists before the grand final, as it does in some
// real pools. Played: Bravo, from the losers side, wins the grand final and Alpha the reset. Not played:
// Alpha wins the grand final and the reset stays empty.
//
// `numbered`: start.gg names every winners round by its number, the reset too, and only the links between
// sets say which is which (P+ Cashbox's Brawl Top 8, 2026-12-30).
function resetFirstSets(idBase, played, numbered = false) {
    const sets = poolSets(idBase);
    const grandFinal = sets.pop();
    if (played) Object.assign(grandFinal, { winnerId: 2, slots: [slot(1, 1), slot(2, 3)] });
    const reset = { id: idBase + 7, round: 3, fullRoundText: 'Grand Final Reset', winnerId: played ? 1 : null,
        slots: played ? [slot(2, 1), slot(1, 3)] : [from(grandFinal.id, 1), from(grandFinal.id, 2)] };
    const all = [...sets, reset, grandFinal];
    if (numbered) {
        const link = (set, ...links) => set.slots = set.slots.map((slot, i) => ({ ...slot, prereqType: 'set', prereqId: String(links[i][0]), prereqPlacement: links[i][1] }));
        link(grandFinal, [idBase + 3, 1], [idBase + 5, 1]);
        link(reset, [grandFinal.id, 1], [grandFinal.id, 2]);
        for (const set of all) if (set.round > 0) set.fullRoundText = `Winners Round ${set.round}`;
    }
    return all;
}

// A 4-player single elimination pool with the semi-finals played and the final still empty. start.gg
// puts a 3rd place match ("3rd Place Tiebreak") in the round after the final, fed by the semi-finals' losers.
function singleElimSets(idBase, withThirdPlace) {
    const sets = [
        { id: idBase + 1, round: 1, fullRoundText: 'Semi-Final', winnerId: 1, slots: [slot(1, 2), slot(4, 0)] },
        { id: idBase + 2, round: 1, fullRoundText: 'Semi-Final', winnerId: 2, slots: [slot(2, 2), slot(3, 1)] },
        { id: idBase + 3, round: 2, fullRoundText: 'Final', winnerId: null, slots: [from(idBase + 1, 1), from(idBase + 2, 1)] },
    ];
    if (withThirdPlace) sets.push({ id: idBase + 4, round: 3, fullRoundText: '3rd Place Tiebreak', winnerId: null, slots: [from(idBase + 2, 2), from(idBase + 1, 2)] });
    return sets;
}

// Progression: "Progress Pools" (phase 1010, opened by its URL only, like 1009) sends players on to
// "Three Pools" (1005) and "Top 4" (1002). start.gg tells it from the next phase's side: each of that
// phase's seeds names the pool and placement it is filled from, the pool it plays in, and its entrant
// once one is placed.
const seedFrom = (originPool, placement, entrantId, groupId, identifier) => ({ entrant: entrantId ? { id: entrantId } : null, phaseGroup: { id: groupId, displayIdentifier: identifier },
    progressionSource: { originPlacement: placement, originOrder: 1, originPhaseGroup: { id: originPool } } });
const progressionSeedsOf = {
    // From pool A (2014): Alpha to pool C and Bravo to pool A. From pool B (2015): Alpha to pool B.
    // From pool C (2022), which hasn't started: two seeds, both to pool C. And one from a pool of some other phase.
    1005: [seedFrom(2014, 1, 1, 2007, 'C'), seedFrom(2014, 2, 2, 2005, 'A'), seedFrom(2015, 1, 1, 2006, 'B'), seedFrom(2022, 1, null, 2007, 'C'), seedFrom(2022, 2, null, 2007, 'C'), seedFrom(9999, 1, 4, 2005, 'A')],
    // From pool A: Charlie. From pool B: Delta. From pool C: one seed, nobody placed.
    1002: [seedFrom(2014, 3, 3, 2002, 'A'), seedFrom(2015, 4, 4, 2002, 'A'), seedFrom(2022, 3, null, 2002, 'A')],
};
// A pool that stops before its grand final, with start.gg's links between sets (each slot names the
// set its player comes from, as its winner, 1, or its loser, 2)
function cutPoolSets(idBase) {
    const sets = poolSets(idBase).filter(set => set.fullRoundText !== 'Grand Final');
    const link = (id, feeders) => sets.find(set => set.id === idBase + id).slots.forEach((slot, i) =>
        Object.assign(slot, { prereqType: 'set', prereqId: String(idBase + feeders[i][0]), prereqPlacement: feeders[i][1] }));
    link(3, [[1, 1], [2, 1]]); // winners final: the semi-finals' winners
    link(4, [[1, 2], [2, 2]]); // losers round 1: the semi-finals' losers
    link(5, [[3, 2], [4, 1]]); // losers final: the winners final's loser and losers round 1's winner
    return sets;
}
// The same sets before anyone is placed in them: no players, no results, the links kept
const notStarted = sets => sets.map(set => ({ ...set, winnerId: null, slots: set.slots.map(slot => slot.prereqType === 'set'
    ? { prereqType: 'set', prereqId: slot.prereqId, prereqPlacement: slot.prereqPlacement, entrant: null, standing: null }
    : { prereqType: 'seed', prereqId: '1', prereqPlacement: null, entrant: null, standing: null }) }));

// A real pool that hasn't started (empty slots), where only the top 8 progress, with three guesses
// at what start.gg's GraphQL returns for it: every preview set, no bye sets, or no byes and no
// sets past the progression cut.
const unstarted = JSON.parse(readFileSync(new URL('./fixtures/unstarted-progressing-pool.json', import.meta.url))).sets;
const unstartedVariants = {
    all: unstarted,
    noByes: unstarted.filter(s => !s.bye),
    noByesNoUnreachable: unstarted.filter(s => !s.bye && !s.unreachable),
};
// A later-phase pool whose losers bracket starts with players from phase 1, seeded but not played
const laterPhase = JSON.parse(readFileSync(new URL('./fixtures/later-phase-pool.json', import.meta.url)));
// Three real pools with byes (20, 19 and 21 players), where start.gg's set ids skip the hidden bye sets
const byePools = JSON.parse(readFileSync(new URL('./fixtures/bye-pools.json', import.meta.url))).pools;
// A real pool start.gg seeded but made no sets for (phase 1013, opened by its URL only): only its seeds come back
const seededPool = JSON.parse(readFileSync(new URL('./fixtures/seeded-pool-without-sets.json', import.meta.url)));
// Real pools that haven't started, whose Losers Round 1 links to a round start.gg doesn't send (phase 1011, and
// 1012 with byes, both opened by their URL only)
const key2 = pair => [...pair].sort().join(' vs ');
const hiddenLosers = JSON.parse(readFileSync(new URL('./fixtures/hidden-losers-round.json', import.meta.url)));
const phaseGroupOf = { 1001: 2001, 1002: 2002, 1003: 2003, 1004: 2004, 1006: 2008, 1007: 2009, 1008: 2010 };
// Phase 1005 has three pools, which the app fetches as one phase. Phase 1009 (the pools with byes) is
// opened by its URL only: it isn't in the event's phase list, so the landing page and phase menu stay the same.
// Phase 1010 ("Progress Pools", whose players go on to phases 1005 and 1002) too: a cut pool with links
// between its sets, a whole pool without links, and a cut pool that hasn't started.
const poolsOf = { 1005: [2005, 2006, 2007], 1009: [2011, 2012, 2013], 1010: [2014, 2015, 2022], 1011: [2023], 1012: [2024], 1013: [2025] };
// Phases are double elimination unless listed here. 1008's sets are never asked for: the type is refused first.
const bracketTypeOf = { 1006: 'SINGLE_ELIMINATION', 1007: 'SINGLE_ELIMINATION', 1008: 'ROUND_ROBIN' };
const setsOf = { 2001: poolSets(100), 2002: poolSets(200), 2003: unstartedVariants.noByes, 2004: laterPhase.sets, 2005: poolSets(500), 2006: poolSets(600), 2007: poolSets(700),
    2008: singleElimSets(800, true), 2009: singleElimSets(900, false), 2010: singleElimSets(1000, false),
    2011: byePools[0].sets, 2012: byePools[1].sets, 2013: byePools[2].sets,
    2014: cutPoolSets(1400), 2015: poolSets(1500), 2022: notStarted(cutPoolSets(2200)), 2023: hiddenLosers.sets, 2024: hiddenLosers.byes.sets, 2025: [] };

// Show Projected across phases. "Feeder Pools" (phase 1016, two 4-player pools that stop before their
// grand finals) sends each pool's winners final winner (placement 1) and losers final winner (placement 2)
// on to "Projected Top 4" (1017), where start.gg has placed only Echo so far. Both are opened by their
// URL only, and only the checks that use them add them to the event's phases (withCrossPhase).
const feederPlayers = { 1: ['Alpha', 1], 2: ['Bravo', 2], 3: ['Charlie', 3], 4: ['Delta', 4], 5: ['Echo', 5], 6: ['Foxtrot', 6], 7: ['Golf', 7], 8: ['Hotel', 8] };
const feederSlot = (who, score) => who ? { entrant: { id: who, name: feederPlayers[who][0], initialSeedNum: feederPlayers[who][1] }, standing: score == null ? null : { stats: { score: { value: score } } } } : { entrant: null, standing: null };
// Seeds a and d meet in one winners semi-final, b and c in the other. `won` names each played set's winner
// (ws1, ws2, wf, lr1, lf); the players of a later set follow from the sets before it.
function feederPool(idBase, [a, b, c, d], won = {}) {
    const ids = { ws1: 1, ws2: 2, wf: 3, lr1: 4, lf: 5 };
    const sets = {};
    const result = (key, placement) => {
        const set = sets[key];
        if (!set.winnerId) return null;
        return placement == 1 ? set.winnerId : set.slots.map(slot => slot.entrant.id).find(id => id !== set.winnerId);
    };
    const make = (key, round, fullRoundText, feeds) => {
        const winnerId = won[key] ?? null;
        sets[key] = { id: idBase + ids[key], round, fullRoundText, winnerId, slots: feeds.map(([from, placement]) => {
            const who = typeof from === 'number' ? from : result(from, placement);
            const link = typeof from === 'number' ? { prereqType: 'seed', prereqId: String(idBase + 10 + from), prereqPlacement: null }
                : { prereqType: 'set', prereqId: String(idBase + ids[from]), prereqPlacement: placement };
            return { ...link, ...feederSlot(who, winnerId ? (who === winnerId ? 2 : 0) : null) };
        }) };
    };
    make('ws1', 1, 'Winners Semi-Final', [[a], [d]]);
    make('ws2', 1, 'Winners Semi-Final', [[b], [c]]);
    make('wf', 2, 'Winners Final', [['ws1', 1], ['ws2', 1]]);
    make('lr1', -1, 'Losers Round 1', [['ws1', 2], ['ws2', 2]]);
    make('lf', -2, 'Losers Final', [['wf', 2], ['lr1', 1]]);
    return [sets.lf, sets.lr1, sets.ws1, sets.ws2, sets.wf];
}
// Pool A: Alpha beat Delta, Charlie upset Bravo, Bravo beat Delta; the winners final is still to play (or,
// with `charlieWon`, Charlie won it). Pool B: Echo won the winners side; its losers side is still to play.
const feederA = (charlieWon = false) => feederPool(3000, [1, 2, 3, 4], { ws1: 1, ws2: 3, lr1: 2, ...(charlieWon ? { wf: 3 } : {}) });
const top4Seat = (id, who = null) => ({ prereqType: 'seed', prereqId: String(id), prereqPlacement: null, ...feederSlot(who, null) });
const top4Link = (id, placement) => ({ prereqType: 'set', prereqId: String(id), prereqPlacement: placement, entrant: null, standing: null });
const top4Sets = [
    { id: 3205, round: -2, fullRoundText: 'Losers Final', winnerId: null, slots: [top4Link(3203, 2), top4Link(3204, 1)] },
    { id: 3204, round: -1, fullRoundText: 'Losers Round 1', winnerId: null, slots: [top4Link(3201, 2), top4Link(3202, 2)] },
    { id: 3201, round: 1, fullRoundText: 'Winners Semi-Final', winnerId: null, slots: [top4Seat(3301), top4Seat(3304)] },
    { id: 3202, round: 1, fullRoundText: 'Winners Semi-Final', winnerId: null, slots: [top4Seat(3302, 5), top4Seat(3303)] },
    { id: 3203, round: 2, fullRoundText: 'Winners Final', winnerId: null, slots: [top4Link(3201, 1), top4Link(3202, 1)] },
    { id: 3206, round: 3, fullRoundText: 'Grand Final', winnerId: null, slots: [top4Link(3203, 1), top4Link(3205, 1)] },
];
Object.assign(poolsOf, { 1016: [2030, 2031], 1017: [2032] });
Object.assign(setsOf, { 2030: feederA(), 2031: feederPool(3100, [5, 6, 7, 8], { ws1: 5, ws2: 6, wf: 5 }), 2032: top4Sets });
// Projected Top 4's seeds: from pool A's and pool B's placements 1 and 2, only Echo (pool B's 1st) placed
progressionSeedsOf[1017] = [[3301, 2030, 1], [3302, 2031, 1, 5], [3303, 2030, 2], [3304, 2031, 2]].map(([id, pool, placement, entrant], i) =>
    ({ id, groupSeedNum: i + 1, entrant: entrant ? { id: entrant } : null, phaseGroup: { id: 2032, displayIdentifier: 'A' }, progressionSource: { originPlacement: placement, originOrder: 1, originPhaseGroup: { id: pool } } }));
const crossPhases = [{ id: 1016, name: 'Feeder Pools', numSeeds: 8, groupCount: 2, progressingInData: [] },
    { id: 1017, name: 'Projected Top 4', numSeeds: 4, groupCount: 1, progressingInData: [{ origin: 1016, numProgressing: 4 }] }];

// What the set dialog shows beyond the score. Pool 2001's grand final was best of 5, has a YouTube video
// that starts at 1:30 and was on a Twitch stream; start.gg gives the stream only to the dialog's own query.
Object.assign(setsOf[2001].find(set => set.id === 106), { state: 3, totalGames: 5, startedAt: 1794003600, completedAt: 1794005400, vodUrl: 'https://www.youtube.com/watch?v=testvideo01&t=1m30s' });
const setDialogFields = ['state', 'totalGames', 'startedAt', 'completedAt', 'vodUrl'];
const streamOf = { 106: { streamName: 'teststream', streamSource: 'TWITCH' } };

// The event's landing page: the top 8 of a 60-entrant event, with start.gg's tied placements (5th, 5th, 7th, 7th).
// Alpha has a sponsor and Bravo an avatar; everyone else gets a colored initial.
const phaseNames = { 1001: 'Pools', 1002: 'Top 4', 1003: 'Unstarted Pool', 1004: 'Later Phase', 1005: 'Three Pools', 1006: 'Single Elim', 1007: 'Single Elim, No 3rd Place', 1008: 'Round Robin' };
const phaseStateOf = { 1003: 'CREATED', 1004: 'ACTIVE', 1016: 'ACTIVE', 1017: 'CREATED' };
const svg = (width, height, color) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${color}"/></svg>`)}`;
// A user's pictures as start.gg answers: with images(type: "profile") only the profile picture, without its type
const imagesAsQueried = (images, query) => query.includes('images(type: "profile")') ? images.filter(i => i.type === 'profile').map(({ type, ...rest }) => rest) : images;
// Bravo has a profile picture (portrait) and a banner, the banner first, so taking the first picture of all of them would show the banner
const bravoImages = [{ url: svg(120, 30, '#c33'), type: 'banner', width: 120, height: 30 }, { url: svg(30, 45, '#2a7'), type: 'profile', width: 30, height: 45 }];
entrants[1].participants[0].user = { images: bravoImages };
const userAsQueried = (user, query) => user && { ...user, images: imagesAsQueried(user.images, query) };
const placements = [1, 2, 3, 4, 5, 7];
const numEntrants = 60;
const videogameId = 7;
// Each entrant's sets as start.gg lists them, newest first: [winner's entrant id, displayScore].
// Bravo lost to Alpha twice. Charlie and Players 5 to 8 lost to entrants outside the top 8, whose names
// are only in the text. Delta was disqualified against an outsider (no name anywhere), then against Charlie.
// Player 5 has a set still being played, and Player 8 a name with a dash in it.
const setsOfEntrant = {
    1: [[1, 'SPN | Alpha 3 - Bravo 2'], [1, 'Bravo 1 - SPN | Alpha 3'], [1, 'DQ']],
    2: [[1, 'SPN | Alpha 3 - Bravo 2'], [2, 'Bravo 3 - Charlie 0'], [1, 'Bravo 1 - SPN | Alpha 3'], [2, 'Player 9 0 - Bravo 2']],
    3: [[2, 'Bravo 3 - Charlie 0'], [3, 'DQ'], [3, 'Charlie 3 - Player 5 1'], [30, 'Charlie 1 - XYZ | Player 30 2'], [3, 'Charlie 2 - Player 40 0']],
    4: [[3, 'DQ'], [4, 'Delta 2 - Player 6 0'], [41, 'DQ'], [4, 'Player 50 0 - Delta 2']],
    5: [[null, null], [3, 'Charlie 3 - Player 5 1'], [5, 'Player 5 2 - Player 7 1'], [31, 'A - B | Player 31 2 - Player 5 0']],
    6: [[4, 'Delta 2 - Player 6 0'], [6, 'Player 6 2 - Player 8 - Jr 0'], [32, 'Player 6 1 - Player 32 2']],
    7: [[5, 'Player 5 2 - Player 7 1'], [33, 'Player 33 2 - Player 7 0']],
    8: [[6, 'Player 6 2 - Player 8 - Jr 0'], [34, 'Player 8 - Jr 0 - Player 34 2']],
};
const lostToShown = ['', 'Alpha ×2', 'Player 30, Bravo', 'DQ, Charlie', 'Player 31, Charlie', 'Player 32, Delta', 'Player 33, Player 5', 'Player 34, Player 6'];
// Alpha has all three socials and Bravo only Discord; Charlie has no account, and Delta's has an empty
// username and a ranking without a title, which must not show. Lucky Rank and SSBMRank (in any case) are
// series with a built-in logo; the others show the trophy.
const socialsOf = {
    1: [{ type: 'DISCORD', externalUsername: 'alpha.gg', url: null }, { type: 'TWITCH', externalUsername: 'AlphaTV', url: 'https://twitch.tv/AlphaTV' }, { type: 'TWITTER', externalUsername: 'AlphaSSB', url: 'https://twitter.com/AlphaSSB' }],
    2: [{ type: 'DISCORD', externalUsername: 'bravo#1234', url: null }],
    4: [{ type: 'TWITTER', externalUsername: '', url: null }],
    5: [{ type: 'TWITTER', externalUsername: 'player five', url: null }],
};
const rankingsOf = {
    1: [{ rank: 2, title: 'TestRank: 2025' }, { rank: 1, title: 'Lucky Rank: Active Season' }, { rank: 2, title: 'Test New Markdown: A Rather Long Regional Ranking Name 2025' }],
    2: [{ rank: 23, title: 'SSBMRANK: 2025' }],
    4: [{ rank: null, title: 'TestRank: 2025' }, { rank: 5, title: null }],
    5: [{ rank: 7, title: 'Plain Rank: 2026' }],
    6: null,
};
const socialsShown = [['X: AlphaSSB|https://twitter.com/AlphaSSB', 'Twitch: AlphaTV|https://twitch.tv/AlphaTV', 'Discord: alpha.gg, copy|'], ['Discord: bravo#1234, copy|'], [], [], ['X: player five|https://x.com/player%20five'], [], [], []];
const rankingsShown = [['2', '1', '2'], ['23'], [], [], ['7'], [], [], []];
// Each ranking's logo as "alt text, drawn size, file", or the trophy
const rankIconsShown = [['trophy', 'Lucky Rank: Active Season 16x16 lucky-rank.webp', 'trophy'], ['SSBMRANK: 2025 16x16 ssbmrank.webp'], [], [], ['trophy'], [], [], []];
const standingNames = ['SPN | Alpha', 'Bravo', 'Charlie', 'Delta', 'Player 5', 'Player 6', 'Player 7', 'Player 8 - Jr'];
// The top 8 as start.gg would answer the query: sets, socials and rankings only when they are asked for
const standingsPage = query => ({
    nodes: standingNames.map((name, i) => {
        const id = i + 1;
        const user = i == 2 ? null : { images: imagesAsQueried(i == 1 ? [{ url: svg(80, 20, '#c33'), type: 'banner', width: 80, height: 20 }, { url: svg(40, 40, '#2a7'), type: 'profile', width: 40, height: 40 }] : [], query) };
        if (user && query.includes('authorizations(types: [TWITTER, TWITCH, DISCORD])')) user.authorizations = socialsOf[id] ?? [];
        const participant = { id: 100 + i, user };
        if (query.includes(`rankings(limit: 3, videogameId: ${videogameId})`)) participant.player = { rankings: id in rankingsOf ? rankingsOf[id] : [] };
        const entrant = { id, name, participants: [participant] };
        if (query.includes('paginatedSets(')) entrant.paginatedSets = { nodes: setsOfEntrant[id].map(([winnerId, displayScore], k, all) =>
            ({ winnerId, displayScore, completedAt: winnerId ? 1794000000 + (all.length - k) * 600 : null })) };
        return { placement: placements.findLast(p => p <= id), entrant };
    })
});
const overview = query => ({
    id: 10, name: 'Test Event', slug: 'tournament/test-tourney/event/test-event', startAt: 1794000000, state: 'COMPLETED', numEntrants, type: 1,
    videogame: { name: 'Test Game', images: [{ url: svg(96, 128, '#345'), type: 'primary' }] },
    phases: Object.entries(phaseNames).map(([id, name]) => {
        const groupIds = poolsOf[id] ?? [phaseGroupOf[id]];
        const phase = { id: Number(id), name, bracketType: bracketTypeOf[id] ?? 'DOUBLE_ELIMINATION', numSeeds: entrants.length * groupIds.length, groupCount: groupIds.length, state: phaseStateOf[id] ?? 'COMPLETED' };
        return phase;
    }),
    standings: standingsPage(query),
    prizingInfo: { enablePrizing: true, markdown: 'Paid out after top 8.', payoutType: 'percentage', payoutTotal: null, prizing: [{ id: 0, placement: 1, percent: 60 }, { id: 1, placement: 2, percent: 30 }, { id: 2, placement: 3, percent: 10 }] },
    rulesMarkdown: 'Best of 3 until top 8, then best of 5.\n\nBring your own controller.', matchRulesMarkdown: null,
});

function kindOf(query) {
    // The Attendees page's lists and the attendee dialog's details (e2e/attendees.mjs)
    const attendees = attendeeKind(query);
    if (attendees) return attendees;
    // The tournament page's top 8s (e2e/tournament-page.mjs)
    const tournamentPage = tournamentPageKind(query);
    if (tournamentPage) return tournamentPage;
    if (query.includes('...PoolSet')) return 'poolSlices';
    if (query.includes('phaseGroup(id') && query.includes('seedMap')) return 'poolSeeds';
    if (query.includes('tournament(slug')) return 'tournament';
    if (query.includes('entrants(query')) return 'entrants';
    if (query.includes('progressionSource')) return 'progressions';
    if (query.includes('seeds(query')) return 'seeds';
    if (query.includes('event(slug') && query.includes('numSeeds') && !query.includes('standings(')) return 'eventPhases';
    if (query.includes('event(slug') && query.includes('phases')) return 'overview';
    if (query.includes('phase(id') && query.includes('slots')) return 'phaseSets';
    if (query.includes('phase(id')) return 'phase';
    if (query.includes('phaseGroup(id')) return 'sets';
    if (query.includes('set(id') && query.includes('authorizations')) return 'setDetails';
    if (query.includes('set(id')) return 'setScores';
    return 'other';
}

// A set as start.gg would answer the query: displayScore ("Alpha 2 - Delta 0", or "DQ") when it's
// asked for, and the slots' standing only when that is asked for
function asQueried(set, query) {
    const scores = set.slots.map(slot => slot.standing?.stats?.score?.value);
    if (query.includes('displayScore')) {
        set.displayScore = scores.some(v => v == null) ? null
            : scores.includes(-1) ? 'DQ'
            : set.slots.map((slot, i) => `${slot.entrant.name} ${scores[i]}`).join(' - ');
    }
    if (!query.includes('standing')) for (const slot of set.slots) delete slot.standing;
    if (!query.includes('vodUrl')) for (const field of setDialogFields) delete set[field];
    return set;
}
const allSets = () => Object.values(setsOf).flat();

// The pool slices a poolSlices query asks for, in order
const slicesAsked = query => [...query.matchAll(/(\w+): phaseGroup\(id: "?(\d+)"?\) \{ sets\(page: (\d+), perPage: (\d+)/g)]
    .map(([, alias, groupId, page, perPage]) => ({ alias, groupId: Number(groupId), page: Number(page), perPage: Number(perPage) }));

function answer(query) {
    switch (kindOf(query)) {
        case 'attendees':
        case 'attendeeSeeds':
        case 'attendeeDetails':
            return attendeeAnswer(kindOf(query), query);
        case 'tournamentResults':
            return tournamentResultsAnswer(query);
        case 'tournament':
            // "Attendee Open" for the Attendees page's checks, the tournament page's own three, and for
            // everything else Test Tourney: five attendees, its four entrants and a spectator
            return attendeeTournament(query) ?? tournamentPageTournament(query) ?? { data: { tournament: {
                images: [], rules: null, id: 1, name: 'Test Tourney', slug: 'tournament/test-tourney', venueAddress: null,
                startAt: 1794000000, timezone: 'America/Los_Angeles', numAttendees: 5, primaryContact: null, primaryContactType: null,
                events: [{ id: 10, name: 'Test Event', slug: 'tournament/test-tourney/event/test-event', numEntrants: entrants.length,
                    startAt: 1794000000, type: 1, state: 'COMPLETED', videogame: { id: videogameId, name: 'Test Game', images: [] }, standings: { nodes: [] } }]
            } } };
        case 'entrants':
            return { data: { event: { id: 10, name: 'Test Event', phases: Object.entries(phaseNames).map(([id, name]) => ({ id: Number(id), name })),
                entrants: { nodes: structuredClone(entrants).map(e => ({ ...e, participants: e.participants.map(p => ({ ...p, user: userAsQueried(p.user, query) })) })) } } } };
        case 'eventPhases':
            // The phases that have seeds filled from "Progress Pools" (1010) name it as where their players come from
            return attendeeEventPhases(query) ?? { data: { event: { id: 10, name: 'Test Event', type: 1, phases: Object.entries(phaseNames).map(([id, name]) => ({ id: Number(id), name, numSeeds: entrants.length * (poolsOf[id] ?? [1]).length,
                groupCount: (poolsOf[id] ?? [1]).length, progressingInData: progressionSeedsOf[id] ? [{ origin: 1010, numProgressing: progressionSeedsOf[id].length }] : [] })) } } };
        case 'seeds': {
            // A phase's players in seed order: the entrants who play in its pools
            const phaseId = Number(query.match(/phase\(id: (\d+)\)/)[1]);
            const page = Number(query.match(/page: (\d+)/)[1]);
            const perPage = Number(query.match(/perPage: (\d+)/)[1]);
            const ids = new Set((poolsOf[phaseId] ?? [phaseGroupOf[phaseId]]).flatMap(id => setsOf[id] ?? []).flatMap(set => set.slots.map(slot => slot.entrant?.id)));
            const nodes = entrants.filter(e => ids.has(e.id)).slice((page - 1) * perPage, page * perPage).map(e =>
                ({ entrant: { id: e.id, participants: e.participants.map(p => ({ gamerTag: p.gamerTag, user: userAsQueried(structuredClone(p.user), query) })) } }));
            return { data: { phase: { seeds: { nodes } } } };
        }
        case 'progressions': {
            // One page of a phase's seeds with where each comes from
            const phaseId = Number(query.match(/phase\(id: (\d+)\)/)[1]);
            const page = Number(query.match(/page: (\d+)/)[1]);
            const perPage = Number(query.match(/perPage: (\d+)/)[1]);
            return { data: { phase: { seeds: { nodes: structuredClone(progressionSeedsOf[phaseId] ?? []).slice((page - 1) * perPage, page * perPage) } } } };
        }
        case 'overview':
            return { data: { event: overview(query) } };
        case 'phase': {
            const phaseId = Number(query.match(/phase\(id: (\d+)\)/)[1]);
            const groupIds = poolsOf[phaseId] ?? [phaseGroupOf[phaseId]];
            const total = groupIds.reduce((n, id) => n + setsOf[id].length, 0);
            return { data: { phase: { id: phaseId, bracketType: bracketTypeOf[phaseId] ?? 'DOUBLE_ELIMINATION', state: phaseStateOf[phaseId] ?? 'COMPLETED', sets: { pageInfo: { total } }, phaseGroups: { pageInfo: { total: groupIds.length }, nodes: groupIds.map((id, i) =>
                ({ id, displayIdentifier: String.fromCharCode(65 + i), sets: { pageInfo: { total: setsOf[id].length } } })) } } } };
        }
        case 'phaseSets': {
            // start.gg sorts a phase's sets by round across all its pools
            const phaseId = Number(query.match(/phase\(id: (\d+)\)/)[1]);
            const page = Number(query.match(/page: (\d+)/)[1]);
            const perPage = Number(query.match(/perPage: (\d+)/)[1]);
            const all = (poolsOf[phaseId] ?? [phaseGroupOf[phaseId]]).flatMap(id => structuredClone(setsOf[id]).map(({ bye, unreachable, ...set }) => ({ ...set, phaseGroup: { id } })));
            const order = r => r < 0 ? r : 1000 + r;
            const nodes = all.map((set, i) => ({ set, i })).sort((a, b) => order(a.set.round) - order(b.set.round) || a.i - b.i).map(x => x.set);
            return { data: { phase: { sets: { nodes: nodes.slice((page - 1) * perPage, page * perPage).map(set => asQueried(set, query)) } } } };
        }
        case 'poolSlices': {
            // Aliased pages of pools: s0: phaseGroup(id: 2005) { sets(page: 1, perPage: 5, ...) }
            const data = {};
            for (const { alias, groupId, page, perPage } of slicesAsked(query))
                data[alias] = { sets: { nodes: structuredClone(setsOf[groupId] ?? []).slice((page - 1) * perPage, page * perPage)
                    .map(({ bye, unreachable, ...set }) => asQueried(set, query)) } };
            return { data };
        }
        case 'poolSeeds':
            return { data: { phaseGroup: structuredClone(seededPool.phaseGroup) } };
        case 'sets': {
            const groupId = Number(query.match(/phaseGroup\(id: (\d+)\)/)[1]);
            const page = Number(query.match(/page: (\d+)/)[1]);
            const perPage = Number(query.match(/perPage: (\d+)/)[1]);
            const nodes = structuredClone(setsOf[groupId]).slice((page - 1) * perPage, page * perPage)
                .map(({ bye, unreachable, ...set }) => asQueried(set, query));
            return { data: { phaseGroup: { sets: { nodes } } } };
        }
        case 'setDetails': {
            // The set dialog's own query: the set's stream, and each player's X and Twitch accounts
            const id = query.match(/set\(id: "?(\d+)"?\)/)?.[1];
            const set = allSets().find(set => String(set.id) === id);
            const accounts = entrantId => (socialsOf[entrantId] ?? []).filter(a => a.type !== 'DISCORD').map(({ type, externalUsername }) => ({ type, externalUsername }));
            return { data: { set: set ? { stream: streamOf[id] ?? null, slots: set.slots.map(slot =>
                ({ entrant: slot.entrant ? { id: slot.entrant.id, participants: [{ user: { authorizations: accounts(slot.entrant.id) } }] } : null })) } : null } };
        }
        case 'setScores': {
            // Aliased lookups: s0: set(id: "101") { slots { standing { ... } } }
            const data = {};
            for (const [, alias, id] of query.matchAll(/(\w+): set\(id: "?([^")]+)"?\)/g)) {
                const set = allSets().find(set => String(set.id) === id);
                data[alias] = set ? { slots: set.slots.map(slot => ({ standing: structuredClone(slot.standing ?? null) })) } : null;
            }
            return { data };
        }
        default:
            return { errors: [{ message: 'unknown query' }] };
    }
}

// The query text with its GraphQL variables written in, so the fake can read slugs, ids and pages
// the same way whether the app sends variables (this branch) or writes them into the text (older builds)
function withVariables(query, variables) {
    if (!variables) return query;
    return query.replace(/^\s*query\s*\w*\s*\([^)]*\)/, 'query')
        .replace(/\$(\w+)/g, (all, name) => name in variables ? JSON.stringify(variables[name]) : all);
}

// Opens a page against the fake start.gg. `respond(query, n)` may return { status, body } to override
// the n-th request (counting from 1); otherwise the normal answer goes back. With `wait` (a promise) in
// what it returns, the answer is held until that promise settles. `fonts` lets the icon and
// text fonts load, for screenshots that look like the real page. `loggedIn: false` opens it as a visitor.
//
// `log` holds the page's own requests. The background loading of an event's other phases
// (phase-prefetch.ts, its requests marked x-bgg-background) goes to `background` instead, answered by
// `backgroundRespond(query, n)` the same way (n counting background requests), or normally. Every
// entry has a `seq` across both, and `end`, when its answer went back. `backgroundRespond: busy` stops
// the background loading at its first request, for checks of how a phase loads by itself.
async function openPage(browser, respond = () => null, contextOptions = {}, { fonts = false, loggedIn = true, backgroundRespond = () => null } = {}) {
    const context = await browser.newContext(contextOptions);
    // Older builds keep the login in localStorage; this branch asks the server
    if (loggedIn) await context.addInitScript(() => {
        localStorage.setItem('oauth_access_token', 'test-token');
        localStorage.setItem('oauth_refresh_token', 'test-refresh');
        localStorage.setItem('oauth_token_expiry', String(Date.now() + 7 * 86400000));
    });
    await context.route(/\/api\/auth\/(session|theme)$/, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ loggedIn }) }));
    // YouTube stays inside the test: a drawn picture for every thumbnail (a video named nomaxres… has no
    // sharp one) and a page that says it is the player. `outside` lists what was asked for.
    const outside = [];
    await context.route(/^https:\/\/([\w-]+\.)*(ytimg\.com|youtube\.com|youtube-nocookie\.com|youtu\.be)\//, route => {
        const url = route.request().url();
        outside.push(url);
        if (!url.includes('ytimg.com')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<body style="margin:0;height:100vh;display:grid;place-items:center;background:#111;color:#ccc;font:16px sans-serif">YouTube player</body>' });
        if (url.includes('/nomaxres') && url.includes('maxresdefault')) return route.fulfill({ status: 404, body: '' });
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#24506e"/><circle cx="330" cy="360" r="170" fill="#d98b2b"/><rect x="760" y="210" width="330" height="300" fill="#7a3fa0"/></svg>' });
    });
    const page = await context.newPage();
    const log = [];
    const background = [];
    let pending = 0, seq = 0;
    let lastActivity = Date.now();
    if (!fonts) await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort());
    // start.gg directly (before the shared cache) or through the site's /api/gql
    await page.route(/api\.start\.gg\/gql\/alpha|\/api\/gql$/, async route => {
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        pending++;
        const { query: text, variables } = route.request().postDataJSON();
        const query = withVariables(text, variables);
        const inBackground = (await route.request().allHeaders())['x-bgg-background'] === '1';
        const into = inBackground ? background : log;
        const n = into.length + 1;
        const override = (inBackground ? backgroundRespond : respond)(query, n);
        const entry = { n, seq: ++seq, at: Date.now(), kind: kindOf(query), status: override?.status ?? 200, query };
        into.push(entry);
        await new Promise(r => setTimeout(r, 50));
        if (override?.wait) await override.wait;
        await route.fulfill({ status: override?.status ?? 200, headers: { ...cors, 'content-type': 'application/json', ...(override?.headers ?? {}) },
            body: JSON.stringify(override?.body ?? answer(query)) });
        entry.end = Date.now();
        pending--;
        lastActivity = Date.now();
    });
    const quiet = async (ms = 1500, timeout = 120000) => {
        const start = Date.now();
        while (Date.now() - start < timeout) {
            if (pending === 0 && Date.now() - lastActivity > ms) return true;
            await page.waitForTimeout(200);
        }
        return false;
    };
    return { context, page, log, background, quiet, outside };
}

// The site's own token is at its limit (server/site-gate.js)
const busy = () => ({ status: 503, headers: { 'retry-after': '5' }, body: { errors: [{ message: 'BracketGG is busy.', extensions: { code: 'SITE_BUSY' } }] } });
// The phase a request is about: its phase id, or the phase of the first pool it names
const phaseOfPool = Object.fromEntries([...Object.entries(phaseGroupOf).map(([phase, pool]) => [pool, Number(phase)]),
    ...Object.entries(poolsOf).flatMap(([phase, pools]) => pools.map(pool => [pool, Number(phase)]))]);
const phaseAsked = query => Number(query.match(/phase\(id: (\d+)\)/)?.[1]) || phaseOfPool[query.match(/phaseGroup\(id: "?(\d+)"?\)/)?.[1]] || null;
// The most requests that started in any 60 seconds, and the most that were waiting on an answer at once
const perMinute = entries => Math.max(0, ...entries.map(a => entries.filter(b => b.at >= a.at && b.at < a.at + 60000).length));
const atOnce = entries => Math.max(0, ...entries.map(a => entries.filter(b => b.at <= a.at && (b.end ?? Infinity) > a.at).length));

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
const count = (log, from = 0) => {
    const out = { total: 0 };
    for (const r of log.slice(from)) { out.total++; out[r.kind] = (out[r.kind] ?? 0) + 1; }
    return out;
};
const snackText = page => page.locator('app-snack-bar').innerText().catch(() => '');
const spinnerShown = page => page.locator('app-snack-bar mat-spinner').isVisible().catch(() => false);
const tags = page => page.locator('.set-tag').allInnerTexts().catch(() => []);

// What each standing card on the landing page shows
const standingsShown = page => page.evaluate(() => [...document.querySelectorAll('.standing')].map(card => {
    const text = selector => (card.querySelector(selector)?.innerText ?? '').replace(/\s+/g, ' ').trim();
    return {
        name: text('.standing-placement') + ' ' + text('.standing-name'),
        lostTo: text('.standing-lost-to'),
        socials: [...card.querySelectorAll('.standing-social')].map(el => `${el.getAttribute('title') ?? el.getAttribute('aria-label')}|${el.getAttribute('href') ?? ''}`),
        rankings: [...card.querySelectorAll('.standing-ranking')].map(el => el.textContent.trim()),
        rankIconsDrawn: [...card.querySelectorAll('.standing-ranking svg')].every(icon => icon.getBoundingClientRect().width >= 12 && icon.querySelector('path').getBBox().width > 15),
        rankIcons: [...card.querySelectorAll('.standing-ranking')].map(el => {
            const image = el.querySelector('img');
            if (!image) return el.querySelector('svg path') ? 'trophy' : 'nothing';
            const box = image.getBoundingClientRect();
            return `${image.alt} ${Math.round(box.width)}x${Math.round(box.height)} ${image.complete && image.naturalWidth ? image.currentSrc.split('/').pop() : 'not loaded'}`;
        }),
        socialsRow: !!card.querySelector('.standing-socials'),
        rankingsRow: !!card.querySelector('.standing-rankings'),
        titles: [...card.querySelectorAll('.standing-name, .standing-lost-to')].map(el => el.getAttribute('title')),
        discordText: [...card.querySelectorAll('button.standing-social')].map(el => el.innerText.trim() + el.getBoundingClientRect().width).join(),
        iconsDrawn: [...card.querySelectorAll('.standing-social svg')].every(icon => icon.getBoundingClientRect().width >= 12 && icon.querySelector('path').getBBox().width > 15),
    };
}));
// Where each standing card is and how its lines sit: the grid order, the card sizes, the name's place in
// its card, whether the rankings are on a line below the socials, and whether a long line is cut short
const standingsLayout = page => page.evaluate(() => [...document.querySelectorAll('.standing')].map(card => {
    const box = card.getBoundingClientRect();
    const rect = selector => card.querySelector(selector)?.getBoundingClientRect();
    const round = value => Math.round(value * 10) / 10;
    // The lines themselves: on a phone each icon's tap area reaches 6 px past its line
    const name = rect('.standing-name'), social = rect('.standing-socials'), ranking = rect('.standing-rankings');
    const lostTo = card.querySelector('.standing-lost-to');
    const placement = card.querySelector('.standing-placement'), avatar = rect('.standing-profile-image');
    // How far below the card's middle each part's middle is
    const offCenter = r => r && round((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2);
    return {
        centers: [offCenter(placement?.getBoundingClientRect()), offCenter(avatar), offCenter(rect('.standing-info'))],
        placementSize: placement && parseFloat(getComputedStyle(placement).fontSize), avatarSize: avatar && [round(avatar.width), round(avatar.height)],
        infoLeft: round(rect('.standing-info').left - box.left), lineLefts: [...card.querySelectorAll('.standing-info > *')].map(el => round(el.getBoundingClientRect().left - box.left)),
        left: round(box.left), top: round(box.top), width: round(box.width), height: round(box.height),
        nameLeft: name && round(name.left - box.left), nameTop: name && round(name.top - box.top),
        rankingsBelowSocials: social && ranking ? ranking.top >= social.bottom && Math.abs(ranking.left - social.left) < 1 : null,
        inside: [...card.querySelectorAll('.standing-info *')].every(el => el.getBoundingClientRect().bottom <= box.bottom && el.getBoundingClientRect().right <= box.right + 0.5),
        lostToLines: lostTo ? Math.round(lostTo.getBoundingClientRect().height / parseFloat(getComputedStyle(lostTo).lineHeight)) : 0,
        lostToCut: !!lostTo && lostTo.scrollWidth > lostTo.clientWidth,
    };
}));
const within = (values, px = 1) => Math.max(...values) - Math.min(...values) <= px;
// Every card the same size, with the name starting at the same place across in each and nothing spilling out of a card
const sameCards = cards => cards.length === 8 && within(cards.map(c => c.height)) && within(cards.map(c => c.width)) && within(cards.map(c => c.nameLeft))
    && cards.every(c => c.inside && c.lostToLines <= 1);
// The placement, the picture and the text block each sit in the middle of the card's height, within 2 px; the placement
// is 24 px and the picture 52 px; and the lines of text start at the same place across
const centeredCards = cards => cards.length === 8 && cards.every(c => c.centers.every(off => off !== undefined && Math.abs(off) <= 2)
    && c.placementSize === 24 && c.avatarSize[0] === 52 && c.avatarSize[1] === 52 && within(c.lineLefts.map(left => left - c.infoLeft), 0.5));
// The rankings sit on their own line under the socials in each card that has both (Alpha, Bravo and Player 5)
const rankingsOwnLine = cards => JSON.stringify(cards.map(c => c.rankingsBelowSocials)) === JSON.stringify([true, true, null, null, true, null, null, null]);
// Waits until every ranking logo has loaded
const rankImagesSettled = page => page.waitForFunction(() => [...document.querySelectorAll('.standing-ranking img')].every(image => image.complete && image.naturalWidth), null, { timeout: 5000 }).catch(() => { });
// Which of the landing page's optional parts an overview query asks for
const detailsAsked = query => [['pools', 'phaseGroups('], ['sets', 'paginatedSets('], ['socials', 'authorizations('], ['rankings', 'rankings(']].filter(([, text]) => query.includes(text)).map(([name]) => name).join(' ');
const overviewQueries = log => log.filter(r => r.kind === 'overview').map(r => r.query);
const tooComplex = { body: { errors: [{ message: 'Your query complexity is too high. A maximum of 1000 objects may be returned by each request. (actual: 1400)' }] } };

// --screenshots <dir>: only take e2e/screenshots.mjs's screenshots, for e2e/visual-diff.mjs
const screenshotsAt = process.argv.indexOf('--screenshots');
if (screenshotsAt > 0) {
    const { takeScreenshots } = await import('./screenshots.mjs');
    await takeScreenshots({ appUrl, eventPath, openPage, outDir: process.argv[screenshotsAt + 1] });
    process.exit(0);
}

const report = { app: appUrl, checks: [] };
const check = (name, ok, detail) => report.checks.push({ name, ok: !!ok, detail });
const browser = await chromium.launch();

try {
    // 1. Load a bracket, switch phase, switch back. With no background loading (1d has it), so the
    //    switch shows what a phase costs by itself.
    {
        const { context, page, log, quiet } = await openPage(browser, () => null, {}, { backgroundRespond: busy });
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        report.firstLoad = count(log);
        check('first load draws the bracket', (await tags(page)).includes('Alpha'), await tags(page));
        check('a bracket page asks for its event\'s phases and its phase\'s players once each, and never for the whole event\'s entrants',
            !report.firstLoad.entrants && report.firstLoad.eventPhases === 1 && report.firstLoad.seeds === 1, report.firstLoad);
        check('a small pool takes one sets request (no sample first)', report.firstLoad.sets === 1, report.firstLoad);

        let mark = log.length;
        await page.locator('button:has(mat-icon[fonticon="arrow_forward"])').click();
        await quiet();
        report.phaseSwitch = count(log, mark);
        check('phase switch draws the second phase', (await page.locator('text=Top 4').count()) > 0 && (await tags(page)).includes('Alpha'), await tags(page));
        check('phase switch skips tournament and entrants, and asks for the new phase\'s players once', !report.phaseSwitch.tournament && !report.phaseSwitch.entrants && !report.phaseSwitch.eventPhases && report.phaseSwitch.seeds === 1, report.phaseSwitch);

        mark = log.length;
        await page.locator('button:has(mat-icon[fonticon="arrow_back"])').click();
        await quiet();
        report.phaseSwitchBack = count(log, mark);
        check('switching back reuses the first phase\'s players', !report.phaseSwitchBack.seeds && !report.phaseSwitchBack.entrants, report.phaseSwitchBack);
        check('switching back to a finished phase loaded a moment ago asks for nothing', report.phaseSwitchBack.total === 0, report.phaseSwitchBack);
        await context.close();
    }

    // 1d. Background loading (phase-prefetch.ts): once the shown phase is drawn, the event's other
    //     phases load in the background, and opening one of them then asks for nothing. Logged in, every
    //     phase within the limits; not logged in, only the phases that fit in a request or two. A busy
    //     or rate-limited answer stops it for good; a hidden tab waits; Save-Data loads nothing.
    report.prefetch = {};
    const phasesOf = entries => [...new Set(entries.map(r => phaseAsked(r.query)).filter(Boolean))].sort((a, b) => a - b);
    const openSingleElim = async page => {
        await page.locator('.phase-menu-button').click();
        await page.waitForTimeout(300);
        await page.locator('.phase-menu-item').nth(5).click();
    };
    for (const loggedIn of [true, false]) {
        const name = loggedIn ? 'loggedIn' : 'visitor';
        // Not logged in, "Three Pools" (1005) says it has 600 players: far more than a request or two
        const bigPools = q => {
            if (loggedIn || kindOf(q) !== 'eventPhases') return null;
            const body = answer(q);
            const phase = body.data?.event?.phases?.find(phase => phase.id === 1005);
            if (phase) phase.numSeeds = 600;
            return { body };
        };
        const { context, page, log, background, quiet } = await openPage(browser, bigPools, {}, { loggedIn });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        try {
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            const shownLast = Math.max(...log.map(r => r.seq));
            const loaded = { requests: background.length, phases: phasesOf(background), perMinute: perMinute(background), atOnce: atOnce(background),
                afterShown: background.length > 0 && background.every(r => r.seq > shownLast), failed: background.filter(r => r.status !== 200).length, kinds: count(background) };
            const mark = log.length, backgroundMark = background.length;
            await openSingleElim(page);
            await quiet();
            const opened = { url: new URL(page.url()).pathname, drawn: (await tags(page)).includes('Alpha'), requests: count(log, mark).total, background: background.length - backgroundMark, spinner: await spinnerShown(page), errors };
            report.prefetch[name] = { loaded, opened };
            if (loggedIn) check('background loading, logged in: after the shown phase is drawn, every other phase of the event, at most 40 requests a minute, 2 at a time and 120 in all',
                loaded.afterShown && JSON.stringify(loaded.phases) === '[1002,1003,1004,1005,1006,1007,1008]' && loaded.requests <= 120 && loaded.perMinute <= 40 && loaded.atOnce <= 2 && !loaded.failed, loaded);
            else check('background loading, not logged in: after the shown phase is drawn, only phases that fit in a request or two, never the big pool phase, at most 15 requests',
                loaded.afterShown && loaded.phases.includes(1006) && !loaded.phases.includes(1005) && !loaded.phases.includes(1001) && loaded.requests <= 15 && loaded.perMinute <= 15 && loaded.atOnce <= 2 && !loaded.failed, loaded);
            check(`background loading, ${loggedIn ? 'logged in' : 'not logged in'}: a phase loaded in the background opens with no request, drawn as usual`,
                opened.url === eventPath + '/1006' && opened.drawn && opened.requests === 0 && opened.background === 0 && !opened.spinner && !errors.length, opened);
            if (loggedIn) {
                // A live phase ("Later Phase", 1004, ACTIVE) is reused for 30 seconds only: past that, opening it asks again
                await page.waitForTimeout(31000);
                const liveMark = log.length;
                await page.locator('.phase-menu-button').click();
                await page.waitForTimeout(300);
                await page.locator('.phase-menu-item').nth(3).click();
                await quiet();
                const live = { url: new URL(page.url()).pathname, requests: count(log, liveMark) };
                report.prefetch.live = live;
                check('background loading: a phase that isn\'t finished is reused for 30 seconds only, then asked for again (its players stay cached)',
                    live.url === eventPath + '/1004' && live.requests.phase === 1 && live.requests.sets === 1 && !live.requests.seeds, live);
            }
        } catch (e) {
            report.prefetch[name] = { crashed: String(e.message).slice(0, 300), errors };
            check(`background loading, ${name}`, false, report.prefetch[name]);
        }
        await context.close();
    }

    // A busy site (503 SITE_BUSY, not logged in) or start.gg's rate limit (429, logged in) stops the
    // background loading at its first request, which is never retried, and the visitor sees nothing of it
    for (const [name, loggedIn, refuse] of [['site busy', false, busy], ['rate limited', true, () => ({ status: 429, body: { success: false, message: 'Rate limit exceeded - api-token' } })]]) {
        const { context, page, log, background, quiet } = await openPage(browser, () => null, {}, { loggedIn, backgroundRespond: refuse });
        try {
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            await page.waitForTimeout(3000);
            const mark = log.length;
            await openSingleElim(page);
            await quiet();
            const stopped = { background: background.length, drawn: (await tags(page)).includes('Alpha'), switchRequests: count(log, mark), snackbar: await snackText(page) };
            report.prefetch[name] = stopped;
            check(`background loading: a ${name} answer stops it at once, never retried, with no message, and phases still open as usual`,
                stopped.background === 1 && stopped.drawn && stopped.switchRequests.seeds === 1 && !/busy|rate/i.test(stopped.snackbar), stopped);
        } catch (e) {
            report.prefetch[name] = { crashed: String(e.message).slice(0, 300) };
            check(`background loading, ${name}`, false, report.prefetch[name]);
        }
        await context.close();
    }

    // A hidden tab loads nothing in the background until it is shown again; Save-Data loads nothing at all
    {
        const hidden = await openPage(browser);
        const saver = await openPage(browser);
        try {
            await hidden.page.addInitScript(() => {
                window.bggHidden = true;
                Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.bggHidden ? 'hidden' : 'visible' });
            });
            await saver.page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, get: () => ({ saveData: true }) }));
            await hidden.page.goto(appUrl + eventPath + '/1001');
            await saver.page.goto(appUrl + eventPath + '/1001');
            await hidden.quiet();
            await saver.quiet();
            await hidden.page.waitForTimeout(3000);
            const whileHidden = hidden.background.length;
            await hidden.page.evaluate(() => { window.bggHidden = false; });
            await hidden.page.waitForTimeout(2500);
            await hidden.quiet();
            const result = { whileHidden, afterShown: hidden.background.length, saveData: saver.background.length, drawn: (await tags(hidden.page)).includes('Alpha') && (await tags(saver.page)).includes('Alpha') };
            report.prefetch.hiddenAndSaveData = result;
            check('background loading waits while the tab is hidden and goes on once it shows; a Save-Data connection loads nothing in the background',
                result.whileHidden === 0 && result.afterShown > 0 && result.saveData === 0 && result.drawn, result);
        } catch (e) {
            report.prefetch.hiddenAndSaveData = { crashed: String(e.message).slice(0, 300) };
            check('background loading in a hidden tab and on Save-Data', false, report.prefetch.hiddenAndSaveData);
        }
        await hidden.context.close();
        await saver.context.close();
    }

    // 1b. Avatars: Bravo's profile picture (a portrait), never the banner, in the bracket, the search and the set dialog
    {
        const { context, page, quiet } = await openPage(browser);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        const profile = bravoImages.find(i => i.type === 'profile').url;
        const avatars = selector => page.locator(selector).evaluateAll(images => images.map(img => ({ src: img.getAttribute('src'), portrait: img.classList.contains('portrait') })));
        const allBravo = (shown, n) => shown.length === n && shown.every(a => a.src === profile && a.portrait);
        try {
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            const bracket = await avatars('#entrant-images img');
            await page.locator('.find-player').click();
            await page.locator('.ps-input').fill('Bra');
            await page.waitForTimeout(500);
            const search = { options: (await page.locator('.ps-row .ps-name').allInnerTexts()).map(t => t.trim()), avatars: await avatars('.ps-row img') };
            await page.keyboard.press('Escape');
            await page.waitForTimeout(300);
            await page.locator('.set', { hasText: 'Bravo' }).filter({ hasText: 'Charlie' }).first().click();
            await page.waitForTimeout(800);
            const dialog = { pictures: await avatars('mat-dialog-container .avatar img'), initials: (await page.locator('mat-dialog-container .avatar:not(:has(img))').allTextContents()).map(t => t.trim()) };
            report.avatars = { bracket: bracket.length, search, dialog, errors };
            check('avatars: Bravo\'s profile picture, as a portrait, in each of their 4 sets, and no other picture', allBravo(bracket, 4), bracket);
            check('search: typing finds the player, with their picture', JSON.stringify(search.options) === JSON.stringify(['Bravo']) && allBravo(search.avatars, 1), search);
            check('set dialog: Bravo\'s profile picture, and the colored initial for the other player',
                dialog.pictures.length === 1 && dialog.pictures[0].src === profile && JSON.stringify(dialog.initials) === '["C"]' && !errors.length, report.avatars);
        } catch (e) {
            report.avatars = { crashed: String(e.message).slice(0, 300), errors };
            check('avatars in the bracket, the search and the set dialog', false, report.avatars);
        }
        await context.close();
    }

    // 1c. The players request fails: the bracket still draws, with colored initials, and no error shows
    {
        const { context, page, log, quiet } = await openPage(browser, q => kindOf(q) === 'seeds' ? { status: 500, body: { message: 'oops' } } : null);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        await page.waitForTimeout(500);
        report.playersFailed = { tags: (await tags(page)).filter(t => t.trim()).length, pictures: await page.locator('#entrant-images img').count(),
            initials: (await page.locator('.entrant-set-image-default').allInnerTexts()).map(t => t.trim()).filter(Boolean).length, snackbar: await snackText(page), requests: count(log), errors };
        check('players request fails: every set still drawn, initials instead of pictures, no error shown',
            report.playersFailed.tags === 12 && report.playersFailed.pictures === 0 && report.playersFailed.initials === 12 && !report.playersFailed.snackbar.includes('error') && !(await spinnerShown(page)) && !errors.length, report.playersFailed);
        await context.close();
    }

    // 2. start.gg rate-limits the first 2 requests, then recovers
    {
        const limited = { status: 429, body: { success: false, message: 'Rate limit exceeded - api-token' } };
        const { context, page, log, quiet } = await openPage(browser, (q, n) => n <= 2 ? limited : null);
        const start = Date.now();
        await page.goto(appUrl + eventPath + '/1001');
        let sawNotice = false;
        while (Date.now() - start < 60000) {
            if ((await snackText(page)).includes('busy')) sawNotice = true;
            if ((await tags(page)).includes('Alpha')) break;
            await page.waitForTimeout(250);
        }
        await quiet();
        report.rateLimitRecovery = { requests: count(log), seconds: Math.round((Date.now() - start) / 1000) };
        check('recovers from a short rate limit and draws the bracket', (await tags(page)).includes('Alpha'));
        check('tells the user it is waiting on start.gg', sawNotice);
        await context.close();
    }

    // 3. start.gg rate-limits everything: watch for 90 s
    {
        const limited = { status: 429, body: { success: false, message: 'Rate limit exceeded - api-token' } };
        const { context, page, log } = await openPage(browser, () => limited);
        await page.goto(appUrl + eventPath + '/1001');
        let gaveUpAt = null;
        const start = Date.now();
        while (Date.now() - start < 90000) {
            if (!gaveUpAt && (await snackText(page)).includes('rate limiting')) gaveUpAt = Math.round((Date.now() - start) / 1000);
            await page.waitForTimeout(500);
        }
        const perMinute = log.filter(r => r.at - log[0].at < 60000).length;
        report.rateLimitStorm = { requestsIn90s: log.length, requestsInFirstMinute: perMinute, gaveUpAfterSeconds: gaveUpAt, spinnerStillShown: await spinnerShown(page) };
        check('a lasting rate limit costs only a few retries', log.length <= 10, log.length);
        check('a lasting rate limit ends in a message, not a spinner', gaveUpAt !== null && !(await spinnerShown(page)), await snackText(page));
        await context.close();
    }

    // 4. A GraphQL error (like the 1000-object cap) on the phase query
    {
        const tooBig = { status: 200, body: { success: false, errors: [{ message: 'Query complexity too high. A maximum of 1000 objects may be returned by each request. (actual: 1235)' }] } };
        const { context, page, quiet } = await openPage(browser, q => kindOf(q) === 'phase' ? tooBig : null);
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        await page.waitForTimeout(1000);
        const text = await snackText(page);
        report.graphqlError = { snackbar: text, spinnerStillShown: await spinnerShown(page) };
        check('a GraphQL error shows a message and stops the spinner', text.includes('complexity') && !(await spinnerShown(page)), text);
        await context.close();
    }

    // 5. The tournament page alone
    {
        const { context, page, log, quiet } = await openPage(browser);
        await page.goto(appUrl + '/tournament/test-tourney');
        await quiet();
        report.tournamentPage = count(log);
        await context.close();
    }

    // 6. Phone: tapping the Event Link box opens the keyboard, which shrinks the page height.
    //    The sidebar must stay open.
    {
        const { context, page } = await openPage(browser);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(appUrl + '/');
        await page.locator('mat-toolbar button:has(mat-icon:text("menu"))').click();
        await page.waitForTimeout(500);
        const openBefore = await page.locator('mat-sidenav.mat-drawer-opened').count() > 0;
        await page.locator('mat-sidenav input').click();
        await page.setViewportSize({ width: 390, height: 500 });
        await page.waitForTimeout(800);
        const openAfter = await page.locator('mat-sidenav.mat-drawer-opened').count() > 0;
        report.mobileKeyboard = { openBefore, openAfter };
        check('phone: opening the keyboard keeps the sidebar open', openBefore && openAfter, report.mobileKeyboard);
        await context.close();
    }

    // 7. A pool that hasn't started yet, for each guess at the data
    report.unstartedPool = {};
    for (const [variant, sets] of Object.entries(unstartedVariants)) {
        setsOf[2003] = sets;
        const { context, page, quiet } = await openPage(browser);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        // Font requests are blocked on purpose, so their load errors don't count
        page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text().slice(0, 200)); });
        await page.goto(appUrl + eventPath + '/1003');
        await quiet();
        await page.waitForTimeout(1000);
        const drawn = await page.locator('.set').count();
        await page.screenshot({ path: `e2e-out/unstarted-${variant}.png`, fullPage: true }).catch(() => { });
        const text = await snackText(page);
        report.unstartedPool[variant] = { sets: sets.length, drawn, snackbar: text, errors: errors.slice(0, 5) };
        check(`unstarted pool (${variant}) draws`, drawn > 0 && !errors.length && !(await spinnerShown(page)), report.unstartedPool[variant]);
        await context.close();
    }

    // 8. Phones open in the phone layout: menu button shown, sidebar closed
    report.phoneStart = {};
    const safari = await webkit.launch();
    try {
        for (const [name, engine, device] of [['Pixel 7', browser, devices['Pixel 7']], ['iPhone 13', safari, devices['iPhone 13']]]) {
            const { context, page } = await openPage(engine, () => null, device);
            await page.goto(appUrl + eventPath + '/1001');
            await page.waitForTimeout(1500);
            const menuShown = await page.locator('mat-toolbar button:has(mat-icon:text("menu"))').isVisible();
            const sidebarOpen = await page.locator('mat-sidenav.mat-drawer-opened').count() > 0;
            report.phoneStart[name] = { menuShown, sidebarOpen };
            check(`${name}: opens in the phone layout`, menuShown && !sidebarOpen, report.phoneStart[name]);
            await context.close();
        }
    } finally {
        await safari.close();
    }

    // 9. Show Projected on a later phase: every projected set matches the hand-worked answer
    {
        const { context, page, quiet } = await openPage(browser);
        await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1004');
        await quiet();
        await page.waitForTimeout(1000);
        const pairs = await page.locator('.set').evaluateAll(sets => sets.map(set =>
            [...set.querySelectorAll('.set-tag')].map(tag => tag.textContent.replace(/\u200e/g, '').trim()).filter(Boolean)));
        const key = pair => [...pair].sort().join(' vs ');
        const got = pairs.filter(p => p.length == 2).map(key).sort();
        const want = laterPhase.expectedProjectedPairs.map(key).sort();
        const missing = want.filter(w => { const i = got.indexOf(w); if (i == -1) return true; got.splice(i, 1); return false; });
        report.laterPhaseProjected = { sets: pairs.length, missing, extra: got, errors };
        check('later phase: projected sets match', !missing.length && !errors.length, report.laterPhaseProjected);
        await page.screenshot({ path: 'e2e-out/later-phase-projected.png' }).catch(() => { });
        await context.close();
    }

    // 9b. Show Projected fills Losers Round 1 of a pool that hasn't started, though its sets link to a
    //     hidden round start.gg doesn't send: each holds the loser of a winners round 1 set. With byes in
    //     winners round 1, every projected set matches what start.gg's own Show Projected drew.
    report.hiddenLosersRound = {};
    for (const [name, phase, check_] of [
        ['no byes', 1011, (got) => hiddenLosers.expectedLosersRound1Pairs.map(key2).filter(want => !got.includes(want))],
        ['byes', 1012, (got) => { const left = [...got]; return hiddenLosers.byes.expectedProjectedPairs.map(key2).filter(want => { const i = left.indexOf(want); if (i == -1) return true; left.splice(i, 1); return false; }); }],
    ]) {
        const { context, page, quiet } = await openPage(browser);
        await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/' + phase);
        await quiet();
        await page.waitForTimeout(1000);
        const pairs = await page.locator('.set').evaluateAll(sets => sets.map(set =>
            [...set.querySelectorAll('.set-tag')].map(tag => tag.textContent.replace(/\u200e/g, '').trim()).filter(Boolean)));
        const got = pairs.filter(p => p.length == 2).map(key2);
        const missing = check_(got);
        report.hiddenLosersRound[name] = { sets: pairs.length, missing, errors };
        check(`unstarted pool (${name}): Show Projected fills the losers side from winners round 1's losers`, !missing.length && !errors.length, report.hiddenLosersRound[name]);
        await page.screenshot({ path: `e2e-out/hidden-losers-round-${name.replace(' ', '-')}.png`, fullPage: true }).catch(() => { });
        await context.close();
    }

    // 9c. A pool start.gg seeded but made no sets for is built from its seeds, and Show Projected draws
    //     every set start.gg's own page draws for it
    {
        const { context, page, quiet } = await openPage(browser);
        await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1013');
        await quiet();
        await page.waitForTimeout(1000);
        const pairs = await page.locator('.set').evaluateAll(sets => sets.map(set =>
            [...set.querySelectorAll('.set-tag')].map(tag => tag.textContent.replace(/\u200e/g, '').trim()).filter(Boolean)));
        const key = pair => [...pair].sort().join(' vs ');
        const left = pairs.filter(p => p.length == 2).map(key);
        const missing = seededPool.expectedProjectedPairs.map(key).filter(want => { const i = left.indexOf(want); if (i == -1) return true; left.splice(i, 1); return false; });
        const rounds = await page.locator('.round-name, .round-title, p').evaluateAll(els => [...new Set(els.map(e => e.textContent.trim()).filter(t => /^(Winners|Losers) /.test(t)))]);
        report.seededPool = { sets: pairs.length, missing, extra: left, rounds, errors };
        check('a pool start.gg made no sets for: built from its seeds, projected the same as start.gg draws it', pairs.length === 26 && !missing.length && !errors.length, report.seededPool);
        await page.screenshot({ path: 'e2e-out/seeded-pool-projected.png', fullPage: true }).catch(() => { });
        await context.close();
    }

    // 9d. start.gg refuses a pool's sets saying only "actual: 1000", its cap (a Melee Doubles Top 24 of 31
    //     sets did, 2026-11-14): the page drops to the pool's size and halves, instead of shrinking 2% a try
    {
        const capOnly = { body: { errors: [{ message: 'Your query complexity is too high. A maximum of 1000 objects may be returned by each request. (actual: 1000)' }] } };
        const { context, page, log, quiet } = await openPage(browser, q => kindOf(q) === 'sets' && Number(q.match(/perPage: (\d+)/)?.[1]) > 3 ? capOnly : null);
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        const sets = log.filter(r => r.kind === 'sets').map(r => Number(r.query.match(/perPage: (\d+)/)?.[1]));
        report.capOnlyRefusal = { perPage: sets, tags: await tags(page) };
        check('a refusal that gives only start.gg\'s cap (actual: 1000) halves the page from the pool\'s size: 3 requests for 6 sets',
            sets.length === 3 && sets[1] === 3 && (await tags(page)).includes('Alpha'), report.capOnlyRefusal);
        await context.close();
    }

    // 9e. Show Projected across phases: Projected Top 4's empty seeds take who Feeder Pools' pools project
    //     out (the higher seed winning each set still to play), Echo stays where start.gg placed them, and the
    //     phase is projected from there. Logged in, background loading brings Feeder Pools in by itself; a
    //     played set there changes who comes out. A visitor gets "Project from pools", which loads it with
    //     their own requests: at most 60, and none past a busy answer.
    report.crossPhase = {};
    {
        // The event's phases with Feeder Pools and Projected Top 4 in them; `more` may answer other requests
        const withCrossPhase = (more = () => null) => (query, n) => {
            if (kindOf(query) === 'eventPhases') {
                const body = answer(query);
                body?.data?.event?.phases?.push(...structuredClone(crossPhases));
                return { body };
            }
            return more(query, n);
        };
        // Each of Projected Top 4's sets: its players, and which of them are projected
        const top4 = page => page.evaluate(() => Object.fromEntries([3201, 3202, 3203, 3204, 3205, 3206].map(id => {
            const set = document.querySelector(`.set[data-set-id="${id}"]`);
            return [id, set ? [...set.querySelectorAll('.set-tag')].map(tag => (tag.classList.contains('projected') ? '~' : '') + tag.textContent.replace(/\u200e/g, '').trim()) : null];
        })));
        const button = page => page.locator('button.project-from-pools');
        const projectedA = { 3201: ['~Alpha', '~Foxtrot'], 3202: ['Echo', '~Bravo'], 3203: ['~Alpha', '~Bravo'], 3204: ['~Foxtrot', '~Echo'], 3205: ['~Bravo', '~Echo'], 3206: ['~Alpha', '~Bravo'] };
        const plain = { 3201: ['', ''], 3202: ['Echo', ''], 3203: ['', ''], 3204: ['', ''], 3205: ['', ''], 3206: ['', ''] };
        const settle = async (page, want, timeout = 8000) => {
            const start = Date.now();
            let got = await top4(page);
            while (JSON.stringify(got) !== JSON.stringify(want) && Date.now() - start < timeout) {
                await page.waitForTimeout(250);
                got = await top4(page);
            }
            return got;
        };

        // Logged in: background loading brings Feeder Pools and Projected Top 4's seeds in, nothing to click
        for (const [name, charlieWon, want] of [
            ['logged in', false, projectedA],
            // Charlie beat Alpha in pool A's winners final: Charlie comes out first, Alpha (losers final) second
            ['logged in, a set played since', true, { 3201: ['~Charlie', '~Foxtrot'], 3202: ['Echo', '~Alpha'], 3203: ['~Charlie', '~Alpha'], 3204: ['~Foxtrot', '~Echo'], 3205: ['~Charlie', '~Echo'], 3206: ['~Alpha', '~Charlie'] }],
        ]) {
            setsOf[2030] = feederA(charlieWon);
            const { context, page, log, background, quiet } = await openPage(browser, withCrossPhase());
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            try {
                await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
                await page.goto(appUrl + eventPath + '/1017');
                await quiet();
                const got = await settle(page, want);
                const shown = { sets: got, button: await button(page).count(), feederAsked: [...new Set(background.filter(r => phaseAsked(r.query) === 1016).map(r => r.kind))].sort(), own: count(log), errors };
                report.crossPhase[name] = shown;
                check(`Show Projected across phases (${name}): the empty seeds hold who Feeder Pools projects out, Echo is real, and the phase is projected from there; no "Project from pools"`,
                    JSON.stringify(got) === JSON.stringify(want) && shown.button === 0 && shown.feederAsked.includes('poolSlices') && !errors.length, shown);
                if (!charlieWon) {
                    await page.screenshot({ path: 'e2e-out/projected-across-phases.png' }).catch(() => { });
                    // Show Projected off: only Echo, whom start.gg placed
                    await page.locator('mat-checkbox', { hasText: 'Show Projected' }).click();
                    const off = await settle(page, plain, 3000);
                    report.crossPhase.off = off;
                    check('Show Projected across phases, turned off: only the player start.gg placed', JSON.stringify(off) === JSON.stringify(plain), off);
                }
            } catch (e) {
                check(`Show Projected across phases (${name})`, false, { crashed: String(e.message).slice(0, 300), errors });
            }
            await context.close();
        }
        setsOf[2030] = feederA();

        // A visitor, with background loading stopped: the single-phase projection and "Project from pools",
        // which loads Projected Top 4's seeds, Feeder Pools and its pools' sets, then fills the seeds
        {
            const { context, page, log, quiet } = await openPage(browser, withCrossPhase(), {}, { loggedIn: false, backgroundRespond: busy });
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            try {
                await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
                await page.goto(appUrl + eventPath + '/1017');
                await quiet();
                const before = await top4(page);
                const offered = await button(page).count();
                const mark = log.length;
                await button(page).click();
                await quiet();
                const after = await settle(page, projectedA);
                const asked = count(log, mark);
                const shown = { before, offered, after, asked, buttonAfter: await button(page).count(), snackbar: await snackText(page), errors };
                report.crossPhase.visitor = shown;
                check('Show Projected across phases (visitor): "Project from pools" offered while Feeder Pools isn\'t loaded; a click loads its seeds, phase and pools in 3 requests and fills the seeds',
                    JSON.stringify(before) === JSON.stringify(plain) && offered === 1 && JSON.stringify(after) === JSON.stringify(projectedA)
                    && asked.total === 3 && asked.progressions === 1 && asked.phase === 1 && asked.poolSlices === 1 && shown.buttonAfter === 0 && !errors.length, shown);
            } catch (e) {
                check('Show Projected across phases (visitor)', false, { crashed: String(e.message).slice(0, 300), errors });
            }
            await context.close();
        }

        // A busy answer stops it at once with the app's busy message, without waiting it out and asking again
        {
            const { context, page, log, quiet } = await openPage(browser, withCrossPhase(q => kindOf(q) === 'progressions' ? busy() : null), {}, { loggedIn: false, backgroundRespond: busy });
            try {
                await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
                await page.goto(appUrl + eventPath + '/1017');
                await quiet();
                const mark = log.length;
                await button(page).click();
                await quiet();
                await page.waitForTimeout(500);
                const shown = { asked: count(log, mark), snackbar: await snackText(page), sets: await top4(page), button: await button(page).count() };
                report.crossPhase.busy = shown;
                check('"Project from pools" on a busy answer: stops after that one request with the busy message, the seeds stay empty, and the button stays',
                    shown.asked.total === 1 && shown.snackbar.includes('BracketGG is busy') && JSON.stringify(shown.sets) === JSON.stringify(plain) && shown.button === 1, shown);
            } catch (e) {
                check('"Project from pools" on a busy answer', false, String(e.message).slice(0, 300));
            }
            await context.close();
        }

        // The limit: a pool start.gg says has 10000 sets would take about 100 requests; it stops at 60
        {
            const huge = q => {
                if (kindOf(q) !== 'phase' || phaseAsked(q) !== 1016) return null;
                const body = answer(q);
                body.data.phase.phaseGroups.nodes[1].sets.pageInfo.total = 10000;
                return { body };
            };
            const { context, page, log, quiet } = await openPage(browser, withCrossPhase(huge), {}, { loggedIn: false, backgroundRespond: busy });
            try {
                await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
                await page.goto(appUrl + eventPath + '/1017');
                await quiet();
                const mark = log.length;
                await button(page).click();
                await quiet(2000, 180000);
                const shown = { asked: count(log, mark), snackbar: await snackText(page), button: await button(page).count() };
                report.crossPhase.limit = shown;
                check('"Project from pools" sends at most 60 requests a click, then says it stopped',
                    shown.asked.total <= 60 && shown.asked.total >= 50 && shown.snackbar.includes('Stopped after 60 requests'), shown);
            } catch (e) {
                check('"Project from pools" request limit', false, String(e.message).slice(0, 300));
            }
            await context.close();
        }
    }

    // 10. Phone: the player search opens from the header's icon and takes the whole screen above the
    //     keyboard. Picking a player closes the keyboard, scrolls the bracket to their set, and docks the
    //     tracker to the bottom of the screen.
    report.phoneSearch = {};
    const safari2 = await webkit.launch();
    try {
        for (const [name, engine, device] of [['Pixel 7', browser, devices['Pixel 7']], ['iPhone 13', safari2, devices['iPhone 13']]]) {
            const { context, page, quiet } = await openPage(engine, () => null, device);
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            try {
                await page.goto(appUrl + eventPath + '/1004');
                await quiet();
                await page.waitForTimeout(1000);
                // The entrant whose first slot is farthest from the starting view
                const target = await page.evaluate(() => {
                    const seen = new Set();
                    let best = null;
                    for (const slot of document.querySelectorAll('[entrantid]')) {
                        const id = slot.getAttribute('entrantid');
                        if (!id || seen.has(id)) continue;
                        seen.add(id);
                        const r = slot.getBoundingClientRect();
                        const tag = slot.querySelector('.set-tag')?.textContent.replace(/\u200e/g, '').trim();
                        if (tag && (!best || r.top + r.left > best.far)) best = { id, tag, far: r.top + r.left };
                    }
                    return best;
                });
                // Whether a set is whole inside the bracket's view, above the tracker when there is one
                const inView = selector => page.evaluate(selector => {
                    const box = document.querySelector('mat-sidenav-content').getBoundingClientRect();
                    const r = document.querySelector(selector)?.getBoundingClientRect();
                    const bottom = document.querySelector('.player-tracker')?.getBoundingClientRect().top ?? box.bottom;
                    return !!r && r.top >= box.top && r.bottom <= bottom && r.left >= box.left && r.right <= box.right;
                }, selector);
                const before = await inView(`.set:has([entrantid="${target.id}"])`);
                // iOS zooms in on a tapped text box under 16px unless the viewport has maximum-scale=1
                const viewport = await page.evaluate(() => document.querySelector('meta[name=viewport]').content);
                const size = page.viewportSize();
                const inPage = await page.locator('.find-player').isVisible();
                await page.locator('.header-find').tap();
                await page.locator('.ps-input').waitFor({ state: 'visible', timeout: 5000 });
                const focused = await page.evaluate(() => document.activeElement?.matches('.ps-input'));
                await page.setViewportSize({ width: size.width, height: Math.round(size.height * 0.55) }); // keyboard opens
                await page.locator('.ps-input').fill(target.tag);
                await page.waitForTimeout(400);
                // The search fills what the keyboard leaves of the screen
                const full = await page.evaluate(() => {
                    const r = document.querySelector('.cdk-overlay-pane.player-search-panel').getBoundingClientRect();
                    return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), screen: [window.innerWidth, Math.round(window.visualViewport?.height ?? window.innerHeight)],
                        fontSize: parseFloat(getComputedStyle(document.querySelector('.ps-input')).fontSize), back: !!document.querySelector('.ps-back'), scope: document.querySelector('.ps-scope')?.textContent.trim() };
                });
                await page.screenshot({ path: `e2e-out/phone-search-open-${name.replace(/ /g, '-')}.png` }).catch(() => { });
                await page.locator(`.ps-row[data-player-id="${target.id}"]`).tap();
                await page.waitForTimeout(100);
                // The keyboard stays open while a text box has focus
                const keyboardClosed = await page.evaluate(() => !document.activeElement?.matches('input')) && await page.locator('.ps-input').count() === 0;
                await page.setViewportSize(size); // keyboard closes
                await page.waitForTimeout(2000);
                const after = await inView('.set-focused');
                const focusedSet = await page.locator('.set-focused').innerText().catch(() => '');
                const tracker = await page.evaluate(() => {
                    const r = document.querySelector('.player-tracker')?.getBoundingClientRect();
                    return r ? { left: Math.round(r.left), width: Math.round(r.width), bottom: Math.round(r.bottom), screen: [window.innerWidth, window.innerHeight],
                        name: document.querySelector('.pt-who b')?.textContent.trim(), headerOn: !!document.querySelector('.header-find-on') } : null;
                });
                report.phoneSearch[name] = { target: target.tag, before, inPage, focused, full, keyboardClosed, after, tracker, viewport, errors };
                check(`${name}: the search opens from the header's icon, focused, and fills the screen above the keyboard`,
                    !inPage && focused && full.left === 0 && full.top === 0 && full.width === full.screen[0] && Math.abs(full.height - full.screen[1]) <= 1 && full.fontSize >= 16 && full.back && full.scope === 'Later Phase' && !errors.length, report.phoneSearch[name]);
                check(`${name}: picking a player closes the keyboard and scrolls to their set`, !before && keyboardClosed && after && focusedSet.includes(target.tag) && !errors.length, report.phoneSearch[name]);
                check(`${name}: the tracker is a bar across the bottom of the screen, naming the player`,
                    !!tracker && tracker.left === 0 && tracker.width === tracker.screen[0] && Math.abs(tracker.bottom - tracker.screen[1]) <= 1 && String(tracker.name).endsWith(target.tag) && tracker.headerOn, tracker);
                check(`${name}: maximum-scale=1 on iOS only, so tapping a text box doesn't zoom and Android keeps pinch zoom`, viewport.includes('maximum-scale=1') === (name === 'iPhone 13'), viewport);
                await page.screenshot({ path: `e2e-out/phone-search-${name.replace(/ /g, '-')}.png` }).catch(() => { });

                // A tap on the bracket's background, away from every set and the tracker, stops tracking the player
                const highlighted = () => page.locator('.slot-hover, .slot-hover-rounded-corners').count();
                const highlightedBefore = await highlighted();
                const spot = await page.evaluate(() => {
                    const box = document.querySelector('mat-sidenav-content').getBoundingClientRect();
                    for (let y = box.top + box.height * 0.3; y < box.bottom - 10; y += 10) {
                        for (let x = box.left + 5; x < box.right - 5; x += 10) {
                            const hit = document.elementFromPoint(x, y);
                            if (hit && hit.closest('app-event') && !hit.closest('.set, .progression-tags, .player-tracker, button, input, a, mat-checkbox')) return { x, y };
                        }
                    }
                    return null;
                });
                if (spot) await page.touchscreen.tap(spot.x, spot.y);
                await page.waitForTimeout(400);
                const highlightedAfter = await highlighted();
                report.phoneSearch[name].backgroundTap = { highlightedBefore, spot, highlightedAfter, tracker: await page.locator('.player-tracker').count(), dialogs: await page.locator('mat-dialog-container').count() };
                check(`${name}: tapping the background takes the highlight off a player and closes the tracker`,
                    highlightedBefore > 0 && !!spot && highlightedAfter === 0 && report.phoneSearch[name].backgroundTap.tracker === 0 && !errors.length, report.phoneSearch[name].backgroundTap);
            } catch (e) {
                report.phoneSearch[name] = { ...report.phoneSearch[name], crashed: String(e.message).slice(0, 300), errors };
                check(`${name}: the player search on a phone`, false, report.phoneSearch[name]);
            }
            await context.close();
        }
    } finally {
        await safari2.close();
    }

    // 10b. The player search on a desktop: the button, "/" and Ctrl+K open it; the list is grouped
    //      "Still in" and "Out"; typing filters and underlines the match; the arrows and Enter pick;
    //      with nobody found it offers the event's other phases. A picked player gets the tracker,
    //      whose arrows step through their sets; its ×, Esc, and a click on the background clear it.
    report.playerSearch = {};
    {
        const { context, page, quiet } = await openPage(browser, () => null, { viewport: { width: 1280, height: 800 } }, { fonts: true });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        const text = selector => page.locator(selector).first().textContent({ timeout: 3000 }).then(t => t.replace(/\s+/g, ' ').trim()).catch(() => null);
        const isOpen = async () => await page.locator('.ps-input').count() === 1;
        // The list as drawn: each group's heading, then "seed | name | status" for each of its rows
        const groups = () => page.evaluate(() => [...document.querySelectorAll('.ps-group')].map(group => ({
            label: group.textContent.replace(/\s+/g, ' ').trim(),
            rows: [...group.nextElementSibling.querySelectorAll('.ps-row')].map(row => ['.ps-seed', '.ps-name', '.ps-status'].map(part => row.querySelector(part).textContent.replace(/\s+/g, ' ').trim()).join(' | ')),
        })));
        const tracker = () => page.evaluate(() => {
            const bar = document.querySelector('.player-tracker');
            if (!bar) return null;
            const of = selector => bar.querySelector(selector)?.textContent.replace(/\s+/g, ' ').trim() ?? null;
            const box = document.querySelector('mat-sidenav-content').getBoundingClientRect();
            const set = document.querySelector('.set-focused');
            const r = set?.getBoundingClientRect();
            return {
                name: of('.pt-who b'), status: of('.pt-who small'), round: of('.pt-mid b'), result: of('.pt-mid small'),
                dots: [...bar.querySelectorAll('.pt-dots i')].map(dot => (dot.classList.contains('pt-cur') ? '*' : '') + (dot.classList.contains('pt-w') ? 'W' : dot.classList.contains('pt-l') ? 'L' : '-')).join(' '),
                prev: !bar.querySelector('.pt-prev').disabled, next: !bar.querySelector('.pt-next').disabled,
                set: set?.getAttribute('data-set-id') ?? null, inView: !!r && r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right,
                dimmed: [...document.querySelectorAll('.set')].filter(card => getComputedStyle(card).opacity !== '1').map(card => card.getAttribute('data-set-id')).sort().join(),
                highlighted: document.querySelectorAll('.slot-hover, .slot-hover-rounded-corners').length,
            };
        });
        const settle = () => page.waitForTimeout(700);
        try {
            // Single elimination with the semi-finals played and the final still empty: two players still in, two out
            await page.goto(appUrl + eventPath + '/1007');
            await quiet();
            await page.waitForTimeout(500);
            const button = await text('.find-player');
            await page.locator('.find-player').click();
            await page.waitForTimeout(300);
            const opened = { button, open: await isOpen(), focused: await page.evaluate(() => document.activeElement?.matches('.ps-input')), scope: await text('.ps-scope'),
                backdrop: await page.locator('.player-search-backdrop').count(), hints: await text('.ps-hints') };
            const everyone = await groups();
            await page.screenshot({ path: 'e2e-out/player-search-open.png' }).catch(() => { });
            check('player search: the Find player button opens a search box over the bracket, focused, naming the phase it covers',
                /Find player/.test(button ?? '') && opened.open && opened.focused && opened.scope === 'Single Elim, No 3rd Place' && opened.backdrop === 1 && /Move.*Jump to player.*Close/.test(opened.hints ?? ''), opened);
            check('player search: with nothing typed everyone is listed, those still in first with their next round, then those out with their last, each group in seed order',
                JSON.stringify(everyone) === JSON.stringify([
                    { label: 'Still in · 2', rows: ['1 | Alpha | Final', '2 | Bravo | Final'] },
                    { label: 'Out · 2', rows: ['3 | Charlie | Out, Semi-Final', '4 | Delta | Out, Semi-Final'] },
                ]), everyone);

            await page.locator('.ps-input').fill('AR');
            await page.waitForTimeout(200);
            const filtered = { groups: await groups(), hit: await page.locator('.ps-hit').allTextContents() };
            check('player search: typing filters the list, whatever the case, and marks the part of the name that matches',
                JSON.stringify(filtered.groups) === JSON.stringify([{ label: 'Out · 1', rows: ['3 | Charlie | Out, Semi-Final'] }]) && filtered.hit.join() === 'ar', filtered);

            await page.locator('.ps-input').fill('');
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('ArrowUp');
            const arrowed = await text('.ps-row.active .ps-name');
            await page.keyboard.press('Escape');
            await page.waitForTimeout(300);
            const escaped = !(await isOpen());
            await page.keyboard.press('/');
            await page.waitForTimeout(300);
            const slash = { open: await isOpen(), typed: await page.locator('.ps-input').inputValue().catch(() => null) };
            await page.keyboard.press('Escape');
            await page.waitForTimeout(300);
            await page.keyboard.press('Control+k');
            await page.waitForTimeout(300);
            const controlK = await isOpen();
            report.playerSearch.keys = { arrowed, escaped, slash, controlK };
            check('player search: the arrows move through the list, Esc closes it, and "/" and Ctrl+K open it',
                arrowed === 'Charlie' && escaped && slash.open && slash.typed === '' && controlK, report.playerSearch.keys);

            // Nobody matches: the other phases are offered, and one opens with the search and its text
            await page.locator('.ps-input').fill('zzz');
            await page.waitForTimeout(200);
            const none = { message: await text('.ps-empty b'), phases: (await page.locator('.ps-phase').allTextContents()).map(t => t.trim()), rows: await page.locator('.ps-row').count() };
            await page.screenshot({ path: 'e2e-out/player-search-none.png' }).catch(() => { });
            await page.locator('.ps-phase', { hasText: 'Search Top 4' }).click();
            await quiet();
            await page.waitForTimeout(500);
            const moved = { path: new URL(page.url()).pathname, open: await isOpen(), typed: await page.locator('.ps-input').inputValue().catch(() => null), scope: await text('.ps-scope'), message: await text('.ps-empty b') };
            await page.keyboard.press('Escape');
            report.playerSearch.none = { none, moved };
            check('player search: with nobody found it says so and offers the event\'s other phases',
                none.message === 'No one in Single Elim, No 3rd Place matches "zzz"' && none.rows === 0
                && JSON.stringify(none.phases) === JSON.stringify(Object.values(phaseNames).filter(phase => phase !== 'Single Elim, No 3rd Place').map(phase => `Search ${phase}`)), none);
            check('player search: "Search <phase>" opens that phase with the search open and the text kept',
                moved.path === eventPath + '/1002' && moved.open && moved.typed === 'zzz' && moved.scope === 'Top 4' && moved.message === 'No one in Top 4 matches "zzz"', moved);

            // A finished double elimination pool: its winner and everyone's placements
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            await page.waitForTimeout(500);
            await page.keyboard.press('/');
            await page.waitForTimeout(300);
            const finished = await groups();
            check('player search: in a finished bracket the list has the winner and each player\'s placement',
                JSON.stringify(finished) === JSON.stringify([{ label: 'Finished · 4', rows: ['1 | Alpha | 1st', '2 | Bravo | Out, 2nd', '3 | Charlie | Out, 3rd', '4 | Delta | Out, 4th'] }]), finished);

            // Enter picks the first match: the tracker comes up on their last set, their sets stay lit and the others dim
            await page.locator('.ps-input').fill('brav');
            await page.keyboard.press('Enter');
            await settle();
            const picked = { open: await isOpen(), ...(await tracker()) };
            await page.screenshot({ path: 'e2e-out/player-tracker.png' }).catch(() => { });
            check('player search: Enter picks the first match, which closes the search and shows the tracker with the player\'s seed and standing',
                !picked.open && picked.name === 'Bravo' && picked.status === 'Seed 2 · Out, 2nd', picked);
            check('tracker: it starts on the player\'s latest set, outlined and in view, with their rows lit and the sets they are not in dimmed',
                picked.round === 'Grand Final' && picked.result === 'Lost 1-3 vs Alpha' && picked.set === '106' && picked.inView && picked.dimmed === '101,104' && picked.highlighted > 0
                && picked.dots === 'W L W *L' && picked.prev && !picked.next, picked);

            // The arrows, on screen and on the keyboard, step through the player's sets in the order they played them
            const steps = [];
            const step = async act => { await act(); await settle(); const now = await tracker(); steps.push(`${now.set}: ${now.round}, ${now.result} (${now.dots})${now.inView ? '' : ' out of view'}`); return now; };
            await step(() => page.locator('.pt-prev').click());
            await step(() => page.keyboard.press('ArrowLeft'));
            const firstStep = await step(() => page.locator('.pt-prev').click());
            await step(() => page.keyboard.press('ArrowRight'));
            await step(() => page.locator('.pt-next').click());
            report.playerSearch.steps = steps;
            check('tracker: the arrows step through the player\'s sets round by round, scrolling to each and saying how it went',
                JSON.stringify(steps) === JSON.stringify([
                    '105: Losers Final, Won 2-1 vs Charlie (W L *W L)',
                    '103: Winners Final, Lost 0-2 vs Alpha (W *L W L)',
                    '102: Winners Semi-Final, Won 2-1 vs Charlie (*W L W L)',
                    '103: Winners Final, Lost 0-2 vs Alpha (W *L W L)',
                    '105: Losers Final, Won 2-1 vs Charlie (W L *W L)',
                ]) && !firstStep.prev && firstStep.next && firstStep.highlighted > 0, steps);

            // The mouse passing over another player doesn't move the highlight, and a set still opens its dialog
            await page.locator('.set[data-set-id="101"] #names .set-row').first().hover();
            await page.waitForTimeout(200);
            const hovered = await page.locator('.slot-hover, .slot-hover-rounded-corners').evaluateAll(rows => [...new Set(rows.map(row => row.closest('.set').getAttribute('data-set-id')))].sort().join());

            // Cleared by the ×, by Esc, and by a click on the bracket's background, but not by dragging the bracket
            const cleared = {};
            // The pointer rests on the header meanwhile, where it can't hover a player
            const gone = async () => { await page.mouse.move(640, 20); await page.waitForTimeout(300); const now = await tracker(); return !now && await page.locator('.slot-hover, .slot-hover-rounded-corners').count() === 0 && await page.locator('.set-focused').count() === 0; };
            const pick = async name => { await page.keyboard.press('/'); await page.locator('.ps-input').fill(name); await page.keyboard.press('Enter'); await settle(); return (await tracker())?.name; };
            await page.locator('.pt-close').click();
            cleared.close = await gone();
            cleared.again = await pick('alpha');
            await page.keyboard.press('Escape');
            cleared.escape = await gone();
            cleared.third = await pick('delta');
            const findSpot = () => page.evaluate(() => {
                const box = document.querySelector('mat-sidenav-content').getBoundingClientRect();
                for (let y = box.top + box.height * 0.3; y < box.bottom - 120; y += 10) {
                    for (let x = box.left + 30; x < box.right - 30; x += 10) {
                        const hit = document.elementFromPoint(x, y);
                        if (hit && hit.closest('app-event') && !hit.closest('.set, .progression-tags, .player-tracker, button, input, a, mat-checkbox')) return { x, y };
                    }
                }
                return null;
            });
            let spot = await findSpot();
            if (spot) {
                await page.mouse.move(spot.x, spot.y);
                await page.mouse.down();
                await page.mouse.move(spot.x + 60, spot.y + 20, { steps: 4 });
                await page.mouse.up();
                await page.waitForTimeout(300);
                cleared.afterDrag = (await tracker())?.name ?? null;
                // The drag may have moved the bracket under the pointer
                spot = await findSpot();
                if (spot) await page.mouse.click(spot.x, spot.y);
                cleared.click = await gone();
            }
            report.playerSearch.cleared = { hovered, spot, ...cleared };
            check('tracker: the highlight stays on the tracked player while the mouse is over someone else',
                hovered === '102,103,105,106', hovered);
            check('tracker: the ×, Esc, and a click on the bracket\'s background each clear it, and dragging the bracket does not',
                cleared.close && cleared.again === 'Alpha' && cleared.escape && cleared.third === 'Delta' && !!spot && cleared.afterDrag === 'Delta' && cleared.click && !errors.length, report.playerSearch.cleared);

            // A phase whose players go on to later phases (Progress Pools): those start.gg has placed there have advanced
            await page.goto(appUrl + eventPath + '/1010');
            await quiet();
            await page.waitForTimeout(800);
            await page.locator('.find-player').click();
            await page.waitForTimeout(300);
            const progressing = await groups();
            await page.keyboard.press('Escape');
            report.playerSearch.progressing = progressing;
            check('player search: players start.gg has placed in a later phase are still in, as advanced to it',
                progressing.length === 1 && /^Still in · 4$/.test(progressing[0].label) && progressing[0].rows.every(row => /\| Advanced to (Three Pools|Top 4)$/.test(row)), progressing);
            report.playerSearch.errors = errors;
            check('player search: no page errors', !errors.length, errors);
        } catch (e) {
            report.playerSearch.crashed = String(e.message).slice(0, 300);
            report.playerSearch.errors = errors;
            check('the player search and the tracker on a desktop', false, report.playerSearch);
        }
        await context.close();
    }

    // 11. Doubles: start.gg refuses pages that pass the 1000-object cap. Here a set costs 50 objects and
    //     the refusal gives the count, so one retry fits; player refusals give no count (more than 50),
    //     so those pages halve, starting from the number of players
    {
        const normal = await openPage(browser);
        await normal.page.goto(appUrl + eventPath + '/1001');
        await normal.quiet();
        await normal.page.waitForTimeout(1000);
        const want = (await tags(normal.page)).length;
        await normal.context.close();

        const tooBig = actual => ({ status: 200, body: { success: false, errors: [{ message: `Your query complexity is too high. A maximum of 1000 objects may be returned by each request.${actual ? ` (actual: ${actual})` : ''}` }] } });
        const perPage = q => Number(q.match(/perPage: (\d+)/)?.[1] ?? 0);
        const { context, page, log, quiet } = await openPage(browser, q =>
            kindOf(q) === 'sets' && perPage(q) * 50 > 1000 ? tooBig(perPage(q) * 50)
                : (kindOf(q) === 'entrants' || kindOf(q) === 'seeds') && perPage(q) > 50 ? tooBig(null) : null);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        await page.waitForTimeout(1000);
        const got = (await tags(page)).length;
        const text = await snackText(page);
        const seedPages = log.filter(r => r.kind === 'seeds').map(r => perPage(r.query));
        report.doublesComplexity = { want, got, snackbar: text, requests: count(log), seedPages, errors };
        // A refused page of 300 halves from the phase's 4 players, so one refusal, then pages that fit
        check('doubles: a refused players page halves from the players there are, and the pictures still show', seedPages[0] > 50 && seedPages.slice(1).length >= 1 && seedPages.slice(1).every(n => n <= 50)
            && (await page.locator('#entrant-images img').count()) === 4, report.doublesComplexity);
        check('doubles: oversized pages are retried smaller (sets in one retry) and the bracket draws',
            want > 0 && got === want && report.doublesComplexity.requests.sets === 2 && !text.includes('complexity') && !errors.length, report.doublesComplexity);
        await context.close();
    }

    // 12. The back-to-top button: hidden at the top, shows at the bottom right after scrolling, takes you back
    report.backToTop = {};
    const safari3 = await webkit.launch();
    try {
        for (const [name, engine, device] of [['Desktop', browser, {}], ['Pixel 7', browser, devices['Pixel 7']], ['iPhone 13', safari3, devices['iPhone 13']]]) {
            const { context, page, quiet } = await openPage(engine, () => null, device);
            try {
                await page.goto(appUrl + eventPath + '/1004');
                await quiet();
                await page.waitForTimeout(1000);
                const button = page.locator('.scroll-to-top-button');
                const hiddenAtTop = !(await button.isVisible());
                await page.evaluate(() => document.querySelector('mat-sidenav-content').scrollTo(0, 600));
                await page.waitForTimeout(500);
                const shownAfterScroll = await button.isVisible();
                const box = await button.boundingBox();
                const view = page.viewportSize();
                const bottomRight = !!box && box.x > view.width / 2 && box.y > view.height / 2;
                if (shownAfterScroll) await button.click();
                await page.waitForTimeout(1500);
                const backAtTop = await page.evaluate(() => document.querySelector('mat-sidenav-content').scrollTop === 0);
                const hiddenAgain = !(await button.isVisible());
                report.backToTop[name] = { hiddenAtTop, shownAfterScroll, bottomRight, backAtTop, hiddenAgain };
                check(`${name}: back-to-top button shows after scrolling, sits bottom right, and goes back`, hiddenAtTop && shownAfterScroll && bottomRight && backAtTop && hiddenAgain, report.backToTop[name]);
            } catch (e) {
                report.backToTop[name] = { crashed: String(e.message).slice(0, 300) };
                check(`${name}: back-to-top button shows after scrolling, sits bottom right, and goes back`, false, report.backToTop[name]);
            }
            await context.close();
        }

        // 12b. iPhone: a portrait profile picture in the set dialog stays inside its circle (Safari let a
        //      percentage-height picture in a grid grow past it, 2026-11-15)
        {
            const { context, page, quiet } = await openPage(safari3, () => null, devices['iPhone 13']);
            try {
                await page.goto(appUrl + eventPath + '/1001');
                await quiet();
                await page.locator('.set', { hasText: 'Bravo' }).filter({ hasText: 'Charlie' }).first().click();
                await page.waitForSelector('.player .avatar img', { timeout: 5000 });
                await page.waitForTimeout(500);
                const boxes = await page.locator('.player .avatar img').evaluateAll(images => images.map(img => {
                    const a = img.parentElement.getBoundingClientRect(), b = img.getBoundingClientRect();
                    return { avatar: [a.width, a.height].map(Math.round), picture: [b.width, b.height].map(Math.round), offset: [b.x - a.x, b.y - a.y].map(Math.round) };
                }));
                report.dialogAvatarSafari = boxes;
                check('iPhone 13: a portrait picture in the set dialog fills its circle and no more', boxes.length > 0
                    && boxes.every(b => b.avatar[0] === b.picture[0] && b.avatar[1] === b.picture[1] && !b.offset[0] && !b.offset[1]), boxes);
            } catch (e) {
                check('iPhone 13: a portrait picture in the set dialog fills its circle and no more', false, { crashed: String(e.message).slice(0, 300) });
            }
            await context.close();
        }
    } finally {
        await safari3.close();
    }

    // 13. Character picks: matched to sides by entrant, two per side in doubles, and missing ones skipped
    {
        // Each team (entrant) has two players. Picks come shuffled; set 101 has a game where only the
        // bottom side reported, and one pick with no character.
        const icon = (entrantId, n) => ({ images: [{ type: 'stockIcon', url: `https://icons.test/${entrantId}-${n}.png` }] });
        const withGames = body => {
            for (const set of body.data.phaseGroup.sets.nodes) {
                const [a, b] = set.slots.map(slot => slot.entrant.id);
                const pick = (id, n) => ({ entrant: { id }, character: icon(id, n) });
                set.games = [{ winnerId: set.winnerId, stage: { name: 'Stage' }, selections: [pick(b, 1), pick(a, 1), pick(b, 2), pick(a, 2)] }];
                if (set.id === 101) set.games.push({ winnerId: b, stage: null, selections: [pick(b, 1), { entrant: { id: b }, character: null }] });
            }
            return body;
        };
        const { context, page, quiet } = await openPage(browser, q =>
            kindOf(q) === 'sets' && q.includes('phaseGroup(id: 2001)') ? { body: withGames(answer(q)) } : null);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.route('https://icons.test/**', route => route.fulfill({ status: 404 }));
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        await page.waitForTimeout(1000);
        // In the bracket: each slot's icon belongs to that slot's entrant
        const bracket = await page.locator('.set').evaluateAll(sets => sets.map(set => ({
            ids: [...set.querySelectorAll('[entrantid]')].map(slot => slot.getAttribute('entrantid')),
            icons: [...set.querySelectorAll('#char-images .set-row')].map(row => [...row.querySelectorAll('img')].map(img => img.getAttribute('src'))),
        })));
        // Both of a team's picks, in start.gg's order
        const bracketOk = bracket.length > 0 && bracket.every(set => set.icons.length === 2
            && set.icons.every((side, k) => side.length === 2 && side.every((src, n) => src.includes(`/${set.ids[k]}-${n + 1}.`))));
        // In the popup for set 101 (Alpha vs Delta): two icons per side in game 1, only Delta's in game 2
        await page.locator('.set', { hasText: 'Delta' }).filter({ hasText: 'Alpha' }).first().click();
        await page.waitForTimeout(800);
        const games = await page.locator('mat-dialog-container .game').evaluateAll(games => games.map(game =>
            [...game.querySelectorAll('.side')].map(side => [...side.querySelectorAll('.char img')].map(img => img.getAttribute('src').match(/\/(\d+)-/)[1]))));
        report.characterPicks = { bracket: bracket.slice(0, 3), games, errors };
        const popupOk = JSON.stringify(games) === JSON.stringify([[['1', '1'], ['4', '4']], [[], ['4']]]);
        check('character picks: each side shows its own picks, doubles shows both, missing ones skipped', bracketOk && popupOk && !errors.length, report.characterPicks);
        await page.screenshot({ path: 'e2e-out/character-picks.png' }).catch(() => { });
        await context.close();
    }

    // 13b. Several characters on a set's card. A side that used more than one character in the set (a
    //      switch, a doubles team, or both) shows them small on a diagonal inside the same 28px column,
    //      with a count past two; a side with one character keeps its 18px icon where it was; and no
    //      card or tag column changes width.
    {
        const character = name => ({ name, images: [{ type: 'stockIcon', url: `https://icons.test/${name.replace(/ /g, '')}.svg` }] });
        const pick = (entrantId, name) => ({ entrant: { id: entrantId }, character: character(name) });
        // A game from each side's characters: [top side's, bottom side's], listed bottom side first
        const game = (set, top, bottom) => {
            const [a, b] = set.slots.map(slot => slot.entrant.id);
            return { winnerId: set.winnerId, stage: { name: 'Battlefield' }, selections: [...bottom.map(name => pick(b, name)), ...top.map(name => pick(a, name))] };
        };
        const gamesOf = {
            // Singles, a switch: Alpha's two characters tie at two games, and the earlier one is the lineup
            106: [[['Fox'], ['Sheik']], [['Fox'], ['Sheik']], [['Falco'], ['Sheik']], [['Falco'], ['Sheik']]],
            // Doubles: Alpha's team both play Fox; Bravo's played Fox and Jigglypuff once, then Peach and Jigglypuff twice
            103: [[['Fox', 'Fox'], ['Fox', 'Jigglypuff']], [['Fox', 'Fox'], ['Peach', 'Jigglypuff']], [['Fox', 'Fox'], ['Peach', 'Jigglypuff']]],
            // Singles, three characters: Delta played Peach twice, then Fox, then Marth
            101: [[['Captain Falcon'], ['Peach']], [['Captain Falcon'], ['Peach']], [['Captain Falcon'], ['Fox']], [['Captain Falcon'], ['Marth']]],
            // Doubles, both players switched: Charlie's team, with Sheik in two games and Jigglypuff in one
            105: [[['Falco', 'Fox'], ['Fox', 'Donkey Kong']], [['Falco', 'Fox'], ['Sheik', 'Donkey Kong']], [['Falco', 'Fox'], ['Sheik', 'Jigglypuff']]],
            // Plain singles
            102: [[['Falco'], ['Marth']], [['Falco'], ['Marth']], [['Falco'], ['Marth']]],
            // Delta reported no character in game 1
            104: [[[], ['Fox']], [['Marth'], ['Fox']]],
        };
        const withGames = body => {
            for (const set of body.data.phaseGroup.sets.nodes) set.games = gamesOf[set.id].map(([top, bottom]) => game(set, top, bottom));
            return body;
        };
        const respond = q => kindOf(q) === 'sets' && q.includes('phaseGroup(id: 2001)') ? { body: withGames(answer(q)) } : null;
        const hue = name => [...name].reduce((sum, letter) => sum + letter.charCodeAt(0) * 37, 0) % 360;
        const icons = page => page.route('https://icons.test/**', route => {
            const name = route.request().url().match(/([^/]+)\.svg/)[1];
            return route.fulfill({ status: 200, contentType: 'image/svg+xml',
                body: `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15" fill="hsl(${hue(name)} 65% 55%)"/><text x="16" y="22" font-size="18" font-family="sans-serif" text-anchor="middle" fill="#000">${name[0]}</text></svg>` });
        });
        // Each card: its width, its columns' widths, and each side's icons with their boxes [left, top,
        // width, height] measured from the corner of the side's row in the character column
        const measure = page => page.locator('.set').evaluateAll(sets => Object.fromEntries(sets.map(set => {
            const round = n => Math.round(n * 100) / 100;
            const width = selector => round(set.querySelector(selector)?.getBoundingClientRect().width ?? -1);
            const column = set.querySelector('#char-images');
            const sides = [...column.querySelectorAll('.set-row')].map(row => {
                const corner = row.getBoundingClientRect();
                const inside = el => { const box = el.getBoundingClientRect(); return box.left >= corner.left - 0.01 && box.right <= corner.right + 0.01 && box.top >= corner.top - 0.01 && box.bottom <= corner.bottom + 0.01; };
                const more = row.querySelector('.set-chars-more');
                return {
                    icons: [...row.querySelectorAll('img')].map(img => {
                        const box = img.getBoundingClientRect();
                        return { place: img.className.match(/set-char-([\w-]+)/)?.[1] ?? (img.classList.contains('set-image') ? 'solo' : '?'), name: img.alt, title: img.title,
                            box: [box.left - corner.left, box.top - corner.top, box.width, box.height].map(round), inside: inside(img) };
                    }),
                    more: more ? { text: more.textContent.trim(), title: more.title, inside: inside(more), color: getComputedStyle(more).color } : null,
                    row: round(corner.width),
                };
            });
            return [set.getAttribute('data-set-id'), { card: round(set.getBoundingClientRect().width), names: width('#names'), characters: width('#char-images'),
                tagColor: getComputedStyle(set.querySelector('.set-tag')).color, sides }];
        })));
        const places = side => side.icons.map(icon => `${icon.place} ${icon.name} [${icon.box.join(', ')}] ${icon.title}`).join(' | ') + (side.more ? ` | ${side.more.text} ${side.more.title}` : '');
        const boxes = { solo: '[5, 4, 18, 18]', 'pair-1': '[2, 1, 14, 14]', 'pair-2': '[12, 11, 14, 14]', main: '[2, 2, 16, 16]', sub: '[15, 12, 12, 12]' };
        const settled = page => page.waitForFunction(() => [...document.querySelectorAll('#char-images img')].every(image => image.complete), null, { timeout: 5000 }).catch(() => { });
        report.setCharacters = {};
        try {
            const { context, page, quiet } = await openPage(browser, respond, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }, { fonts: true });
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            await icons(page);
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            await settled(page);
            const cards = await measure(page);
            const drawn = Object.fromEntries(Object.entries(cards).map(([id, card]) => [id, card.sides.map(places)]));
            report.setCharacters.dark = { cards, drawn, errors };
            await page.screenshot({ path: 'e2e-out/set-characters-dark.png' }).catch(() => { });

            check('set characters: a side that switched shows its character and, smaller, the switch on a diagonal; the other side is unchanged',
                JSON.stringify(drawn['106']) === JSON.stringify([`main Fox ${boxes.main} Fox, games 1-2 | sub Falco ${boxes.sub} Falco, games 3-4`, `solo Sheik ${boxes.solo} Sheik, games 1-4`]), drawn['106']);
            check('set characters: a doubles side shows both of its characters, and a character from another game as a count',
                JSON.stringify(drawn['103']) === JSON.stringify([`pair-1 Fox ${boxes['pair-1']} Fox, games 1-3 | pair-2 Fox ${boxes['pair-2']} Fox, games 1-3`,
                    `pair-1 Peach ${boxes['pair-1']} Peach, games 2-3 | pair-2 Jigglypuff ${boxes['pair-2']} Jigglypuff, games 1-3 | +1 Fox, game 1`]), drawn['103']);
            check('set characters: a third character in singles is a count beside the first switch',
                JSON.stringify(drawn['101']) === JSON.stringify([`solo Captain Falcon ${boxes.solo} Captain Falcon, games 1-4`,
                    `main Peach ${boxes.main} Peach, games 1-2 | sub Fox ${boxes.sub} Fox, game 3 | +1 Marth, game 4`]), drawn['101']);
            check('set characters: a team whose players both switched shows its lineup and counts the switches, most played first',
                JSON.stringify(drawn['105']) === JSON.stringify([`pair-1 Falco ${boxes['pair-1']} Falco, games 1-3 | pair-2 Fox ${boxes['pair-2']} Fox, games 1-3`,
                    `pair-1 Fox ${boxes['pair-1']} Fox, game 1 | pair-2 Donkey Kong ${boxes['pair-2']} Donkey Kong, games 1-2 | +2 Sheik, games 2-3; Jigglypuff, game 3`]), drawn['105']);
            check('set characters: a side with one character keeps one 18px icon in the same place, also when game 1 has no pick',
                JSON.stringify(drawn['102']) === JSON.stringify([`solo Falco ${boxes.solo} Falco, games 1-3`, `solo Marth ${boxes.solo} Marth, games 1-3`])
                && JSON.stringify(drawn['104']) === JSON.stringify([`solo Marth ${boxes.solo} Marth, game 2`, `solo Fox ${boxes.solo} Fox, games 1-2`]), { 102: drawn['102'], 104: drawn['104'] });
            const all = Object.values(cards);
            const widths = all.map(card => [card.card, card.names, card.characters].join(' '));
            check('set characters: every card stays 204px wide with a 108px tag column and a 28px character column, and every icon and count is inside its row of that column',
                all.length === 6 && widths.every(w => w === '204 108 28')
                && all.every(card => card.sides.every(side => side.row === 28 && side.icons.every(icon => icon.inside) && (!side.more || side.more.inside))) && !errors.length, { widths, errors });
            await context.close();

            // The light theme and a phone: the same places, and the count in the color of the tags
            const light = await openPage(browser, respond, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }, { fonts: true });
            await light.page.addInitScript(() => localStorage.setItem('bgg-theme', 'light'));
            await icons(light.page);
            await light.page.goto(appUrl + eventPath + '/1001');
            await light.quiet();
            await settled(light.page);
            const lightCards = await measure(light.page);
            await light.page.screenshot({ path: 'e2e-out/set-characters-light.png' }).catch(() => { });
            await light.context.close();
            const phone = await openPage(browser, respond, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }, { fonts: true });
            await icons(phone.page);
            await phone.page.goto(appUrl + eventPath + '/1001');
            await phone.quiet();
            await settled(phone.page);
            const phoneCards = await measure(phone.page);
            await phone.page.screenshot({ path: 'e2e-out/set-characters-phone.png' }).catch(() => { });
            await phone.context.close();
            const drawnIn = measured => JSON.stringify(Object.fromEntries(Object.entries(measured).map(([id, card]) => [id, card.sides.map(places)])));
            const counts = measured => Object.values(measured).flatMap(card => card.sides.filter(side => side.more).map(side => side.more.color === card.tagColor));
            report.setCharacters.light = { tagColor: Object.values(lightCards)[0]?.tagColor, counts: counts(lightCards) };
            report.setCharacters.phone = { same: drawnIn(phoneCards) === JSON.stringify(drawn) };
            check('set characters: the light theme and a phone draw the same icons in the same places, and the count takes the tags\' color in both themes',
                drawnIn(lightCards) === JSON.stringify(drawn) && drawnIn(phoneCards) === JSON.stringify(drawn)
                && counts(cards).length === 3 && counts(cards).every(Boolean) && counts(lightCards).length === 3 && counts(lightCards).every(Boolean)
                && Object.values(lightCards)[0].tagColor !== all[0].tagColor, report.setCharacters);
        } catch (e) {
            report.setCharacters.crashed = String(e.message).slice(0, 300);
            check('set characters on the bracket\'s cards', false, report.setCharacters);
        }
    }

    // 13c. A team's pictures on a set's card: its first two players in the order of its name, 15px each
    //      on a diagonal inside the same 28px column, a player without a picture as their initial on
    //      their own color. A single player keeps the one 18px picture, and no column changes width.
    {
        const picture = color => ({ images: [{ url: svg(40, 40, color), type: 'profile', width: 40, height: 40 }] });
        // start.gg lists Alpha's team in reverse, and Alpha has no picture. Bravo's team is in order,
        // both with pictures (Bravo's is a portrait). Charlie's has three players, listed in reverse,
        // none with a picture. Delta plays alone.
        const teams = {
            1: { name: 'Alpha / Echo', participants: [{ gamerTag: 'Echo', user: picture('#36c') }, { gamerTag: 'Alpha', user: null }] },
            2: { name: 'Bravo / Foxtrot', participants: [{ gamerTag: 'Bravo', user: { images: bravoImages } }, { gamerTag: 'Foxtrot', user: picture('#c63') }] },
            3: { name: 'Charlie / Golf / Hotel', participants: [{ gamerTag: 'Hotel', user: null }, { gamerTag: 'Golf', user: { images: [] } }, { gamerTag: 'Charlie', user: null }] },
        };
        const respond = q => {
            if (kindOf(q) === 'seeds') {
                const body = answer(q);
                for (const { entrant } of body.data.phase.seeds.nodes) {
                    if (teams[entrant.id]) entrant.participants = teams[entrant.id].participants.map(p => ({ gamerTag: p.gamerTag, user: userAsQueried(structuredClone(p.user), q) }));
                }
                return { body };
            }
            if (kindOf(q) === 'sets' && q.includes('phaseGroup(id: 2001)')) {
                const body = answer(q);
                for (const set of body.data.phaseGroup.sets.nodes) for (const slot of set.slots) if (teams[slot.entrant?.id]) slot.entrant.name = teams[slot.entrant.id].name;
                return { body };
            }
            return null;
        };
        // Each card: its width, its columns' widths, and what each side's picture column holds, with
        // boxes [left, top, width, height] measured from the corner of the side's row in that column
        const measure = page => page.locator('.set').evaluateAll(sets => Object.fromEntries(sets.map(set => {
            const round = n => Math.round(n * 100) / 100;
            const width = selector => round(set.querySelector(selector)?.getBoundingClientRect().width ?? -1);
            const names = [...set.querySelectorAll('#names .set-row')];
            const sides = [...set.querySelectorAll('#entrant-images .set-row')].map((row, k) => {
                const corner = row.getBoundingClientRect();
                return {
                    name: names[k].querySelector('.set-tag').textContent.trim(), row: round(corner.width), nameRow: round(names[k].getBoundingClientRect().width),
                    // How far into its row the name starts, and how wide the name's box is with its padding
                    nameLeft: round(names[k].querySelector('.set-tag').getBoundingClientRect().left - names[k].getBoundingClientRect().left),
                    nameBox: round(names[k].querySelector('.set-name').getBoundingClientRect().width),
                    pictures: [...row.querySelectorAll('.entrant-image')].map(el => {
                        const box = el.getBoundingClientRect();
                        const image = el.querySelector('img');
                        const initial = el.querySelector('.entrant-set-image-default');
                        return {
                            team: el.classList.contains('set-picture'), title: el.getAttribute('title') ?? '',
                            shows: image ? `picture ${image.getAttribute('src').match(/%23(\w+)/)?.[1] ?? '?'}${image.classList.contains('portrait') ? ' portrait' : ''}` : `initial ${initial?.textContent.trim()}`,
                            color: initial ? getComputedStyle(initial).backgroundColor : null,
                            box: [box.left - corner.left, box.top - corner.top, box.width, box.height].map(round),
                            inside: box.left >= corner.left - 0.01 && box.right <= corner.right + 0.01 && box.top >= corner.top - 0.01 && box.bottom <= corner.bottom + 0.01,
                        };
                    }),
                };
            });
            return [set.getAttribute('data-set-id'), { card: round(set.getBoundingClientRect().width), names: width('#names'), pictures: width('#entrant-images'), sides }];
        })));
        const drawnSide = side => side.pictures.map(p => `${p.team ? 'team' : 'solo'} ${p.title ? p.title + ': ' : ''}${p.shows} [${p.box.join(', ')}]`).join(' | ');
        const first = '[2, 1, 15, 15]', second = '[11, 10, 15, 15]', solo = '[5, 4, 18, 18]';
        const want = {
            'Alpha / Echo': `team Alpha: initial A ${first} | team Echo: picture 36c ${second}`,
            'Bravo / Foxtrot': `team Bravo: picture 2a7 portrait ${first} | team Foxtrot: picture c63 ${second}`,
            'Charlie / Golf / Hotel': `team Charlie: initial C ${first} | team Golf: initial G ${second}`,
            'Delta': `solo initial D ${solo}`,
        };
        const round2 = n => Math.round(n * 100) / 100;
        const transparent = color => !color || color === 'rgba(0, 0, 0, 0)' || color === 'transparent';
        report.teamPictures = {};
        try {
            const { context, page, quiet } = await openPage(browser, respond, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }, { fonts: true });
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            await page.waitForTimeout(1000);
            const cards = await measure(page);
            const sides = Object.values(cards).flatMap(card => card.sides);
            const drawn = Object.fromEntries(Object.entries(cards).map(([id, card]) => [id, card.sides.map(side => `${side.name} = ${drawnSide(side)}`)]));
            report.teamPictures.dark = { cards, drawn, errors };
            await page.screenshot({ path: 'e2e-out/team-pictures-dark.png' }).catch(() => { });

            check('team pictures: a team shows its first two players in the order of its name, 15px each on a diagonal, and a player without a picture as their initial',
                sides.length === 12 && sides.every(side => drawnSide(side) === want[side.name]) && Object.keys(want).every(name => sides.some(side => side.name === name)) && !errors.length, { drawn, errors });
            // Alpha's color is the team's; Charlie and Golf each have one, and the same one on every card
            const initials = sides.flatMap(side => side.pictures.filter(p => p.team && p.color).map(p => ({ who: p.title, color: p.color })));
            const colorsOf = who => [...new Set(initials.filter(i => i.who === who).map(i => i.color))];
            report.teamPictures.colors = { Alpha: colorsOf('Alpha'), Charlie: colorsOf('Charlie'), Golf: colorsOf('Golf') };
            check('team pictures: each teammate without a picture has a color, the same one on every card',
                ['Alpha', 'Charlie', 'Golf'].every(who => colorsOf(who).length === 1 && !transparent(colorsOf(who)[0])), report.teamPictures.colors);
            const all = Object.values(cards);
            const widths = all.map(card => [card.card, card.pictures, card.names].join(' '));
            check('team pictures: every card stays 204px wide with a 28px picture column and a 136px tag column, and every picture is inside its row of that column',
                all.length === 6 && widths.every(w => w === '204 28 136') && sides.every(side => side.row === 28 && side.nameRow === 136 && side.pictures.every(p => p.inside)), { widths });

            // The player search draws a team the same way: its first two players, in the order of its name
            await page.locator('.find-player').click();
            await page.waitForTimeout(400);
            const searchRows = await page.locator('.ps-row').evaluateAll(rows => Object.fromEntries(rows.map(row => [row.querySelector('.ps-name').textContent.trim(),
                [...row.querySelectorAll('.pa-pic')].map(pic => pic.querySelector('img') ? `picture ${pic.querySelector('img').getAttribute('src').match(/%23(\w+)/)?.[1] ?? '?'}` : `initial ${pic.textContent.trim()}`).join(' | ')])));
            await page.keyboard.press('Escape');
            await page.waitForTimeout(300);
            report.teamPictures.search = searchRows;
            check('team pictures: the player search shows a team\'s first two players in the order of its name, and one picture for a single player',
                JSON.stringify(searchRows) === JSON.stringify({ 'Alpha / Echo': 'initial A | picture 36c', 'Bravo / Foxtrot': 'picture 2a7 | picture c63', 'Charlie / Golf / Hotel': 'initial C | initial G', 'Delta': 'initial D' }), searchRows);

            // The set dialog still opens on a team's set
            await page.locator('.set', { hasText: 'Alpha / Echo' }).first().click();
            await page.waitForTimeout(800);
            const dialog = await page.locator('mat-dialog-container').count();
            report.teamPictures.dialog = { dialog, errors };
            check('team pictures: a team\'s set still opens its dialog', dialog === 1 && !errors.length, report.teamPictures.dialog);
            // 3px past where a single player's name starts and the 2px the pictures leave free make 5px, the gap a pair of characters leaves on the right
            const lefts = Object.fromEntries(sides.map(side => [side.name, `${side.nameLeft} in ${side.nameBox} of ${side.nameRow}`]));
            const soloLeft = sides.find(side => side.name === 'Delta')?.nameLeft;
            check('team pictures: a team\'s name starts 3px further in than a single player\'s, in a row of the same width',
                sides.every(side => side.nameLeft === (side.name === 'Delta' ? soloLeft : round2(soloLeft + 3)) && side.nameBox === sides[0].nameBox && side.nameRow === 136), lefts);
            await context.close();

            // The light theme and a phone: the same pictures in the same places
            const light = await openPage(browser, respond, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }, { fonts: true });
            await light.page.addInitScript(() => localStorage.setItem('bgg-theme', 'light'));
            await light.page.goto(appUrl + eventPath + '/1001');
            await light.quiet();
            await light.page.waitForTimeout(1000);
            const lightCards = await measure(light.page);
            await light.page.screenshot({ path: 'e2e-out/team-pictures-light.png' }).catch(() => { });
            await light.context.close();
            const phone = await openPage(browser, respond, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }, { fonts: true });
            await phone.page.goto(appUrl + eventPath + '/1001');
            await phone.quiet();
            await phone.page.waitForTimeout(1000);
            const phoneCards = await measure(phone.page);
            await phone.page.screenshot({ path: 'e2e-out/team-pictures-phone.png' }).catch(() => { });
            await phone.context.close();
            const drawnIn = measured => JSON.stringify(Object.values(measured).map(card => card.sides.map(side => `${side.name} = ${drawnSide(side)}`)));
            report.teamPictures.light = drawnIn(lightCards) === drawnIn(cards);
            report.teamPictures.phone = drawnIn(phoneCards) === drawnIn(cards);
            check('team pictures: the light theme and a phone draw the same pictures in the same places', report.teamPictures.light && report.teamPictures.phone, report.teamPictures);
        } catch (e) {
            report.teamPictures.crashed = String(e.message).slice(0, 300);
            check('team pictures on the bracket\'s cards', false, report.teamPictures);
        }
    }

    // 14. A phase with three pools: one request of pool slices (as many requests as the old whole-phase
    // fetch, which took one), every pool drawn like a pool fetched alone
    {
        const { context, page, log, quiet } = await openPage(browser);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1005');
        await quiet();
        await page.waitForTimeout(1000);
        // Each pool's tags, in drawing order, should match pool 1001 (the same 4-player pool) exactly
        const pools = await page.getByText(/^\s*Pool [A-C]\s*$/).count();
        const drawn = await tags(page);
        const single = await openPage(browser);
        await single.page.goto(appUrl + eventPath + '/1001');
        await single.quiet();
        await single.page.waitForTimeout(1000);
        const one = await tags(single.page);
        await single.context.close();
        const requests = count(log);
        const want = [...one, ...one, ...one];
        // Every slice of every pool, each asked for once: pages 1 and 2 of 5 sets (the 6th set, then room for one more)
        const asked = log.filter(r => r.kind === 'poolSlices').flatMap(r => slicesAsked(r.query).map(s => `${s.groupId}:${s.page}:${s.perPage}`));
        report.phaseSets = { requests, asked, drawn: drawn.length, want: want.length, sameOrder: JSON.stringify(drawn) === JSON.stringify(want), pools, errors };
        check('three-pool phase: one request of pool slices, every pool drawn the same as alone',
            report.phaseSets.sameOrder && want.length > 0 && pools === 3 && requests.poolSlices === 1 && !requests.phaseSets && !requests.sets
            && JSON.stringify(asked) === JSON.stringify(poolsOf[1005].flatMap(id => [`${id}:1:5`, `${id}:2:5`])) && !errors.length, report.phaseSets);
        await page.screenshot({ path: 'e2e-out/three-pools.png', fullPage: true }).catch(() => { });
        await context.close();
    }

    // 14b. The same phase, drawn pool by pool as the requests come in. Here start.gg counts 100 objects
    // per set of pools A and B and 200 per set of pool C (as with characters reported), plus one per
    // slice, and refuses a request past 1000 with the count. The first request (all 18 sets) is refused
    // at 2406, so sets cost 134 and each request holds one pool. Pool C's request is refused at 1202:
    // sets cost 200, slices shrink to 4 sets, and C comes in two requests. The last of those is held
    // back: A and B must be drawn while it waits, and all three, in order and each once, after it lands.
    {
        const costOf = { 2005: 100, 2006: 100, 2007: 200 };
        let release;
        const held = new Promise(r => release = r);
        const refused = [];
        const { context, page, log, quiet } = await openPage(browser, (q, n) => {
            if (kindOf(q) !== 'poolSlices') return null;
            const slices = slicesAsked(q);
            const body = answer(q);
            const actual = slices.reduce((sum, s) => sum + 1 + body.data[s.alias].sets.nodes.length * costOf[s.groupId], 0);
            if (actual > 1000) {
                refused.push({ n, actual });
                return { body: { errors: [{ message: `Your query complexity is too high. A maximum of 1000 objects may be returned by each request. (actual: ${actual})` }] } };
            }
            return { body, wait: slices.some(s => s.groupId === 2007 && s.perPage === 4 && s.page === 2) ? held : null };
        });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        const single = await openPage(browser);
        await single.page.goto(appUrl + eventPath + '/1001');
        await single.quiet();
        await single.page.waitForTimeout(1000);
        const one = await tags(single.page);
        await single.context.close();

        await page.goto(appUrl + eventPath + '/1005');
        // Up to 15 s for pools A and B, while the last request is held
        const start = Date.now();
        let early = [];
        while (Date.now() - start < 15000) {
            early = await tags(page);
            if (early.length >= 2 * one.length) break;
            await page.waitForTimeout(200);
        }
        await page.waitForTimeout(500);
        early = await tags(page);
        const whileHeld = {
            tags: early.length,
            pools: await page.getByText(/^\s*Pool [A-C]\s*$/).allInnerTexts().then(t => t.map(s => s.trim())).catch(() => []),
            spinner: await spinnerShown(page),
        };
        release();
        await quiet();
        await page.waitForTimeout(1000);
        const drawn = await tags(page);
        const pools = await page.getByText(/^\s*Pool [A-C]\s*$/).allInnerTexts().then(t => t.map(s => s.trim())).catch(() => []);
        const requests = count(log);
        report.progressivePools = {
            requests, refused, whileHeld, drawn: drawn.length, pools, spinner: await spinnerShown(page), errors,
            asked: log.filter(r => r.kind === 'poolSlices').map(r => slicesAsked(r.query).map(s => `${s.groupId}:${s.page}:${s.perPage}`).join(' ')),
            earlyIsAB: JSON.stringify(early) === JSON.stringify([...one, ...one]),
            sameOrder: JSON.stringify(drawn) === JSON.stringify([...one, ...one, ...one]),
        };
        check('three-pool phase: pools whose sets are all in are drawn, in order, before the last request lands',
            one.length > 0 && report.progressivePools.earlyIsAB && JSON.stringify(whileHeld.pools) === '["Pool A","Pool B"]' && whileHeld.spinner, report.progressivePools);
        // Refused: all 18 sets, then pool C at 5 a slice. Answered: A, B, then C in slices of 4 (4 sets, then 2).
        check('three-pool phase: refused requests shrink, and once the last request lands every pool is drawn once, in order',
            report.progressivePools.sameOrder && JSON.stringify(pools) === '["Pool A","Pool B","Pool C"]' && !report.progressivePools.spinner
            && requests.poolSlices === 6 && JSON.stringify(refused.map(r => r.actual)) === '[2406,1202]'
            && !requests.phaseSets && !requests.sets && !requests.setScores && !errors.length, report.progressivePools);
        await context.close();
    }

    // 15. Scores come from displayScore; a line the app can't read is looked up separately, and DQ works
    {
        // Set 101 (Alpha 2 - Delta 0) gets text no name matches; set 102 (Bravo beats Charlie) becomes a DQ
        const twist = body => {
            for (const set of body.data.phaseGroup.sets.nodes) {
                if (set.id === 101) set.displayScore = 'Alpha?? 2 - ??? 0';
                if (set.id === 102) set.displayScore = 'DQ';
            }
            return body;
        };
        const { context, page, log, quiet } = await openPage(browser, q =>
            kindOf(q) === 'sets' && q.includes('phaseGroup(id: 2001)') ? { body: twist(answer(q)) } : null);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        await page.waitForTimeout(1000);
        const shown = await page.locator('.set').evaluateAll(sets => sets.map(set => {
            const names = [...set.querySelectorAll('.set-tag')].map(tag => tag.textContent.trim());
            const scores = [...set.querySelectorAll('.set-scores .set-row')].map(row => row.textContent.trim());
            return names.map((name, i) => `${name} ${scores[i] ?? ''}`).join(' - ');
        }));
        const want = ['Alpha 2 - Delta 0', 'Bravo 0 - Charlie DQ', 'Alpha 2 - Bravo 0', 'Bravo 2 - Charlie 1', 'Delta 0 - Charlie 2', 'Alpha 3 - Bravo 1'];
        const requests = count(log);
        // The set's dialog says DQ too, not -1, with a check for the side that went through
        await page.locator('.set', { hasText: 'DQ' }).first().click();
        await page.locator('mat-dialog-container .num').first().waitFor();
        const dialogScores = await page.locator('mat-dialog-container .num').allTextContents()
            .then(scores => scores.map(score => score.trim()));
        await page.keyboard.press('Escape');
        report.displayScore = { shown, requests, errors, dialogScores };
        check('scores read from displayScore; an unreadable one is looked up once; DQ shows, in the bracket and the set dialog',
            want.every(w => shown.includes(w)) && requests.setScores === 1 && requests.sets === 1 && !errors.length
            && JSON.stringify(dialogScores) === '["check","DQ"]', report.displayScore);
        await context.close();
    }

    // 15b. A set being played (state 2) has no displayScore yet: its score so far comes from the games
    //      won, 0 - 0 before any, and neither side is marked the winner
    {
        const playing = body => {
            for (const set of body.data.phaseGroup.sets.nodes) {
                if (set.fullRoundText !== 'Grand Final' && set.fullRoundText !== 'Winners Final') continue;
                const first = set.slots[0].entrant.id;
                Object.assign(set, { state: 2, winnerId: null, displayScore: null,
                    games: set.fullRoundText === 'Grand Final' ? [{ winnerId: first, selections: [] }, { winnerId: null, selections: [] }] : [] });
            }
            return body;
        };
        const { context, page } = await openPage(browser, q =>
            kindOf(q) === 'sets' && q.includes('phaseGroup(id: 2001)') ? { body: playing(answer(q)) } : null);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        await page.goto(appUrl + eventPath + '/1001');
        await page.locator('.set').first().waitFor();
        await page.waitForTimeout(1500);
        const shown = await page.locator('.set').evaluateAll(sets => sets.map(set => ({
            text: [...set.querySelectorAll('.set-tag')].map((tag, i) => `${tag.textContent.trim()} ${[...set.querySelectorAll('.set-scores .set-row')][i]?.textContent.trim() ?? ''}`).join(' - '),
            marked: set.querySelectorAll('.winner-score, .winner-name').length,
        })));
        const live = shown.filter(s => s.text === 'Alpha 1 - Bravo 0' || s.text === 'Alpha 0 - Bravo 0');
        report.inProgressScore = { shown, errors };
        check('a set being played shows its score so far (0 - 0 before a game is won), with neither side marked the winner',
            live.length === 2 && live.every(s => s.marked === 0) && !errors.length, report.inProgressScore);
        await context.close();
    }

    // 16. Single elimination: only the winners side is drawn, the 3rd place match comes after the final
    //     with no line from it, and Show Projected fills the final and 3rd place match from the semis.
    //     A round robin phase gets a message instead of a spinner, and double elimination keeps both sides.
    report.singleElim = {};
    const pairsOf = page => page.locator('.set').evaluateAll(sets => sets.map(set =>
        [...set.querySelectorAll('.set-tag')].map(tag => tag.textContent.replace(/\u200e/g, '').trim()).filter(Boolean).join(' vs ')));
    const sidesOf = page => page.locator('#full-round-text-row').count();
    for (const [name, phaseId, rounds, later] of [
        ['with 3rd place', 1006, ['Semi-Final', 'Final', '3rd Place Tiebreak'], ['Alpha vs Bravo', 'Charlie vs Delta']],
        ['without 3rd place', 1007, ['Semi-Final', 'Final'], ['Alpha vs Bravo']],
    ]) {
        for (const projected of [false, true]) {
            const { context, page, quiet } = await openPage(browser);
            if (projected) await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            await page.goto(appUrl + eventPath + '/' + phaseId);
            await quiet();
            await page.waitForTimeout(1000);
            const got = {
                sides: await sidesOf(page),
                rounds: (await page.locator('.full-round-text').allInnerTexts()).map(t => t.trim()),
                pairs: await pairsOf(page),
                // Lines in the block columns right of the final: none should join it to the 3rd place match
                linesAfterFinal: await page.locator('#set-block-column-container').evaluateAll(cols => cols.slice(4).reduce((n, col) =>
                    n + col.querySelectorAll('.straight-block, .first-block-column-first-row, .first-block-column-second-row').length, 0)),
                spinner: await spinnerShown(page), errors,
            };
            const want = { sides: 1, rounds, pairs: ['Alpha vs Delta', 'Bravo vs Charlie', ...(projected ? later : later.map(() => ''))], linesAfterFinal: 0, spinner: false, errors: [] };
            const key = `${name}${projected ? ', projected' : ''}`;
            report.singleElim[key] = got;
            check(`single elim ${key}: one side, rounds in order, every set drawn, no line into the 3rd place match`, JSON.stringify(got) === JSON.stringify(want), got);
            await page.screenshot({ path: `e2e-out/single-elim-${key.replace(/[^a-z0-9]+/gi, '-')}.png`, fullPage: true }).catch(() => { });
            await context.close();
        }
    }
    {
        const { context, page, quiet } = await openPage(browser);
        await page.goto(appUrl + eventPath + '/1008');
        await quiet();
        await page.waitForTimeout(1000);
        const text = await snackText(page);
        report.roundRobin = { snackbar: text, spinnerStillShown: await spinnerShown(page) };
        check('round robin: a message, not a spinner', text.includes('round robin') && !(await spinnerShown(page)), report.roundRobin);
        await context.close();
    }
    {
        const { context, page, quiet } = await openPage(browser);
        await page.goto(appUrl + eventPath + '/1001');
        await quiet();
        await page.waitForTimeout(1000);
        report.doubleElimSides = { sides: await sidesOf(page), sets: await page.locator('.set').count() };
        check('double elim: still draws both sides and every set', report.doubleElimSides.sides === 2 && report.doubleElimSides.sets === 6, report.doubleElimSides);
        await context.close();
    }
    // 16b. Pools with byes: a round with fewer sets than a full one (winners round 1, losers round 1) has
    //      each set drawn level with the set it feeds, or two sets feeding one set evenly above and below
    //      it, and a line at each set's height runs to the right. start.gg numbers the hidden bye sets too,
    //      so set ids don't say where a set goes; the next round's links (prereqId) do. With and without
    //      Show Projected.
    report.byePools = {};
    for (const projected of [false, true]) {
        const key = projected ? 'projected' : 'plain';
        const { context, page, log, quiet } = await openPage(browser);
        try {
            if (projected) await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            await page.goto(appUrl + eventPath + '/1009');
            await quiet();
            await page.waitForTimeout(1000);
            const drawn = await page.evaluate(() => {
                const sets = {};
                for (const el of document.querySelectorAll('.set[data-set-id]')) {
                    const r = el.getBoundingClientRect();
                    sets[el.dataset.setId] = { y: r.top + r.height / 2, left: r.left, right: r.right };
                }
                // Each line in the block columns, at its height: a fork's upper arm is a top border, the rest bottom borders
                const lines = [...document.querySelectorAll('.straight-block, .first-block-column-first-row, .first-block-column-second-row')].map(el => {
                    const r = el.getBoundingClientRect();
                    return { y: el.classList.contains('first-block-column-first-row') ? r.top : r.bottom, left: r.left };
                });
                return { sets, lines };
            });
            const misplaced = [];
            const checked = { winners: 0, losers: 0 };
            byePools.forEach((pool, p) => {
                for (const side of ['winners', 'losers']) {
                    const sign = side === 'winners' ? 1 : -1;
                    const rounds = [...new Set(pool.sets.map(s => s.round).filter(r => Math.sign(r) === sign))].sort((a, b) => sign * (a - b));
                    for (let i = 0; i + 1 < rounds.length; i++) {
                        const left = pool.sets.filter(s => s.round === rounds[i]);
                        const right = pool.sets.filter(s => s.round === rounds[i + 1]);
                        if (left.length === right.length || left.length === right.length * 2) continue;
                        const leftIds = new Set(left.map(s => String(s.id)));
                        for (const set of left) {
                            const at = drawn.sets[set.id];
                            const fed = right.find(r => r.slots.some(slot => slot.prereqType === 'set' && slot.prereqId === String(set.id)));
                            const feeders = fed ? fed.slots.filter(slot => slot.prereqType === 'set' && leftIds.has(slot.prereqId)).map(slot => drawn.sets[slot.prereqId]) : [];
                            const fedAt = fed && drawn.sets[fed.id];
                            const level = !at || !fedAt || feeders.some(f => !f) ? false
                                : feeders.length === 1 ? Math.abs(at.y - fedAt.y) <= 1
                                : Math.abs((feeders[0].y + feeders[1].y) / 2 - fedAt.y) <= 1 && Math.abs(feeders[0].y - feeders[1].y) > 20;
                            const line = at && drawn.lines.some(l => Math.abs(l.y - at.y) <= 1.5 && l.left >= at.right - 2 && l.left <= at.right + 30);
                            checked[side]++;
                            if (!level || !line) misplaced.push({ pool: 'ABC'[p], side, set: set.id, feeds: fed?.id, y: at?.y, fedY: fedAt?.y, line });
                        }
                    }
                }
            });
            const total = byePools.reduce((n, pool) => n + pool.sets.length, 0);
            // The old whole-phase fetch took 2 requests (106 sets, 95 a page); pool slices fit in 1
            const requests = count(log);
            report.byePools[key] = { drawn: Object.keys(drawn.sets).length, total, checked, misplaced, requests, errors };
            if (!projected) check('pools with byes: no more requests than the whole-phase fetch took', requests.poolSlices >= 1 && requests.poolSlices <= 2 && !requests.phaseSets && !requests.sets, requests);
            check(`pools with byes${projected ? ', projected' : ''}: every set of a round with byes sits level with the set it feeds, with its line, on both sides`,
                Object.keys(drawn.sets).length === total && checked.winners >= 10 && checked.losers >= 8 && !misplaced.length && !errors.length, report.byePools[key]);
            await page.screenshot({ path: `e2e-out/bye-pools${projected ? '-projected' : ''}.png`, fullPage: true }).catch(() => { });
        } catch (e) {
            check(`pools with byes${projected ? ', projected' : ''}`, false, String(e.message).slice(0, 300));
        }
        await context.close();
    }
    // A grand final reset that start.gg lists before the grand final: a played one gets its own column
    // right of the grand final, and an unplayed one isn't drawn
    report.resetFirst = {};
    for (const [played, numbered] of [[true, false], [false, false], [true, true], [false, true]]) {
        const saved = setsOf[2001];
        setsOf[2001] = resetFirstSets(100, played, numbered);
        const { context, page, quiet } = await openPage(browser);
        try {
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            await page.goto(appUrl + eventPath + '/1001');
            await quiet();
            await page.waitForTimeout(1000);
            // The winners side: each column's header and the pairs drawn in it, left to right
            const winners = await page.evaluate(() => {
                const side = document.querySelector('#full-round-text-row')?.parentElement;
                if (!side) return null;
                const pair = set => [...set.querySelectorAll('.set-tag')].map(tag => tag.textContent.replace(/\u200e/g, '').trim()).filter(Boolean).join(' vs ');
                return {
                    rounds: [...side.querySelectorAll('.full-round-text')].map(p => p.innerText.trim()),
                    columns: [...side.querySelectorAll('#set-column')].map(column => [...column.querySelectorAll('.set')].map(pair)),
                };
            });
            const got = { ...winners, errors };
            const want = {
                rounds: ['Winners Semi-Final', 'Winners Final', 'Grand Final', ...(played ? ['Grand Final Reset'] : [])],
                columns: [['Alpha vs Delta', 'Bravo vs Charlie'], ['Alpha vs Bravo'], ['Alpha vs Bravo'], ...(played ? [['Bravo vs Alpha']] : [])],
                errors: [],
            };
            const key = (played ? 'played' : 'not played') + (numbered ? ', rounds named by number' : '');
            report.resetFirst[key] = got;
            check(`grand final reset listed first, ${key}: ${played ? 'drawn alone in a column right of the grand final' : 'not drawn'}`, JSON.stringify(got) === JSON.stringify(want), got);
            await page.screenshot({ path: `e2e-out/reset-first-${played ? 'played' : 'not-played'}${numbered ? '-numbered' : ''}.png`, fullPage: true }).catch(() => { });
        } finally {
            setsOf[2001] = saved;
            await context.close();
        }
    }
    // 16c. Progression: a set a player leaves for a later phase has a tag beside it that says where
    // and links there; following it opens that phase with the player's pool loaded first, scrolled to
    // the player's first set, which is outlined for a few seconds. Where they go comes from the next
    // phases' seeds, asked for alongside the sets. Dark theme, for the screenshots.
    {
        const dark = { colorScheme: 'dark', viewport: { width: 1280, height: 700 } };
        // Once `costly`, start.gg counts 150 objects per set, so each request holds one pool, and every
        // request without pool C of "Three Pools" (2007) waits for `release`
        let costly = false, release;
        const held = new Promise(r => release = r);
        const { context, page, log, quiet } = await openPage(browser, q => {
            if (!costly || kindOf(q) !== 'poolSlices') return null;
            const slices = slicesAsked(q);
            const body = answer(q);
            const actual = slices.reduce((sum, s) => sum + 1 + body.data[s.alias].sets.nodes.length * 150, 0);
            if (actual > 1000) return { body: { errors: [{ message: `Your query complexity is too high. A maximum of 1000 objects may be returned by each request. (actual: ${actual})` }] } };
            return { body, wait: slices.some(s => s.groupId === 2007) ? null : held };
        }, dark, { fonts: true, backgroundRespond: busy }); // how a followed phase loads by itself, so no background loading
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        const at = () => { const url = new URL(page.url()); return url.pathname + url.search; };
        // The outlined set, how far its middle is below the middle of the view, and whether all of it is in view
        const arrived = () => page.evaluate(() => {
            const set = document.querySelector('.set-arrived');
            if (!set) return null;
            const box = document.querySelector('mat-sidenav-content').getBoundingClientRect(), r = set.getBoundingClientRect();
            return { set: set.getAttribute('data-set-id'), offCenter: Math.round((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2),
                inView: r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right };
        });
        const waitForArrival = async () => {
            for (const start = Date.now(); Date.now() - start < 15000; await page.waitForTimeout(100)) if (await page.locator('.set-arrived').count()) break;
            return arrived();
        };
        // Where a set is in the view, whether or not it is outlined
        const placeOf = id => page.evaluate(id => {
            const set = document.querySelector(`[data-set-id="${id}"]`);
            if (!set) return null;
            const box = document.querySelector('mat-sidenav-content').getBoundingClientRect(), r = set.getBoundingClientRect();
            return { offCenter: Math.round((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2), outlined: set.classList.contains('set-arrived') };
        }, id);
        const poolsDrawn = () => page.evaluate(() => [...document.querySelectorAll('[data-pool-index]')].filter(row => row.querySelector('.set')).map(row => row.id));
        const firstPoolAsked = from => slicesAsked(log.slice(from).find(r => r.kind === 'poolSlices')?.query ?? '')[0]?.groupId;
        try {
            await page.goto(appUrl + eventPath + '/1010');
            await quiet();
            await page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 15000 }).catch(() => { });
            await page.waitForTimeout(500);
            // Every tagged set: each tag's words, link and tooltip, and whether it sits right of the set or under it
            const shown = await page.evaluate(() => [...document.querySelectorAll('.set')].filter(set => set.querySelector('.progression-tag')).map(set => {
                const box = set.getBoundingClientRect();
                return { set: set.getAttribute('data-set-id'), tags: [...set.querySelectorAll('.progression-tag')].map(tag => {
                    const r = tag.getBoundingClientRect();
                    return [[...tag.children].map(part => part.textContent.trim()).join(' '), tag.getAttribute('href'), tag.getAttribute('title'),
                        r.left >= box.right && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 ? 'right' : r.top >= box.bottom && r.left >= box.left - 1 && r.right <= box.right + 1 ? 'below' : 'elsewhere', Math.round(r.height)];
                }) };
            }));
            const want = [
                // Pool A, with links between its sets. Alpha's last set is the winners final, which they won. Bravo lost
                // it and then won the losers final, their last set, against Charlie, who goes to the one-pool "Top 4".
                { set: '1403', tags: [['W → Three Pools · Pool C', eventPath + '/1005/2007?player=1', 'Winner goes to Three Pools, Pool C', 'right', 20]] },
                { set: '1405', tags: [['W → Three Pools · Pool A', eventPath + '/1005/2005?player=2', 'Winner goes to Three Pools, Pool A', 'right', 20], ['L → Top 4', eventPath + '/1002/2002?player=3', 'Loser goes to Top 4', 'right', 20]] },
                // Pool B, without links. Alpha's last set is the grand final; Delta's is losers round 1, which is not its side's last round.
                { set: '1506', tags: [['W → Three Pools · Pool B', eventPath + '/1005/2006?player=1', 'Winner goes to Three Pools, Pool B', 'right', 20]] },
                { set: '1504', tags: [['L → Top 4', eventPath + '/1002/2002?player=4', 'Loser goes to Top 4', 'below', 20]] },
                // Pool C hasn't started: its two exit sets name each phase, and the pool where all its seeds go to the same one
                ...['2203', '2205'].map(set => ({ set, tags: [['→ Top 4', eventPath + '/1002/2002', 'Players from this pool go on to Top 4', 'right', 20],
                    ['→ Three Pools · Pool C', eventPath + '/1005/2007', 'Players from this pool go on to Three Pools, Pool C', 'right', 20]] })),
            ];
            const asked = {
                progressions: log.filter(r => r.kind === 'progressions').map(r => Number(r.query.match(/phase\(id: (\d+)\)/)[1])).sort(),
                setsAskedMore: log.filter(r => r.kind === 'poolSlices' || r.kind === 'sets').some(r => /ProgressionSeed|progressionSource/.test(r.query)),
            };
            report.progression = { shown, sets: await page.locator('.set').count(), asked, theme: await page.evaluate(() => document.documentElement.getAttribute('data-theme')) };
            check('progression tags: a placed player\'s last set in the pool says W or L and where they go, with a link that carries them; a pool not placed yet tags its exit sets with the phase, no player; right of a last-round set and under any other; from one seeds request per next phase',
                JSON.stringify(shown) === JSON.stringify(want) && report.progression.sets === 16 && JSON.stringify(asked) === JSON.stringify({ progressions: [1002, 1005], setsAskedMore: false })
                && report.progression.theme === 'dark', report.progression);
            await page.screenshot({ path: 'e2e-out/progression-tags.png' }).catch(() => { });

            // Follow Alpha's tag while every pool but theirs is held back
            costly = true;
            let mark = log.length;
            await page.locator('[data-set-id="1403"] .progression-tag').first().click();
            await page.mouse.move(5, 5);
            const early = await waitForArrival();
            await page.screenshot({ path: 'e2e-out/progression-arrival.png' }).catch(() => { });
            const whileHeld = { url: at(), arrived: early, pools: await poolsDrawn(), firstPoolAsked: firstPoolAsked(mark), dialog: await page.locator('mat-dialog-container').count(), spinner: await spinnerShown(page),
                hovered: await page.evaluate(() => [...document.querySelectorAll('.slot-hover, .slot-hover-rounded-corners')].map(slot => slot.closest('.set').getAttribute('data-set-id')).filter((id, i, all) => all.indexOf(id) === i)) };
            release();
            await quiet();
            await page.waitForTimeout(500);
            const after = { place: await placeOf(701), pools: await poolsDrawn(), sets: await page.locator('.set').count(), tags: await page.locator('.progression-tag').count() };
            await page.waitForTimeout(4000);
            after.outlinedLater = (await placeOf(701))?.outlined;
            report.progression.follow = { whileHeld, after, requests: count(log, mark) };
            // Alpha's first set in pool C is 701, and they play 703 and 706 there too
            check('following a tag: opens the phase and pool it names, drops the player from the address once there, asks for that pool first, and scrolls to the player\'s first set, centered and outlined, while the other pools are still loading; the set is not opened',
                whileHeld.url === eventPath + '/1005/2007' && early?.set === '701' && Math.abs(early.offCenter) <= 2 && early.inView
                && JSON.stringify(whileHeld.pools) === '["pool-2007"]' && whileHeld.firstPoolAsked === 2007 && whileHeld.dialog === 0 && whileHeld.spinner
                && JSON.stringify(whileHeld.hovered) === '["701","703","706"]', report.progression.follow);
            check('following a tag: the set stays in the middle of the view as the pools above it are drawn, and its outline goes after a few seconds; a phase no phase takes players from has no tags and asks for no seeds',
                after.place && Math.abs(after.place.offCenter) <= 2 && after.sets === 18 && after.outlinedLater === false && after.tags === 0 && !report.progression.follow.requests.progressions
                && JSON.stringify(after.pools) === JSON.stringify(poolsOf[1005].map(id => 'pool-' + id)) && !errors.length, report.progression.follow);

            // Back returns to the set the tag was on, forward to the player
            costly = false;
            await page.goBack();
            const back = { arrived: await waitForArrival(), url: at() };
            await quiet();
            back.place = await placeOf(1403);
            await page.goForward();
            const forward = { arrived: await waitForArrival(), url: at() };
            await quiet();
            forward.place = await placeOf(701);
            report.progression.history = { back, forward };
            check('following a tag: Back returns to the set the tag was on, in its pool, and Forward to the player\'s set',
                back.url === eventPath + '/1010/2014' && back.arrived?.set === '1403' && back.arrived.inView && back.place?.offCenter === back.arrived.offCenter
                && forward.url === eventPath + '/1005/2007' && forward.arrived?.set === '701' && Math.abs(forward.place?.offCenter) <= 2 && !errors.length, report.progression.history);

            // A refresh opens the page at the top: the address no longer names the player, and the history
            // entry that still does is ignored after a reload
            await page.reload();
            await quiet();
            await page.waitForTimeout(800);
            const refreshed = await page.evaluate(() => ({ outlined: document.querySelectorAll('.set-arrived').length, scrollTop: Math.round(document.querySelector('mat-sidenav-content').scrollTop) }));
            refreshed.url = at();
            report.progression.refreshed = refreshed;
            check('following a tag, then refreshing: the page opens at the top with nothing outlined',
                refreshed.url === eventPath + '/1005/2007' && refreshed.outlined === 0 && refreshed.scrollTop === 0 && !errors.length, refreshed);

            // The tag of a pool not placed yet names no player: the phase opens at the top with that pool asked for first, and nothing is outlined
            await page.goto(appUrl + eventPath + '/1010');
            await quiet();
            mark = log.length;
            await page.locator('[data-set-id="2203"] .progression-tag').nth(1).click();
            await quiet();
            await page.waitForTimeout(500);
            const unplaced = await page.evaluate(() => ({ outlined: document.querySelectorAll('.set-arrived').length, scrollTop: Math.round(document.querySelector('mat-sidenav-content').scrollTop), sets: document.querySelectorAll('.set').length }));
            Object.assign(unplaced, { url: at(), firstPoolAsked: firstPoolAsked(mark), snackbar: await snackText(page), spinner: await spinnerShown(page) });
            report.progression.unplaced = unplaced;
            check('following the tag of a pool not placed yet: the phase opens at the top, its pool asked for first, nothing outlined, and no error shows',
                unplaced.url === eventPath + '/1005/2007' && unplaced.firstPoolAsked === 2007 && unplaced.outlined === 0 && unplaced.scrollTop === 0
                && unplaced.sets === 18 && !unplaced.snackbar.includes('rror') && !unplaced.spinner && !errors.length, unplaced);

            // A link with a player and no pool: their first set in the phase, once all of it is drawn
            await page.goto(appUrl + eventPath + '/1005?player=3');
            const noPool = await waitForArrival();
            await quiet();
            report.progression.noPool = noPool;
            check('a link with a player and no pool scrolls to their first set in the phase', noPool?.set === '502' && noPool.inView && !errors.length, noPool);

            // The seeds request fails: the bracket draws without tags and shows no error
            await page.route(/\/api\/gql$|api\.start\.gg\/gql\/alpha/, (route, request) =>
                request.method() === 'POST' && kindOf(request.postDataJSON().query) === 'progressions' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"oops"}' }) : route.fallback());
            await page.goto(appUrl + eventPath + '/1010');
            await quiet();
            await page.waitForTimeout(500);
            const failed = { sets: await page.locator('.set').count(), tags: await page.locator('.progression-tag').count(), snackbar: await snackText(page), spinner: await spinnerShown(page) };
            report.progression.seedsFailed = failed;
            check('the seeds request fails: every set is still drawn, without tags, and no error shows', failed.sets === 16 && failed.tags === 0 && !failed.snackbar.includes('rror') && !failed.spinner && !errors.length, failed);
        } catch (e) {
            report.progression = { ...report.progression, crashed: String(e.message).slice(0, 300), errors };
            check('progression tags', false, report.progression);
        }
        release();
        await context.close();

        // Both themes: the tag takes the tag colors and the outline the highlight color (src/styles/_tokens.scss)
        report.progressionThemes = {};
        for (const theme of ['dark', 'light']) {
            const themed = await openPage(browser, () => null, { viewport: { width: 1280, height: 700 } }, { fonts: true });
            try {
                if (theme === 'light') await themed.page.addInitScript(() => localStorage.setItem('bgg-theme', 'light'));
                await themed.page.goto(appUrl + eventPath + '/1010');
                await themed.quiet();
                await themed.page.waitForFunction(() => document.fonts.status === 'loaded', null, { timeout: 15000 }).catch(() => { });
                const tag = await themed.page.evaluate(() => {
                    const style = getComputedStyle(document.querySelector('.progression-tag'));
                    return { theme: document.documentElement.getAttribute('data-theme'), background: style.backgroundColor, text: style.color, border: style.borderTopColor };
                });
                if (theme === 'light') await themed.page.screenshot({ path: 'e2e-out/progression-tags-light.png' }).catch(() => { });
                await themed.page.goto(appUrl + eventPath + '/1005/2007?player=1');
                await themed.page.locator('.set-arrived').waitFor({ timeout: 15000 });
                const outline = await themed.page.evaluate(() => getComputedStyle(document.querySelector('.set-arrived')).boxShadow);
                if (theme === 'light') await themed.page.screenshot({ path: 'e2e-out/progression-arrival-light.png' }).catch(() => { });
                await themed.quiet();
                report.progressionThemes[theme] = { ...tag, outline };
            } catch (e) {
                report.progressionThemes[theme] = { crashed: String(e.message).slice(0, 300) };
            }
            await themed.context.close();
        }
        const themes = report.progressionThemes;
        check('progression tags and the outline of the set a link scrolled to take their colors from the theme, dark and light',
            themes.dark.theme === 'dark' && themes.dark.background === 'rgb(66, 66, 66)' && themes.dark.text === 'rgb(255, 255, 255)' && themes.dark.outline?.includes('rgb(255, 213, 79)')
            && themes.light.theme === 'light' && themes.light.background === 'rgb(228, 231, 235)' && themes.light.text === 'rgb(28, 30, 33)' && themes.light.border === 'rgb(201, 206, 214)'
            && themes.light.outline?.includes('rgb(217, 119, 6)'), themes);

        // On a phone: the tags are there, the page is no wider than the screen, and a tap follows the tag
        const phone = await openPage(browser, () => null, { ...devices['Pixel 7'], colorScheme: 'dark' }, { fonts: true });
        const phoneErrors = [];
        phone.page.on('pageerror', e => phoneErrors.push(String(e.message).slice(0, 200)));
        try {
            await phone.page.goto(appUrl + eventPath + '/1010');
            await phone.quiet();
            await phone.page.waitForTimeout(500);
            const layout = await phone.page.evaluate(() => ({
                tags: document.querySelectorAll('.progression-tag').length, pageWidth: document.documentElement.scrollWidth, windowWidth: innerWidth,
                heights: [...new Set([...document.querySelectorAll('.progression-tag')].map(tag => Math.round(tag.getBoundingClientRect().height)))],
                // No tag covers a set, its own or another
                covering: [...document.querySelectorAll('.progression-tag')].filter(tag => {
                    const t = tag.getBoundingClientRect();
                    return [...document.querySelectorAll('.set')].some(set => { const s = set.getBoundingClientRect(); return t.left < s.right && t.right > s.left && t.top < s.bottom && t.bottom > s.top; });
                }).length,
            }));
            // Delta's tag, under losers round 1 of pool B
            await phone.page.locator('[data-set-id="1504"] .progression-tag').scrollIntoViewIfNeeded();
            await phone.page.screenshot({ path: 'e2e-out/progression-tags-phone.png' }).catch(() => { });
            await phone.page.locator('[data-set-id="1504"] .progression-tag').tap();
            for (const start = Date.now(); Date.now() - start < 15000; await phone.page.waitForTimeout(100)) if (await phone.page.locator('.set-arrived').count()) break;
            const tapped = await phone.page.evaluate(() => {
                const set = document.querySelector('.set-arrived');
                const box = document.querySelector('mat-sidenav-content').getBoundingClientRect(), r = set?.getBoundingClientRect();
                return { set: set?.getAttribute('data-set-id') ?? null, inView: !!r && r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right, path: location.pathname + location.search,
                    dialog: document.querySelectorAll('mat-dialog-container').length };
            });
            await phone.page.screenshot({ path: 'e2e-out/progression-arrival-phone.png' }).catch(() => { });
            await phone.quiet();
            report.progressionPhone = { layout, tapped, errors: phoneErrors };
            check('phone: the tags are drawn clear of every set and the page is no wider than the screen; a tap follows the tag to the player\'s set, in view',
                layout.tags === 9 && layout.pageWidth <= layout.windowWidth && JSON.stringify(layout.heights) === '[20]' && layout.covering === 0
                && tapped.path === eventPath + '/1002/2002' && tapped.set === '201' && tapped.inView && tapped.dialog === 0 && !phoneErrors.length, report.progressionPhone);
        } catch (e) {
            report.progressionPhone = { crashed: String(e.message).slice(0, 300), errors: phoneErrors };
            check('phone: progression tags', false, report.progressionPhone);
        }
        await phone.context.close();
    }
    // 17. The event's landing page: header, standings and phases in two requests; a phase, a pool, the
    //     phase menu and the back link all lead where they say; back and forward work; and every other
    //     way to an event URL (tournament page, sidebar, Event Link box) ends on the landing page.
    {
        const landingPath = '/tournament/test-tourney/event/test-event';
        const texts = (page, selector) => page.locator(selector).allInnerTexts().then(all => all.map(t => t.replace(/\s+/g, ' ').trim()));
        const atLanding = async page => new URL(page.url()).pathname === landingPath && (await texts(page, '.event-title'))[0] === 'Test Event';
        const phaseShown = async page => (await texts(page, '.phase-menu-button'))[0]?.replace(/ ?arrow_drop_down$/, '');
        const { context, page, log, quiet: idle } = await openPage(browser, () => null, { colorScheme: 'dark' }, { fonts: true });
        // A click or a step through the history starts its requests a moment later
        const quiet = async ms => { await page.waitForTimeout(400); return idle(ms); };
        const errors = [];
        page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
        try {
            await page.setViewportSize({ width: 1280, height: 1500 });
            await page.goto(appUrl + landingPath);
            await quiet();
            await rankImagesSettled(page);
            const requests = count(log);
            const landing = {
                requests,
                title: (await texts(page, '.event-title'))[0],
                header: (await texts(page, '.event-header .meta-row'))[0],
                standings: await standingsShown(page),
                showMore: await page.locator('.show-more').count() + await page.getByText('Show more').count(),
                detailsAsked: overviewQueries(log).map(detailsAsked),
                phases: await texts(page, '.phase-name'),
                phaseDetails: (await texts(page, '.phase-details'))[4],
                poolLinks: await page.locator('.pool-chip, .pool-list, .phase-card a[href*="/1005/"]').count(),
                prizing: (await texts(page, '.payout')).join(', '),
            };
            report.eventLanding = { landing };
            check('event landing: header, top 8 and every phase, in two requests',
                requests.total === 2 && requests.tournament === 1 && requests.overview === 1 && landing.title === 'Test Event'
                && landing.header.includes('Completed') && landing.header.includes('60 entrants') && landing.header.includes('Test Game')
                && JSON.stringify(landing.standings.map(s => s.name)) === JSON.stringify(['1st SPN Alpha', '2nd Bravo', '3rd Charlie', '4th Delta', '5th Player 5', '5th Player 6', '7th Player 7', '7th Player 8 - Jr'])
                && JSON.stringify(landing.phases) === JSON.stringify(Object.values(phaseNames))
                && landing.phaseDetails === 'Double Elimination · 12 entrants · 3 pools' && landing.poolLinks === 0 && landing.prizing.includes('60%'), landing);
            check('event landing: each of the top 8 shows who they lost to, oldest loss first, and the winner shows none',
                JSON.stringify(landing.standings.map(s => s.lostTo)) === JSON.stringify(lostToShown.map(names => names && 'Lost to: ' + names)), landing.standings.map(s => s.lostTo));
            check('event landing: a ranking of a built-in series shows its logo at 16 px with the ranking\'s name as alt text, and any other shows the trophy',
                JSON.stringify(landing.standings.map(s => s.rankIcons)) === JSON.stringify(rankIconsShown), landing.standings.map(s => s.rankIcons));
            check('event landing: socials are icons alone (X and Twitch links, Discord a 15 px button), rankings are a logo or a trophy and the rank, and empty ones are hidden',
                JSON.stringify(landing.standings.map(s => s.socials)) === JSON.stringify(socialsShown) && JSON.stringify(landing.standings.map(s => s.rankings)) === JSON.stringify(rankingsShown)
                && landing.standings.filter(s => s.socialsRow).length === 3 && landing.standings.filter(s => s.rankingsRow).length === 3 && landing.standings[0].discordText === '15' && landing.standings[0].iconsDrawn && landing.standings[0].rankIconsDrawn, landing.standings);
            const cards = await standingsLayout(page);
            report.eventLanding.cards = cards;
            // 1st | 2nd, 3rd | 4th, 5th | 5th, 7th | 7th
            check('event landing: the top 8 read across each row and then down, two to a row',
                cards.length === 8 && cards.every((c, i) => Math.abs(c.left - cards[i % 2].left) <= 1 && Math.abs(c.top - cards[i - i % 2].top) <= 1)
                && cards[1].left > cards[0].left + cards[0].width && [2, 4, 6].every(i => cards[i].top >= cards[i - 2].top + cards[i - 2].height), cards.map(c => [c.left, c.top]));
            check('event landing: all 8 cards are the same size within 1 px, whatever they hold',
                sameCards(cards), cards);
            check('event landing: in each card the 24 px placement, the 52 px picture and the text block are centered top to bottom within 2 px',
                centeredCards(cards), cards.map(c => [c.centers, c.placementSize, c.avatarSize, c.lineLefts]));
            check('event landing: the rankings are on their own line below the socials', rankingsOwnLine(cards), cards.map(c => c.rankingsBelowSocials));
            check('event landing: a name and a lost-to line carry their full text as a title',
                JSON.stringify(landing.standings.map(s => s.titles)) === JSON.stringify(standingNames.map((name, i) => [name.replace('SPN | ', 'SPN '), ...(lostToShown[i] ? ['Lost to: ' + lostToShown[i]] : [])])), landing.standings.map(s => s.titles));
            // A ranking's name shows on hover, and on keyboard focus
            const rankingButtons = page.locator('.standing-ranking');
            const tooltip = async () => (await texts(page, '.mat-mdc-tooltip')).join('|');
            const tooltips = { hover: [] };
            for (const i of [0, 1, 2, 3]) {
                await rankingButtons.nth(i).hover();
                await page.waitForTimeout(400);
                tooltips.hover.push(await tooltip());
            }
            await page.mouse.move(5, 5);
            await page.waitForTimeout(400);
            tooltips.afterLeaving = await tooltip();
            await page.locator('a.standing-social').nth(1).focus();
            await page.keyboard.press('Tab');
            await page.waitForTimeout(400);
            tooltips.discordFocus = await tooltip();
            await page.keyboard.press('Tab');
            await page.waitForTimeout(400);
            tooltips.focus = await tooltip();
            const card = await page.locator('.standing').first().boundingBox();
            await page.screenshot({ path: 'e2e-out/ranking-tooltip-desktop.png', clip: { x: card.x - 10, y: card.y - 10, width: card.width + 20, height: card.height + 70 } }).catch(() => { });
            await page.keyboard.press('Escape');
            await page.evaluate(() => document.activeElement?.blur());
            // The Discord icon shows the username on hover, and a click copies it and says so for a moment
            await page.evaluate(() => { window.copiedTexts = []; navigator.clipboard.writeText = async text => { window.copiedTexts.push(text); }; });
            const discord = page.locator('button.standing-social').first();
            await discord.hover();
            await page.waitForTimeout(400);
            tooltips.discordHover = await tooltip();
            await discord.click();
            await page.waitForTimeout(400);
            tooltips.discordClicked = await tooltip();
            await page.screenshot({ path: 'e2e-out/discord-copied-desktop.png', clip: { x: card.x - 10, y: card.y - 10, width: card.width + 20, height: card.height + 70 } }).catch(() => { });
            await page.waitForTimeout(2200);
            tooltips.discordLater = await tooltip();
            tooltips.copiedTexts = await page.evaluate(() => window.copiedTexts);
            await page.mouse.move(5, 5);
            await page.waitForTimeout(400);
            report.eventLanding.rankingTooltips = tooltips;
            check('event landing: the Discord icon shows the username in a tooltip on hover and on keyboard focus, and a click copies it and says "Copied" for 2 seconds',
                tooltips.discordHover === 'Discord: alpha.gg' && tooltips.discordFocus === 'Discord: alpha.gg' && tooltips.discordClicked === 'Copied alpha.gg'
                && tooltips.discordLater === 'Discord: alpha.gg' && JSON.stringify(tooltips.copiedTexts) === '["alpha.gg"]', tooltips);
            check('event landing: a ranking shows its full name in a tooltip on hover and on keyboard focus',
                JSON.stringify(tooltips.hover) === JSON.stringify([...rankingsOf[1], ...rankingsOf[2]].map(r => r.title)) && tooltips.afterLeaving === '' && tooltips.focus === 'TestRank: 2025', tooltips);
            check('event landing: the one overview request asks for the sets, socials and rankings but no pools, and there is no Show more',
                JSON.stringify(landing.detailsAsked) === JSON.stringify(['sets socials rankings']) && landing.showMore === 0, { detailsAsked: landing.detailsAsked, showMore: landing.showMore });
            await page.waitForTimeout(1500); // the "loaded" notice goes away
            await page.screenshot({ path: 'e2e-out/event-landing-desktop.png' }).catch(() => { });
            await page.locator('.standings-list').screenshot({ path: 'e2e-out/standings-desktop.png' }).catch(() => { });
            await page.locator('.phase-list').screenshot({ path: 'e2e-out/phases-desktop.png' }).catch(() => { });
            await page.evaluate(() => localStorage.setItem('bgg-theme', 'light'));
            await page.reload();
            await quiet();
            await page.waitForTimeout(1500);
            await page.screenshot({ path: 'e2e-out/event-landing-desktop-light.png' }).catch(() => { });
            await page.evaluate(() => localStorage.removeItem('bgg-theme'));
            await page.reload();
            await quiet();
            await page.setViewportSize({ width: 1280, height: 720 });

            // The standings are all there is: scrolling to the bottom and hovering a card asks for nothing more
            let mark = log.length;
            await page.locator('.standing').last().hover();
            await page.mouse.wheel(0, 3000);
            await quiet(800);
            report.eventLanding.afterLoad = { standings: await page.locator('.standing').count(), requests: count(log, mark) };
            check('event landing: the standings stay at 8 and make no request after the page loads',
                report.eventLanding.afterLoad.standings === 8 && report.eventLanding.afterLoad.requests.total === 0, report.eventLanding.afterLoad);

            const standingAvatars = await page.locator('.standing .standing-profile-image img').evaluateAll(images => images.map(img => img.getAttribute('src')));
            report.eventLanding.avatars = standingAvatars.length;
            check('event landing: Bravo\'s card shows the profile picture, not the banner, and nobody else has one',
                standingAvatars.length === 1 && standingAvatars[0] === svg(40, 40, '#2a7'), standingAvatars);

            // A team event: each card shows every teammate's picture, overlapping, or their initial when they have none
            {
                const team = await openPage(browser, q => {
                    if (kindOf(q) !== 'overview') return null;
                    const event = overview(q);
                    event.type = 5;
                    event.standings.nodes = event.standings.nodes.map((node, i) => ({ ...node, entrant: { ...node.entrant, name: i ? 'Kilo / Lima' : 'Juliet / Mike',
                        // start.gg can list a team's players in another order than its name: Mike before Juliet, Lima before Kilo
                        participants: [{ id: 900 + 2 * i, gamerTag: i ? 'Lima' : 'Mike', user: { images: i ? [] : [{ url: svg(40, 40, '#c33'), width: 40, height: 40 }] } },
                            { id: 901 + 2 * i, gamerTag: i ? 'Kilo' : 'Juliet', user: { images: i ? [] : [{ url: svg(40, 40, '#2a7'), width: 40, height: 40 }] } }] } }));
                    return { body: { data: { event } } };
                });
                await team.page.goto(appUrl + '/tournament/test-tourney/event/test-event');
                await team.quiet();
                const teamCards = await team.page.locator('.standing').evaluateAll(cards => cards.slice(0, 2).map(card => {
                    const avatars = [...card.querySelectorAll('.standing-profile-image')];
                    const boxes = avatars.map(a => a.getBoundingClientRect());
                    return { pictures: avatars.map(a => a.querySelector('img')?.getAttribute('src') ? 'img' : a.textContent.trim()), srcs: avatars.map(a => a.querySelector('img')?.getAttribute('src') ?? null), overlap: boxes.length === 2 ? Math.round(boxes[0].right - boxes[1].left) : null,
                        firstLeft: boxes.length === 2 && boxes[0].left < boxes[1].left, sizes: boxes.map(b => Math.round(b.width)) };
                }));
                report.eventLanding.teamAvatars = teamCards;
                check('event landing, teams: each card shows both teammates in the order of the name, pictures or initials, overlapping with the first on the left',
                    teamCards.length === 2 && JSON.stringify(teamCards.map(c => c.pictures)) === JSON.stringify([['img', 'img'], ['K', 'L']])
                    && JSON.stringify(teamCards[0].srcs) === JSON.stringify([svg(40, 40, '#2a7'), svg(40, 40, '#c33')])
                    && teamCards.every(c => c.overlap === 16 && c.firstLeft && c.sizes.join() === '52,52'), teamCards);
                await team.context.close();
            }

            // A phase opens its bracket; the link at the top goes back to the event; so does the browser
            await page.locator('.phase-link', { hasText: 'Top 4' }).click();
            await quiet();
            const openedPhase = { url: new URL(page.url()).pathname, phase: await phaseShown(page), drawn: (await tags(page)).includes('Alpha'), backLink: (await texts(page, '.event-back'))[0] };
            await page.locator('.event-back').click();
            await quiet();
            const backByLink = await atLanding(page);
            await page.goBack();
            await quiet();
            const backToBracket = new URL(page.url()).pathname === eventPath + '/1002' && await phaseShown(page) === 'Top 4' && (await tags(page)).includes('Alpha');
            await page.goBack();
            await quiet();
            const backToLanding = await atLanding(page) && await page.locator('.phase-card').count() === 8;
            await page.goForward();
            await quiet();
            const forwardToBracket = new URL(page.url()).pathname === eventPath + '/1002' && (await tags(page)).includes('Alpha');
            report.eventLanding.navigation = { openedPhase, backByLink, backToBracket, backToLanding, forwardToBracket };
            check('event landing: a phase opens its bracket, the link back returns to the event, and back and forward work',
                openedPhase.url === eventPath + '/1002' && openedPhase.phase === 'Top 4' && openedPhase.drawn && openedPhase.backLink.includes('Test Event')
                && backByLink && backToBracket && backToLanding && forwardToBracket, report.eventLanding.navigation);

            // The phase menu jumps from Top 4 to Single Elim, four phases on; the arrows stay
            mark = log.length;
            await page.locator('.phase-menu-button').click();
            await page.waitForTimeout(500);
            const items = await texts(page, '.phase-menu-item');
            // The check is drawn to the right of the current phase's name, and every name starts at the same place
            const checkPlace = await page.locator('.phase-menu-item').evaluateAll(all => all.map(item => {
                const name = item.querySelector('.phase-menu-name').getBoundingClientRect();
                const mark = item.querySelector('.phase-menu-check');
                return { nameLeft: Math.round(name.left), checked: mark.textContent.trim() === 'check', after: mark.getBoundingClientRect().left >= name.right };
            }));
            await page.screenshot({ path: 'e2e-out/phase-menu.png' }).catch(() => { });
            await page.locator('.phase-menu-item').nth(5).click();
            await quiet();
            const menu = {
                items, checkPlace, url: new URL(page.url()).pathname, phase: await phaseShown(page), rounds: (await texts(page, '.full-round-text')).slice(0, 2),
                arrows: await page.locator('button:has(mat-icon[fonticon="arrow_back"]), button:has(mat-icon[fonticon="arrow_forward"])').count(), requests: count(log, mark),
            };
            report.eventLanding.phaseMenu = menu;
            check('phase menu: lists every phase, marks the current one with a check after its name, and jumps to a phase that is not next door',
                JSON.stringify(items) === JSON.stringify(Object.values(phaseNames).map(name => name === 'Top 4' ? 'Top 4 check' : name))
                && checkPlace.filter(item => item.checked).length === 1 && checkPlace.every(item => item.after && item.nameLeft === checkPlace[0].nameLeft)
                && menu.url === eventPath + '/1006' && menu.phase === 'Single Elim' && menu.rounds.join() === 'Semi-Final,Final' && menu.arrows === 2
                && !menu.requests.tournament && !menu.requests.entrants, menu);

            // A pool's URL opens its phase at the top of the page, with the search and phase menu showing, never scrolled to the pool (Santi, 2026-11-13)
            const topScroll = {};
            for (const path of ['/1002/2002', '/1005/2005', '/1005/2007']) {
                await page.goto(appUrl + eventPath + path);
                await quiet();
                await page.waitForTimeout(500);
                topScroll[path] = await page.evaluate(() => Math.round(document.querySelector('mat-sidenav-content').scrollTop));
            }
            report.eventLanding.poolTop = topScroll;
            // The pool's link still loads that pool first, and outlines nothing
            const poolFirst = { asked: slicesAsked(log.findLast(r => r.kind === 'poolSlices')?.query ?? '')[0]?.groupId, outlined: await page.locator('.set-arrived').count() };
            report.eventLanding.poolFirst = poolFirst;
            check('bracket URLs: a pool URL asks for its pool first and outlines no set', poolFirst.asked === 2007 && poolFirst.outlined === 0, poolFirst);
            check('bracket URLs: a pool URL opens its phase at the top, never scrolled to the pool', Object.values(topScroll).every(top => top === 0), topScroll);

            // /brackets with no phase, and start.gg's ?filter= form, still open a bracket
            await page.goto(appUrl + eventPath);
            await quiet();
            const noPhase = await phaseShown(page);
            await page.goto(appUrl + eventPath + '?filter=' + encodeURIComponent('{"phaseId":1002,"perPage":10}'));
            await quiet();
            const filtered = await phaseShown(page);
            report.eventLanding.bracketUrls = { noPhase, filtered };
            check('bracket URLs: /brackets opens the first phase and /brackets?filter= opens its phase', noPhase === 'Pools' && filtered === 'Top 4', report.eventLanding.bracketUrls);

            // The sidebar's event link, the tournament page's event link and the Event Link box
            await page.locator('mat-sidenav a[mat-list-item]', { hasText: 'Test Event' }).click();
            await quiet();
            const fromSidebar = await atLanding(page);
            await page.goto(appUrl + '/tournament/test-tourney');
            await quiet();
            await page.locator('.event-name').click();
            await quiet();
            const fromTournament = await atLanding(page);
            await page.locator('.back-link').click();
            await quiet();
            const backToTournament = new URL(page.url()).pathname === '/tournament/test-tourney' && await page.locator('.tournament-name').count() === 1;
            await page.locator('mat-sidenav input').fill('https://www.start.gg/tournament/test-tourney/event/test-event/overview');
            await page.locator('mat-sidenav input').press('Enter');
            await quiet();
            const fromSearch = (await texts(page, '.event-title'))[0] === 'Test Event';
            await page.locator('mat-sidenav input').fill('https://www.start.gg/tournament/test-tourney/event/test-event/brackets/1002/2002');
            await page.locator('mat-sidenav input').press('Enter');
            await quiet();
            const bracketFromSearch = await phaseShown(page) === 'Top 4';
            report.eventLanding.links = { fromSidebar, fromTournament, backToTournament, fromSearch, bracketFromSearch, errors };
            check('event links in the sidebar, the tournament page and the Event Link box open the landing page; a bracket link still opens the bracket',
                fromSidebar && fromTournament && backToTournament && fromSearch && bracketFromSearch && !errors.length, report.eventLanding.links);
        } catch (e) {
            report.eventLanding = { ...report.eventLanding, crashed: String(e.message).slice(0, 300), errors };
            check('event landing page', false, report.eventLanding);
        }
        await context.close();
    }

    // 18. The landing page on a phone: one column, nothing wider than the screen, and a tap on a phase opens it.
    //     An event that hasn't started shows its phases and no standings.
    {
        const landingPath = '/tournament/test-tourney/event/test-event';
        const { context, page, quiet: idle } = await openPage(browser, () => null, { ...devices['Pixel 7'], colorScheme: 'dark' }, { fonts: true });
        const quiet = async ms => { await page.waitForTimeout(400); return idle(ms); };
        try {
            const size = page.viewportSize();
            await page.goto(appUrl + landingPath);
            await quiet();
            await rankImagesSettled(page);
            const layout = await page.evaluate(() => {
                const lefts = [...document.querySelectorAll('.standing')].map(el => Math.round(el.getBoundingClientRect().left));
                const content = document.querySelector('mat-sidenav-content');
                // Nothing in a card (a long ranking, a Discord name) sticks out of it
                const cardsFit = [...document.querySelectorAll('.standing')].every(card => [...card.querySelectorAll('*')].every(el => el.getBoundingClientRect().right <= card.getBoundingClientRect().right + 0.5));
                const rankIcons = [...document.querySelectorAll('.standing-ranking')].map(el => el.querySelector('img') ? 'logo' : 'trophy').join(' ');
                return { cardsFit, rankIcons, oneColumn: lefts.length === 8 && lefts.every(left => left === lefts[0]), fits: content.scrollWidth <= content.clientWidth, sidebarOpen: !!document.querySelector('mat-sidenav.mat-drawer-opened') };
            });
            const cards = await standingsLayout(page);
            report.eventLandingPhone = { layout, cards };
            check('phone: the 8 cards run 1st to 8th down one column, all the same size within 1 px, with the rankings on their own line below the socials',
                cards.every((c, i) => !i || c.top >= cards[i - 1].top + cards[i - 1].height) && sameCards(cards) && rankingsOwnLine(cards), cards);
            check('phone: in each card the 24 px placement, the 52 px picture and the text block are centered top to bottom within 2 px',
                centeredCards(cards), cards.map(c => [c.centers, c.placementSize, c.avatarSize, c.lineLefts]));
            const headingOrder = await page.locator('.section-heading').allInnerTexts();
            check('event landing: Brackets comes before Standings', headingOrder.slice(0, 2).join() === 'Brackets,Standings', headingOrder);
            await page.waitForTimeout(1500);
            await page.screenshot({ path: 'e2e-out/event-landing-phone.png' }).catch(() => { });
            await page.locator('.standings-list').screenshot({ path: 'e2e-out/standings-phone.png' }).catch(() => { });
            await page.locator('.phase-list').screenshot({ path: 'e2e-out/phases-phone.png' }).catch(() => { });
            // A tap on a ranking shows its name, and a tap elsewhere puts it away
            const tooltip = async () => (await page.locator('.mat-mdc-tooltip').allInnerTexts()).join('|').trim();
            await page.locator('.standing-ranking').nth(2).tap();
            await page.waitForTimeout(500);
            const tapped = await tooltip();
            await page.screenshot({ path: 'e2e-out/ranking-tooltip-phone.png' }).catch(() => { });
            await page.locator('.section-heading').first().tap();
            await page.waitForTimeout(500);
            const tappedAway = await tooltip();
            // A tap on the Discord icon copies the username and says which
            await page.evaluate(() => { window.copiedTexts = []; navigator.clipboard.writeText = async text => { window.copiedTexts.push(text); }; });
            await page.locator('button.standing-social').first().tap();
            await page.waitForTimeout(500);
            const discordTapped = [await tooltip(), ...await page.evaluate(() => window.copiedTexts)];
            await page.screenshot({ path: 'e2e-out/discord-copied-phone.png' }).catch(() => { });
            await page.locator('.section-heading').first().tap();
            await page.waitForTimeout(500);
            check('phone: a tap on the Discord icon copies the username and shows "Copied" with the name', JSON.stringify(discordTapped) === '["Copied alpha.gg","alpha.gg"]', discordTapped);
            await page.setViewportSize({ width: size.width, height: 2600 });
            await page.waitForTimeout(300);
            await page.screenshot({ path: 'e2e-out/event-landing-phone-full.png' }).catch(() => { });
            await page.setViewportSize(size);
            await page.locator('.phase-link', { hasText: 'Single Elim, No 3rd Place' }).tap();
            await quiet();
            const opened = new URL(page.url()).pathname === eventPath + '/1007' && (await tags(page)).includes('Alpha');
            await page.locator('.phase-menu-button').tap();
            await page.waitForTimeout(500);
            const menuItems = await page.locator('.phase-menu-item').count();
            await page.screenshot({ path: 'e2e-out/phase-menu-phone.png' }).catch(() => { });
            report.eventLandingPhone = { ...layout, cards, tapped, tappedAway, opened, menuItems };
            check('phone: the landing page is one column that fits the screen, rankings show their logo or the trophy, a tap on a ranking shows its name, a phase opens on tap, and the phase menu opens',
                layout.rankIcons === 'trophy logo trophy logo trophy' && tapped === rankingsOf[1][2].title && tappedAway === '' && layout.oneColumn && layout.fits && layout.cardsFit && !layout.sidebarOpen && opened && menuItems === 8, report.eventLandingPhone);
        } catch (e) {
            report.eventLandingPhone = { crashed: String(e.message).slice(0, 300) };
            check('phone: event landing page', false, report.eventLandingPhone);
        }
        await context.close();
    }
    {
        const upcoming = q => {
            const event = overview(q);
            event.state = 'CREATED';
            event.phases = event.phases.slice(0, 2).map(phase => ({ ...phase, state: 'CREATED' }));
            event.standings = { nodes: [] };
            event.prizingInfo.enablePrizing = false;
            event.rulesMarkdown = null;
            return { data: { event } };
        };
        const { context, page, quiet } = await openPage(browser, q => kindOf(q) === 'overview' ? { body: upcoming(q) } : null, { colorScheme: 'dark' }, { fonts: true });
        try {
            await page.goto(appUrl + '/tournament/test-tourney/event/test-event');
            await quiet();
            report.eventLandingUpcoming = {
                header: (await page.locator('.event-header .meta-row').innerText()).replace(/\s+/g, ' '), standings: await page.locator('.standing').count(),
                phases: await page.locator('.phase-card').count(), headings: await page.locator('.section-heading').allInnerTexts(),
            };
            await page.waitForTimeout(1500);
            await page.screenshot({ path: 'e2e-out/event-landing-upcoming.png' }).catch(() => { });
            check('event landing: an event that has not started shows its phases, no standings, and no default prizing',
                report.eventLandingUpcoming.header.includes('Upcoming') && report.eventLandingUpcoming.standings === 0 && report.eventLandingUpcoming.phases === 2
                && report.eventLandingUpcoming.headings.join() === 'Brackets', report.eventLandingUpcoming);
        } catch (e) {
            report.eventLandingUpcoming = { crashed: String(e.message).slice(0, 300) };
            check('event landing: an event that has not started', false, report.eventLandingUpcoming);
        }
        await context.close();
    }

    // 19. start.gg refuses the overview for being too big: the page asks again with less each time
    //     (socials and rankings go first, then the sets behind "Lost to").
    {
        report.eventLandingTooComplex = {};
        for (const refusals of [1, 2]) {
            let asked = 0;
            const { context, page, log, quiet } = await openPage(browser, q => kindOf(q) === 'overview' && ++asked <= refusals ? tooComplex : null, { colorScheme: 'dark' });
            try {
                await page.goto(appUrl + '/tournament/test-tourney/event/test-event');
                await quiet();
                const shown = await standingsShown(page);
                const result = report.eventLandingTooComplex[`refused${refusals}`] = {
                    requests: count(log), asked: overviewQueries(log).map(detailsAsked), standings: shown.length, lostTo: shown.filter(s => s.lostTo).length,
                    extras: shown.filter(s => s.extrasRow).length, phases: await page.locator('.phase-card').count(), snack: await snackText(page),
                };
                if (refusals === 1) check('event landing: a refused overview is asked again without socials and rankings, and still shows who each lost to',
                    JSON.stringify(result.asked) === JSON.stringify(['sets socials rankings', 'sets']) && result.standings === 8 && result.lostTo === 7 && result.extras === 0 && result.phases === 8, result);
                else check('event landing: an overview refused twice ends as the plain top 8 and phases',
                    JSON.stringify(result.asked) === JSON.stringify(['sets socials rankings', 'sets', '']) && result.standings === 8 && result.lostTo === 0 && result.extras === 0 && result.phases === 8, result);
            } catch (e) {
                check(`event landing: overview refused ${refusals} times`, false, String(e.message).slice(0, 300));
            }
            await context.close();
        }
    }

    // 20. A teams event: who each team lost to, and no socials or rankings, which are not asked for
    {
        const teamOf = name => name.replace('SPN | ', '') + ' / Partner ' + name.at(-1);
        const teams = q => {
            const event = overview(q);
            event.type = 5;
            event.standings.nodes.forEach(({ entrant }) => {
                entrant.name = teamOf(entrant.name);
                entrant.participants = [entrant.participants[0], { id: entrant.id + 200, user: null }];
                entrant.paginatedSets?.nodes.forEach(set => {
                    if (set.displayScore && set.displayScore !== 'DQ') set.displayScore = set.displayScore.replace(/^(.+) (\d+) - (.+) (\d+)$/, (_, a, x, b, y) => `${teamOf(a)} ${x} - ${teamOf(b)} ${y}`);
                });
            });
            return { data: { event } };
        };
        const tournament = q => {
            const body = answer(q);
            body.data.tournament.events[0].type = 5;
            return body;
        };
        const { context, page, log, quiet } = await openPage(browser, q => kindOf(q) === 'overview' ? { body: teams(q) } : kindOf(q) === 'tournament' ? { body: tournament(q) } : null, { colorScheme: 'dark' }, { fonts: true });
        try {
            await page.setViewportSize({ width: 1280, height: 1100 });
            await page.goto(appUrl + '/tournament/test-tourney/event/test-event');
            await quiet();
            const shown = await standingsShown(page);
            report.eventLandingTeams = { requests: count(log), asked: overviewQueries(log).map(detailsAsked), names: shown.map(s => s.name), lostTo: shown.map(s => s.lostTo), extras: shown.filter(s => s.extrasRow).length };
            await page.waitForTimeout(1500);
            await page.locator('.standings-list').screenshot({ path: 'e2e-out/standings-teams.png' }).catch(() => { });
            check('event landing: a teams event shows who each team lost to, and asks for no socials or rankings',
                report.eventLandingTeams.requests.total === 2 && JSON.stringify(report.eventLandingTeams.asked) === JSON.stringify(['sets'])
                && report.eventLandingTeams.names[0] === '1st Alpha / Partner a' && report.eventLandingTeams.extras === 0
                && JSON.stringify(report.eventLandingTeams.lostTo.slice(0, 5)) === JSON.stringify(['', 'Lost to: Alpha / Partner a ×2', 'Lost to: XYZ | Player 30 / Partner 0, Bravo / Partner o', 'Lost to: DQ, Charlie / Partner e', 'Lost to: A - B | Player 31 / Partner 1, Charlie / Partner e']), report.eventLandingTeams);
        } catch (e) {
            report.eventLandingTeams = { crashed: String(e.message).slice(0, 300) };
            check('event landing: a teams event', false, report.eventLandingTeams);
        }
        await context.close();
    }

    // Logging in is optional: a button in the header on desktop and in the menu on a phone, where the
    // menu lies over the page. Every page ends with the credit to start.gg and a link to /privacy.
    {
        report.loginUi = {};
        const menuButton = 'mat-toolbar button:has(mat-icon:text("menu"))';
        const visibleText = async locator => (await locator.isVisible().catch(() => false)) ? (await locator.innerText()).replace(/\s+/g, ' ').trim() : null;
        // The Material icon font is blocked here, so an icon's name is in the text: "login Log in with start.gg"
        const label = text => text?.replace(/^(login|logout)\s*/, '') ?? null;
        for (const loggedIn of [false, true]) {
            const state = loggedIn ? 'logged in' : 'logged out';
            const want = loggedIn ? 'Log out' : 'Log in with start.gg';
            const [mine, other] = loggedIn ? ['logout', 'login'] : ['login', 'logout'];
            try {
                const { context, page } = await openPage(browser, () => null, { viewport: { width: 1280, height: 900 } }, { loggedIn });
                await page.goto(appUrl + '/');
                await page.waitForTimeout(800);
                const desktop = {
                    button: label(await visibleText(page.locator(`mat-toolbar .header-${mine}`))),
                    otherButton: await page.locator(`mat-toolbar .header-${other}`).count(),
                    menuButton: await page.locator(menuButton).count(),
                    inMenu: await page.locator('mat-sidenav .sidenav-account').count(),
                    discord: await page.locator('mat-toolbar').getByText('discord', { exact: false }).count(),
                    sidenavMode: await page.locator('mat-sidenav').evaluate(el => el.classList.contains('mat-drawer-side') ? 'side' : 'over'),
                    contentLeft: await page.locator('mat-sidenav-content').evaluate(el => Math.round(el.getBoundingClientRect().left)),
                };
                report.loginUi[`desktop, ${state}`] = desktop;
                check(`desktop, ${state}: the header has "${want}" and no Discord button, and the sidebar stays beside the page`,
                    desktop.button === want && !desktop.otherButton && !desktop.menuButton && !desktop.inMenu && !desktop.discord && desktop.sidenavMode === 'side' && desktop.contentLeft >= 250 && desktop.contentLeft <= 252, desktop);
                await context.close();
            } catch (e) {
                check(`desktop, ${state}: header`, false, String(e.message).slice(0, 300));
            }

            try {
                const { context, page } = await openPage(browser, () => null, devices['Pixel 7'], { loggedIn });
                await page.goto(appUrl + '/');
                await page.waitForTimeout(800);
                const inHeader = await page.locator('mat-toolbar .header-auth').count();
                await page.locator(menuButton).click();
                await page.waitForTimeout(700);
                const phone = await page.evaluate(() => {
                    const box = el => el?.getBoundingClientRect();
                    const sidenav = document.querySelector('mat-sidenav');
                    const account = box(document.querySelector('mat-sidenav .sidenav-account button'));
                    return {
                        opened: sidenav.classList.contains('mat-drawer-opened'),
                        mode: sidenav.classList.contains('mat-drawer-over') ? 'over' : 'side',
                        backdrop: !!document.querySelector('.mat-drawer-backdrop.mat-drawer-shown'),
                        // The backdrop dims the page: black, never Material's dark-theme white
                        backdropColor: getComputedStyle(document.querySelector('.mat-drawer-backdrop') ?? document.body).backgroundColor,
                        contentLeft: Math.round(box(document.querySelector('mat-sidenav-content')).left),
                        contentWidth: Math.round(box(document.querySelector('mat-sidenav-content')).width),
                        windowWidth: innerWidth,
                        pageWidth: document.documentElement.scrollWidth,
                        // The button is on screen, inside the menu
                        buttonOnScreen: !!account && account.top >= 0 && account.bottom <= innerHeight && account.left >= 0 && account.right <= box(sidenav).right + 1,
                        // The search box didn't take focus, which would open the keyboard
                        focusedInput: document.activeElement?.tagName === 'INPUT',
                    };
                });
                phone.inHeader = inHeader;
                phone.button = label(await visibleText(page.locator(`mat-sidenav .menu-${mine}`)));
                phone.otherButton = await page.locator(`mat-sidenav .menu-${other}`).count();
                // A tap on the page beside the menu closes it
                await page.mouse.click(phone.windowWidth - 30, 400);
                await page.waitForTimeout(700);
                phone.closedByBackdrop = await page.locator('mat-sidenav.mat-drawer-opened').count() === 0;
                report.loginUi[`phone, ${state}`] = phone;
                check(`phone, ${state}: the menu has "${want}" and the header does not`, phone.button === want && !phone.otherButton && !phone.inHeader && phone.buttonOnScreen, phone);
                check(`phone, ${state}: the menu's backdrop dims the page instead of turning it white`, /^rgba\(0, 0, 0, 0\.\d+\)$/.test(phone.backdropColor), phone.backdropColor);
                check(`phone, ${state}: the menu lies over the page with a backdrop, does not push the page sideways or focus the search box, and a tap beside it closes it`,
                    phone.opened && phone.mode === 'over' && phone.backdrop && phone.contentLeft === 0 && phone.contentWidth === phone.windowWidth && phone.pageWidth <= phone.windowWidth
                    && !phone.focusedInput && phone.closedByBackdrop, phone);
                await context.close();
            } catch (e) {
                check(`phone, ${state}: menu`, false, String(e.message).slice(0, 300));
            }
        }

        // The credit: no footer on any page, and "Data from start.gg · Privacy" at the bottom of the menu, in both layouts
        const pages = { home: '/', bracket: eventPath + '/1001', tournament: '/tournament/test-tourney', 'event landing': '/tournament/test-tourney/event/test-event', privacy: '/privacy' };
        for (const [size, device] of [['desktop', { viewport: { width: 1280, height: 900 } }], ['phone', devices['Pixel 7']]]) {
            const { context, page, quiet } = await openPage(browser, () => null, device);
            const openMenu = async () => {
                if (size !== 'phone') return;
                await page.locator('button[aria-label="Menu"]').click();
                await page.waitForTimeout(500);
            };
            for (const [name, path] of Object.entries(pages)) {
                try {
                    await page.goto(appUrl + path);
                    await quiet(800);
                    await openMenu();
                    const credit = await page.evaluate(() => {
                        const content = document.querySelector('mat-sidenav-content');
                        const el = document.querySelector('mat-sidenav .sidenav-credit');
                        if (!el) return { footer: !!content.querySelector('footer') };
                        const menu = document.querySelector('mat-sidenav .sidenav-div');
                        menu.scrollTo({ top: menu.scrollHeight, behavior: 'instant' });
                        const box = el.getBoundingClientRect(), side = document.querySelector('mat-sidenav').getBoundingClientRect();
                        return {
                            footer: !!content.querySelector('footer'),
                            text: el.innerText.replace(/\s+/g, ' ').trim(),
                            links: [...el.querySelectorAll('a')].map(a => `${a.innerText.trim()}|${a.getAttribute('href')}`),
                            inMenu: box.left >= side.left - 1 && box.right <= side.right + 1 && box.bottom <= side.bottom + 1 && box.height > 0,
                            fromBottom: Math.round(side.bottom - box.bottom),
                            pageWidth: document.documentElement.scrollWidth, windowWidth: innerWidth,
                        };
                    });
                    report.loginUi[`credit, ${size}, ${name}`] = credit;
                    check(`${size}, ${name}: no footer on the page; the menu ends with "Data from start.gg" and a Privacy link, and nothing overflows sideways`,
                        !credit.footer && credit.text === 'Data from start.gg · Privacy' && JSON.stringify(credit.links) === '["start.gg|https://www.start.gg","Privacy|/privacy"]'
                        && credit.inMenu && credit.fromBottom <= 2 && credit.pageWidth <= credit.windowWidth, credit);
                } catch (e) {
                    check(`${size}, ${name}: credit in the menu`, false, String(e.message).slice(0, 300));
                }
            }

            // The privacy page, reached from the menu's link
            try {
                await page.goto(appUrl + '/');
                await quiet(800);
                await openMenu();
                await page.locator('.sidenav-credit a', { hasText: 'Privacy' }).click();
                await page.waitForTimeout(600);
                const privacy = await page.evaluate(() => {
                    const article = document.querySelector('app-privacy');
                    return {
                        url: location.pathname,
                        heading: article?.querySelector('h1')?.innerText,
                        text: article?.innerText.replace(/\s+/g, ' ') ?? '',
                        links: [...(article?.querySelectorAll('a') ?? [])].map(a => a.getAttribute('href')),
                    };
                });
                const said = ['Last updated November 13, 2026', 'Message Fable on Discord', 'your browser remembers the choice', 'Logging in is optional', 'user.identity', 'session cookie', 'Logging out deletes', 'a few seconds to a few minutes', 'No analytics and no ads'].filter(t => !privacy.text.includes(t));
                report.loginUi[`privacy, ${size}`] = { url: privacy.url, heading: privacy.heading, links: privacy.links, missing: said };
                check(`${size}: the menu's Privacy link opens /privacy, which says what the site keeps and links to start.gg`,
                    privacy.url === '/privacy' && privacy.heading === 'Privacy' && !said.length
                    && JSON.stringify(privacy.links) === '["https://www.start.gg"]', report.loginUi[`privacy, ${size}`]);
            } catch (e) {
                check(`${size}: privacy page`, false, String(e.message).slice(0, 300));
            }
            await context.close();
        }
    }

    // 23. Light and dark. The page is dark by default, even on a device that prefers light. The header's
    //     button switches, the choice is there on the next load before the app's scripts run, and
    //     text keeps WCAG AA contrast (4.5 to 1) on its background in both themes.
    {
        const { context, page, quiet } = await openPage(browser, () => null, { colorScheme: 'light', viewport: { width: 1280, height: 1000 } }, { fonts: true });
        try {
            const state = () => page.evaluate(() => {
                const rgb = color => color.match(/[\d.]+/g).map(Number);
                const luminance = color => {
                    const [r, g, b] = rgb(color).map(c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
                    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
                };
                const contrast = (text, background) => {
                    const [a, b] = [luminance(text), luminance(background)].sort((x, y) => y - x);
                    return Math.round((a + 0.05) / (b + 0.05) * 100) / 100;
                };
                const style = selector => { const el = document.querySelector(selector); return el ? getComputedStyle(el) : null; };
                // A text's contrast on a background (its own if none is named), or null if the page doesn't show it
                const of = (text, background = text) => style(text) && style(background) ? contrast(style(text).color, style(background).backgroundColor) : null;
                return {
                    theme: document.documentElement.getAttribute('data-theme'),
                    stored: localStorage.getItem('bgg-theme'),
                    label: document.querySelector('.theme-toggle')?.getAttribute('aria-label'),
                    page: getComputedStyle(document.body).backgroundColor,
                    card: style('.standing').backgroundColor,
                    contrast: {
                        pageText: contrast(style('mat-sidenav-content').color, getComputedStyle(document.body).backgroundColor),
                        cardText: of('.standing'),
                        cardMutedText: of('.standing-lost-to', '.standing'),
                        cardSponsor: of('.standing-sponsor', '.standing'),
                        firstPlace: of('.standing .placement-1', '.standing'),
                        secondPlace: of('.standing .placement-2', '.standing'),
                        thirdPlace: of('.standing .placement-3', '.standing'),
                        phaseName: of('.phase-name', '.phase-card'),
                        activeChip: of('.state-chip.state-active'),
                        header: of('mat-toolbar'),
                    },
                };
            });
            const readable = (contrast, least) => Object.values(contrast).every(ratio => ratio === null || ratio >= least);
            const scripts = /\.js(\?.*)?$/;
            const block = route => route.abort();
            await page.goto(appUrl + '/tournament/test-tourney/event/test-event');
            await quiet();
            const first = await state();
            await page.locator('.theme-toggle').click();
            const switched = await state();

            // The next load, with the app's scripts blocked: only index.html's own script can have set the theme
            await page.route(scripts, block);
            await page.reload();
            const beforeScripts = await page.evaluate(() => ({ theme: document.documentElement.getAttribute('data-theme'), background: getComputedStyle(document.documentElement).backgroundColor }));
            await page.unroute(scripts, block);
            await page.reload();
            await quiet();
            const reloaded = await state();
            await page.locator('.theme-toggle').click();
            const back = await state();
            report.theme = { first, switched, beforeScripts, reloaded, back };
            check('the page is dark by default on a device that prefers light',
                first.theme === 'dark' && first.stored === null && first.page === 'rgb(48, 48, 48)' && first.card === 'rgb(63, 63, 63)' && first.label === 'Switch to light mode', first);
            check("the header's button switches to the light theme and remembers it",
                switched.theme === 'light' && switched.stored === 'light' && switched.page === 'rgb(243, 244, 246)' && switched.card === 'rgb(255, 255, 255)' && switched.label === 'Switch to dark mode', switched);
            check("a chosen light theme is set before the app's scripts run, so the page never starts dark",
                beforeScripts.theme === 'light' && beforeScripts.background === 'rgb(243, 244, 246)' && reloaded.theme === 'light' && reloaded.page === switched.page, { beforeScripts, reloaded });
            check('the button switches back to dark', back.theme === 'dark' && back.stored === 'dark' && back.page === first.page && back.card === first.card, back);
            check('light theme: text has at least 4.5 to 1 contrast on its background', readable(switched.contrast, 4.5), switched.contrast);
            // The dark theme's red header, green chip and bronze 3rd place keep the colors they had before the
            // light theme (4.25, 3.2 and 3.35 to 1)
            const { header, activeChip, thirdPlace, ...darkText } = first.contrast;
            check('dark theme: text has at least 4.5 to 1 contrast on its background', readable(darkText, 4.5), first.contrast);
        } catch (e) {
            report.theme = { crashed: String(e.message).slice(0, 300) };
            check('light and dark themes', false, report.theme);
        }
        await context.close();
    }
    // 24. The set dialog. Its top line names the phase, event and tournament; the score is plain numbers
    //     with an arrow at the winner; the players' X and Twitch arrive from one small request when it
    //     opens; a YouTube video is a thumbnail until tapped, then YouTube's no-cookie player (allowed by
    //     the server's Content-Security-Policy); and the footer has the start time and the stream.
    //     Also a disqualification, sets not played yet, the light theme and the phone's bottom sheet,
    //     which drags down to close.
    {
        const character = name => ({ name, images: [{ type: 'stockIcon', url: `https://icons.test/${name}.svg` }] });
        const pick = (entrantId, name) => ({ entrant: { id: entrantId }, character: character(name) });
        // Pool 2001 with more to show: the grand final (Alpha 3 - Bravo 1) has its games, with picks out
        // of order, a character switch and a game without a stage. Set 101 has a video that isn't on
        // YouTube, set 102 is a disqualification, set 103's video has no sharp thumbnail, and set 105's
        // "video" is not a web link.
        const dress = body => {
            for (const set of body.data.phaseGroup.sets.nodes) {
                if (set.id === 106) set.games = [
                    { winnerId: 1, stage: { name: 'Battlefield' }, selections: [pick(2, 'Sheik'), pick(1, 'Fox')] },
                    // Bravo's side picks Sheik twice in one game, as a doubles team whose players both play her
                    { winnerId: 2, stage: { name: 'Dream Land' }, selections: [pick(1, 'Fox'), pick(2, 'Sheik'), pick(2, 'Sheik')] },
                    { winnerId: 1, stage: null, selections: [pick(1, 'Falco'), pick(2, 'Sheik')] },
                    { winnerId: 1, stage: { name: 'Final Destination' }, selections: [pick(1, 'Falco'), pick(2, 'Sheik')] },
                ];
                if (set.id === 101) Object.assign(set, { totalGames: 3, vodUrl: 'https://www.twitch.tv/videos/123456' });
                if (set.id === 102) set.displayScore = 'DQ';
                if (set.id === 103) set.vodUrl = 'https://youtu.be/nomaxres001';
                if (set.id === 105) set.vodUrl = 'javascript:alert(1)';
            }
            return body;
        };
        // The details of set 101 fail
        const respond = q => kindOf(q) === 'sets' && q.includes('phaseGroup(id: 2001)') ? { body: dress(answer(q)) }
            : kindOf(q) === 'setDetails' && /set\(id: "?101"?\)/.test(q) ? { status: 500, body: { errors: [{ message: 'no details today' }] } } : null;
        const icons = page => page.route('https://icons.test/**', route => route.fulfill({ status: 200, contentType: 'image/svg+xml',
            body: `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="14" fill="${route.request().url().includes('Sheik') ? '#7d8fd6' : route.request().url().includes('Falco') ? '#4a6fd0' : '#d98b2b'}"/></svg>` }));

        // What the open dialog shows
        const shown = page => page.locator('mat-dialog-container').evaluate(dialog => {
            const all = (selector, root = dialog) => [...root.querySelectorAll(selector)];
            const text = (selector, root = dialog) => (root.querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
            const arrow = dialog.querySelector('.arrow');
            return {
                crumbs: text('.crumbs'), title: text('.round-name'), chip: text('.chip'), chipProjected: !!dialog.querySelector('.chip.projected'),
                players: all('.player').map(player => ({
                    names: all('.name', player).map(name => name.textContent.trim()), sponsor: text('.sponsor', player),
                    result: ['won', 'lost', 'unknown', 'is-projected'].filter(name => player.classList.contains(name)).join(' '),
                    winner: !!player.querySelector('.wintag'), seed: text('.seed', player), used: all('.used img', player).map(image => image.alt),
                    usedBelowSeed: !player.querySelector('.used') || player.querySelector('.used').getBoundingClientRect().top >= (player.querySelector('.meta')?.getBoundingClientRect().bottom ?? 0) - 0.5,
                    avatars: all('.avatar', player).map(avatar => avatar.querySelector('img') ? 'picture' : avatar.textContent.trim()),
                    links: all('.links a', player).map(link => `${link.getAttribute('aria-label')}|${link.href}`),
                })),
                scores: all('.num').map(score => score.textContent.trim()),
                scoreBoxes: all('.num').map(score => getComputedStyle(score).backgroundColor + ' ' + getComputedStyle(score).borderTopWidth),
                arrow: { icon: arrow.textContent.trim(), nudge: getComputedStyle(arrow).transform },
                caption: text('.bestof'),
                video: {
                    thumbnail: dialog.querySelector('.vplayer img')?.getAttribute('src') ?? null,
                    frame: dialog.querySelector('.vplayer iframe')?.getAttribute('src') ?? null,
                    links: all('.pmeta a').map(link => `${link.textContent.replace('open_in_new', '').trim()}|${link.href}`),
                },
                games: all('.game').map(game => `${text('.g', game)}, ${text('.st', game) || 'no stage line'}: ` + all('.side', game).map(side =>
                    all('.char img', side).map(image => image.alt).join('+') + (side.querySelector('.sw') ? ' (switch)' : '') + (side.querySelector('.won') && side.classList.contains('win') ? ' ✓' : '')).join(' | ')),
                note: text('.note > span:last-child'),
                foot: dialog.querySelector('.foot') ? { time: text('.foot .time').replace(/^schedule\s*/, ''), stream: text('.foot .stream'), streamLink: dialog.querySelector('a.stream')?.href ?? null } : null,
                startggLinks: all('a[href*="start.gg"]').length,
                mentionsStartgg: /start\.gg/i.test(dialog.textContent),
            };
        });
        // The dialog's colors, and how its text reads on them: each text's contrast with what is behind it
        const colors = page => page.locator('mat-dialog-container').evaluate(dialog => {
            const parse = color => { const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number); return { r, g, b, a }; };
            const over = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 });
            const luminance = ({ r, g, b }) => {
                const [x, y, z] = [r, g, b].map(c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
                return 0.2126 * x + 0.7152 * y + 0.0722 * z;
            };
            const surface = parse(getComputedStyle(dialog.querySelector('app-set')).backgroundColor);
            const inset = parse(getComputedStyle(dialog.querySelector('.game')).backgroundColor);
            const contrast = (selector, background) => {
                const el = dialog.querySelector(selector);
                if (!el) return null;
                const [a, b] = [luminance(over(parse(getComputedStyle(el).color), background)), luminance(background)].sort((x, y) => y - x);
                return Math.round((a + 0.05) / (b + 0.05) * 100) / 100;
            };
            return {
                surface: getComputedStyle(dialog.querySelector('app-set')).backgroundColor,
                panel: getComputedStyle(dialog.querySelector('.mat-mdc-dialog-surface')).backgroundColor,
                contrast: {
                    crumbs: contrast('.crumbs', surface), title: contrast('.title', surface), winnerName: contrast('.player.won .name', surface), loserName: contrast('.player.lost .name', surface),
                    seed: contrast('.seed', surface), winnerTag: contrast('.wintag', surface), score: contrast('.num', surface), caption: contrast('.bestof', surface),
                    gameLabel: contrast('.mid .g', inset), stage: contrast('.mid .st', inset), losingCharacter: contrast('.side:not(.win) .cname', inset), footer: contrast('.foot', surface), footerStream: contrast('.foot b', surface),
                },
            };
        });
        const readable = contrast => Object.values(contrast).every(ratio => ratio !== null && ratio >= 4.5);
        const open = async (page, setId) => {
            await page.locator(`.set[data-set-id="${setId}"]`).click();
            await page.locator('mat-dialog-container .set-dialog').waitFor();
        };
        const close = async page => {
            await page.keyboard.press('Escape');
            await page.locator('mat-dialog-container').waitFor({ state: 'detached' });
        };
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const video = 'testvideo01';
        report.setDialog = {};

        // Desktop, dark
        {
            const { context, page, log, quiet, outside } = await openPage(browser, respond, { viewport: { width: 1280, height: 1000 } }, { fonts: true });
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push(message.text().slice(0, 200)); });
            try {
                await icons(page);
                await page.goto(appUrl + eventPath + '/1001');
                await quiet();
                const mark = log.length;
                await open(page, 106);
                await quiet(600);
                await page.waitForFunction(() => [...document.querySelectorAll('mat-dialog-container img')].every(image => image.complete), null, { timeout: 5000 }).catch(() => { });
                const full = await shown(page);
                const dark = await colors(page);
                const requests = count(log, mark);
                const beforeTap = [...outside];
                await page.screenshot({ path: 'e2e-out/set-dialog-desktop-dark.png' }).catch(() => { });
                report.setDialog.full = { ...full, requests, beforeTap, dark };

                check('set dialog: the phase, event and tournament above the round, with the set\'s state',
                    full.crumbs === 'Pools · Test Event · Test Tourney' && full.title === 'Grand Final' && full.chip === 'Completed', full);
                check('set dialog: each player\'s name, picture or initial, Winner badge, seed, and characters on their own line below, one for each player who played one at once',
                    same(full.players.map(({ links, ...player }) => player), [
                        { names: ['Alpha'], sponsor: '', result: 'won', winner: true, seed: 'Seed 1', used: ['Fox', 'Falco'], usedBelowSeed: true, avatars: ['A'] },
                        { names: ['Bravo'], sponsor: '', result: 'lost', winner: false, seed: 'Seed 2', used: ['Sheik', 'Sheik'], usedBelowSeed: true, avatars: ['picture'] },
                    ]), full.players);
                check('set dialog: one small request on open brings X and Twitch, with no link to a start.gg profile',
                    requests.total === 1 && requests.setDetails === 1 && same(full.players.map(player => player.links), [['X: AlphaSSB|https://x.com/AlphaSSB', 'Twitch: AlphaTV|https://twitch.tv/AlphaTV'], []])
                    && full.startggLinks === 0 && !full.mentionsStartgg, { requests, links: full.players.map(player => player.links) });
                check('set dialog: plain numbers with no box, the arrow at the winner and nudged 1 px toward them, and "Final · Best of 5" under it',
                    same(full.scores, ['3', '1']) && full.scoreBoxes.every(box => box === 'rgba(0, 0, 0, 0) 0px') && full.arrow.icon === 'arrow_left' && full.arrow.nudge === 'matrix(1, 0, 0, 1, -1, 0)'
                    && full.caption === 'Final · Best of 5', { scores: full.scores, boxes: full.scoreBoxes, arrow: full.arrow, caption: full.caption });
                check('set dialog: every game with its characters, stage and a check on the winning side',
                    same(full.games, ['Game 1, Battlefield: Fox ✓ | Sheik', 'Game 2, Dream Land: Fox | Sheik+Sheik ✓', 'Game 3, Stage not reported: Falco ✓ | Sheik', 'Game 4, Final Destination: Falco ✓ | Sheik']) && full.note === '', full.games);
                // The tournament's own time zone (America/Los_Angeles) with its name, whatever the browser's zone.
                // The dialog adds the year once it isn't the current one (the set is from 2026).
                check('set dialog: the footer has the start time in the tournament\'s time zone, and the stream with its link, and nothing about start.gg',
                    full.foot?.time === `Fri, Nov 6${new Date().getFullYear() === 2026 ? '' : ', 2026'} · 2:20 PM PST` && full.foot.stream === 'Streamed on teststream (Twitch)' && full.foot.streamLink === 'https://twitch.tv/teststream', full.foot);
                check('set dialog: a YouTube video shows its thumbnail, and nothing else loads from YouTube before a tap',
                    full.video.thumbnail === `https://i.ytimg.com/vi/${video}/maxresdefault.jpg` && full.video.frame === null && same(beforeTap, [`https://i.ytimg.com/vi/${video}/maxresdefault.jpg`]) && same(full.video.links, []), { video: full.video, beforeTap });
                check('set dialog, dark: the dialog\'s own surface color and readable text (4.5 to 1)', dark.surface === 'rgb(66, 66, 66)' && dark.panel === dark.surface && readable(dark.contrast), dark);

                // A tap loads YouTube's player, at the video's start time, in the thumbnail's place
                const box = await page.locator('.vplayer').boundingBox();
                await page.locator('.vplayer').click();
                await page.locator('.vplayer iframe').waitFor();
                await page.waitForTimeout(800);
                const playing = { ...(await shown(page)).video, loaded: outside.slice(beforeTap.length), frames: page.frames().map(frame => frame.url()).filter(url => url.includes('youtube')),
                    sameBox: same(box, await page.locator('.vplayer').boundingBox()), fullWidth: Math.round(box.width) === Math.round((await page.locator('mat-dialog-container').boundingBox()).width) };
                await page.screenshot({ path: 'e2e-out/set-dialog-desktop-dark-playing.png' }).catch(() => { });
                const player = `https://www.youtube-nocookie.com/embed/${video}?autoplay=1&start=90`;
                report.setDialog.playing = playing;
                check('set dialog: a tap swaps the thumbnail for YouTube\'s no-cookie player, which the page\'s Content-Security-Policy lets load',
                    playing.frame === player && playing.thumbnail === null && same(playing.loaded, [player]) && same(playing.frames, [player]) && playing.sameBox && playing.fullWidth && !errors.length, { playing, errors });

                // Opened again: the details are reused, and the video is a thumbnail again
                await close(page);
                await open(page, 106);
                await quiet(600);
                const again = await shown(page);
                report.setDialog.again = { requests: count(log, mark), links: again.players[0].links, video: again.video };
                check('set dialog: opening the same set again asks for nothing new', count(log, mark).total === 1 && again.players[0].links.length === 2 && again.video.frame === null, report.setDialog.again);
                await close(page);

                // The right-hand side won: the arrow points right, nudged the other way
                await open(page, 104);
                const right = await shown(page);
                report.setDialog.rightWinner = { scores: right.scores, arrow: right.arrow, players: right.players.map(player => player.result), foot: right.foot };
                check('set dialog: when the right side won, the arrow points right, nudged 1 px that way; with no time or stream there is no footer, and a score-only set has no note',
                    same(right.scores, ['0', '2']) && right.arrow.icon === 'arrow_right' && right.arrow.nudge === 'matrix(1, 0, 0, 1, 1, 0)' && same(right.players.map(player => player.result), ['lost', 'won']) && right.foot === null
                    && right.note === '', report.setDialog.rightWinner);
                await close(page);

                // A disqualification
                await open(page, 102);
                const dq = await shown(page);
                await page.screenshot({ path: 'e2e-out/set-dialog-dq.png' }).catch(() => { });
                report.setDialog.dq = { scores: dq.scores, arrow: dq.arrow, caption: dq.caption, note: dq.note, chip: dq.chip };
                check('set dialog: a disqualification shows a check and DQ, with a line saying who advances',
                    same(dq.scores, ['check', 'DQ']) && dq.arrow.icon === 'arrow_left' && dq.caption === 'Disqualification' && dq.note === 'Charlie was disqualified. Bravo advances without playing.' && dq.chip === 'Completed', report.setDialog.dq);
                await close(page);

                // A video that isn't on YouTube is only a link, and the failed details hide the icons without a message
                await open(page, 101);
                await quiet(600);
                const other = await shown(page);
                report.setDialog.otherVideo = { video: other.video, links: other.players.map(player => player.links), caption: other.caption, snackbar: await snackText(page), errors: [...errors] };
                check('set dialog: a video elsewhere is an "Open video" link, and when the accounts can\'t be loaded the icons stay away with no error',
                    same(other.video, { thumbnail: null, frame: null, links: ['Open video|https://www.twitch.tv/videos/123456'] }) && other.players.every(player => !player.links.length)
                    && other.caption === 'Final · Best of 3' && !/details|error/i.test(report.setDialog.otherVideo.snackbar) && !errors.length, report.setDialog.otherVideo);
                await close(page);

                // A video without the sharp thumbnail falls back to the one every video has
                const seen = outside.length;
                await open(page, 103);
                await page.waitForFunction(() => document.querySelector('.vplayer img')?.getAttribute('src')?.includes('hqdefault'), null, { timeout: 5000 }).catch(() => { });
                const fallback = { thumbnail: (await shown(page)).video.thumbnail, asked: outside.slice(seen) };
                await close(page);
                // And a "video" that is not a web link shows nothing
                await open(page, 105);
                const notALink = (await shown(page)).video;
                await close(page);
                report.setDialog.thumbnails = { fallback, notALink };
                check('set dialog: a video without a sharp thumbnail shows the standard one, and a video that is not a web link shows nothing',
                    fallback.thumbnail === 'https://i.ytimg.com/vi/nomaxres001/hqdefault.jpg' && same(fallback.asked, ['https://i.ytimg.com/vi/nomaxres001/maxresdefault.jpg', 'https://i.ytimg.com/vi/nomaxres001/hqdefault.jpg'])
                    && same(notALink, { thumbnail: null, frame: null, links: [] }), report.setDialog.thumbnails);
            } catch (e) {
                report.setDialog.crashed = String(e.message).slice(0, 300);
                check('the set dialog on desktop', false, { crashed: report.setDialog.crashed, errors });
            }
            await context.close();
        }

        // Sets not played yet (the single elimination phase's final and 3rd place match), as they are and projected
        for (const projected of [false, true]) {
            const { context, page, quiet } = await openPage(browser, () => null, { viewport: { width: 1280, height: 1000 } }, { fonts: true });
            if (projected) await context.addInitScript(() => localStorage.setItem('showProjected', 'true'));
            const errors = [];
            page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
            const key = projected ? 'projected' : 'unplayed';
            try {
                await page.goto(appUrl + eventPath + '/1006');
                await quiet();
                await open(page, 803);
                await quiet(600);
                const final = await shown(page);
                await page.screenshot({ path: `e2e-out/set-dialog-${key}.png` }).catch(() => { });
                await close(page);
                await open(page, 804);
                const third = await shown(page);
                await close(page);
                const brief = set => ({ crumbs: set.crumbs, title: set.title, chip: set.chip, chipProjected: set.chipProjected, names: set.players.map(player => player.names.join()), results: set.players.map(player => player.result),
                    avatars: set.players.map(player => player.avatars.join()), scores: set.scores, arrow: set.arrow.icon, caption: set.caption, note: set.note, games: set.games.length, foot: set.foot, video: set.video.thumbnail });
                report.setDialog[key] = { final: brief(final), third: brief(third), errors };
                const empty = { scores: ['–', '–'], arrow: '', games: 0, foot: null, video: null };
                const want = projected ? {
                    final: { crumbs: 'Single Elim · Test Event · Test Tourney', title: 'Final', chip: 'Projected', chipProjected: true, names: ['Alpha', 'Bravo'], results: ['is-projected', 'is-projected'], avatars: ['A', 'picture'],
                        ...empty, caption: 'Projected', note: '' },
                    third: { crumbs: 'Single Elim · Test Event · Test Tourney', title: '3rd Place Tiebreak', chip: 'Projected', chipProjected: true, names: ['Charlie', 'Delta'], results: ['is-projected', 'is-projected'], avatars: ['C', 'D'],
                        ...empty, caption: 'Projected', note: '' },
                } : {
                    final: { crumbs: 'Single Elim · Test Event · Test Tourney', title: 'Final', chip: 'Not started', chipProjected: false, names: ['Winner of Semi-Final', 'Winner of Semi-Final'], results: ['unknown', 'unknown'], avatars: ['?', '?'],
                        ...empty, caption: 'Not played', note: '' },
                    third: { crumbs: 'Single Elim · Test Event · Test Tourney', title: '3rd Place Tiebreak', chip: 'Not started', chipProjected: false, names: ['Loser of Semi-Final', 'Loser of Semi-Final'], results: ['unknown', 'unknown'], avatars: ['?', '?'],
                        ...empty, caption: 'Not played', note: '' },
                };
                const sorted = value => JSON.stringify(value, Object.keys({ ...value.final, final: 0, third: 0, errors: 0 }).sort());
                check(projected ? 'set dialog: a projected set names its projected players, in the projected style, with dashes and no arrow'
                    : 'set dialog: a set not played yet says who each side waits for, with dashes and no arrow',
                    sorted({ final: brief(final), third: brief(third) }) === sorted(want) && !errors.length, report.setDialog[key]);
            } catch (e) {
                report.setDialog[key] = { crashed: String(e.message).slice(0, 300), errors };
                check(`the set dialog, ${key}`, false, report.setDialog[key]);
            }
            await context.close();
        }

        // The light theme
        {
            const { context, page, quiet } = await openPage(browser, respond, { viewport: { width: 1280, height: 1000 } }, { fonts: true });
            await context.addInitScript(() => localStorage.setItem('bgg-theme', 'light'));
            try {
                await icons(page);
                await page.goto(appUrl + eventPath + '/1001');
                await quiet();
                await open(page, 106);
                await quiet(600);
                const light = await colors(page);
                await page.screenshot({ path: 'e2e-out/set-dialog-desktop-light.png' }).catch(() => { });
                report.setDialog.light = light;
                check('set dialog, light: a white dialog with readable text (4.5 to 1)', light.surface === 'rgb(255, 255, 255)' && light.panel === light.surface && readable(light.contrast), light);
            } catch (e) {
                report.setDialog.light = { crashed: String(e.message).slice(0, 300) };
                check('the set dialog in the light theme', false, report.setDialog.light);
            }
            await context.close();
        }

        // A phone: a sheet across the bottom of the screen, no wider than it, that scrolls under its own head
        {
            const { context, page, quiet } = await openPage(browser, respond, devices['Pixel 7'], { fonts: true });
            try {
                await icons(page);
                await page.goto(appUrl + eventPath + '/1001');
                await quiet();
                await open(page, 106);
                await quiet(600);
                await page.waitForTimeout(400);
                const sheet = await page.locator('mat-dialog-container').evaluate(dialog => {
                    const pane = dialog.closest('.cdk-overlay-pane').getBoundingClientRect(), host = dialog.querySelector('app-set');
                    const surface = getComputedStyle(dialog.querySelector('.mat-mdc-dialog-surface'));
                    return {
                        screen: [innerWidth, innerHeight], left: Math.round(pane.left), width: Math.round(pane.width), bottom: Math.round(pane.bottom), top: Math.round(pane.top),
                        corners: [surface.borderTopLeftRadius, surface.borderTopRightRadius, surface.borderBottomLeftRadius, surface.borderBottomRightRadius].join(' '),
                        fitsAcross: host.scrollWidth <= host.clientWidth && [...dialog.querySelectorAll('.set-dialog *')].every(el => el.getBoundingClientRect().right <= innerWidth + 0.5),
                        scrolls: host.scrollHeight > host.clientHeight, head: getComputedStyle(dialog.querySelector('.head')).position,
                        characterNames: [...dialog.querySelectorAll('.cname')].filter(name => name.getBoundingClientRect().width > 0).length,
                        video: Math.round(dialog.querySelector('.vplayer').getBoundingClientRect().width),
                    };
                });
                const phone = await shown(page);
                await page.screenshot({ path: 'e2e-out/set-dialog-phone-dark.png' }).catch(() => { });
                // Scrolled to its end, the head is still at the top of the sheet
                await page.locator('mat-dialog-container app-set').evaluate(host => host.scrollTo({ top: host.scrollHeight, behavior: 'instant' }));
                await page.waitForTimeout(200);
                const scrolled = await page.locator('mat-dialog-container').evaluate(dialog => ({
                    headAtTop: Math.abs(dialog.querySelector('.head').getBoundingClientRect().top - dialog.querySelector('app-set').getBoundingClientRect().top) < 1,
                    footInView: dialog.querySelector('.foot').getBoundingClientRect().bottom <= innerHeight + 0.5,
                }));
                await page.screenshot({ path: 'e2e-out/set-dialog-phone-dark-end.png' }).catch(() => { });
                report.setDialog.phone = { sheet, scrolled, scores: phone.scores, games: phone.games.length, foot: phone.foot };
                check('set dialog on a phone: a sheet across the bottom of the screen with round top corners, nothing wider than the screen, the video edge to edge',
                    sheet.left === 0 && sheet.width === sheet.screen[0] && sheet.bottom === sheet.screen[1] && sheet.top >= 44 && sheet.corners === '16px 16px 0px 0px' && sheet.fitsAcross && sheet.video === sheet.screen[0]
                    && sheet.characterNames === 0 && same(phone.scores, ['3', '1']) && phone.games.length === 4, report.setDialog.phone);
                check('set dialog on a phone: a tall set scrolls with its head staying in view', (!sheet.scrolls || (sheet.head === 'sticky' && scrolled.headAtTop)) && scrolled.footInView, report.setDialog.phone);
            } catch (e) {
                report.setDialog.phone = { crashed: String(e.message).slice(0, 300) };
                check('the set dialog on a phone', false, report.setDialog.phone);
            }

            // Dragging the sheet, with Chromium's own touch input. The dialog is still open.
            try {
                const host = page.locator('mat-dialog-container app-set');
                const isOpen = async () => await page.locator('mat-dialog-container').count() === 1;
                await host.evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
                await watchTouchMoves(page);
                const behind = await scrollBehind(page);
                const rest = await sheetPane(page);
                const width = page.viewportSize().width;
                const handle = { x: width / 2, y: rest.top + 9 };

                // A short drag from the handle, the finger resting before it lifts
                const short = { by: Math.round(rest.height * 0.12) };
                short.during = await touchDrag(page, handle, short.by, { hold: 300, during: () => sheetPane(page) });
                await page.waitForTimeout(500);
                Object.assign(short, { after: await sheetPane(page), open: await isOpen(), stopped: await touchMoves(page) });

                // With the content scrolled down, a drag down on it scrolls it
                const scrolled = { scrollable: await host.evaluate(el => { el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }); return el.scrollTop > 0; }) };
                scrolled.from = await host.evaluate(el => Math.round(el.scrollTop));
                scrolled.during = await touchDrag(page, { x: width / 2, y: rest.top + rest.height * 0.45 }, 100, { hold: 100, during: () => sheetPane(page) });
                await page.waitForTimeout(400);
                Object.assign(scrolled, { to: await host.evaluate(el => Math.round(el.scrollTop)), after: await sheetPane(page), open: await isOpen() });
                await touchMoves(page);

                // A tap still works: the thumbnail plays the video
                await host.evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
                await page.locator('.vplayer').scrollIntoViewIfNeeded();
                const thumbnail = await page.locator('.vplayer').boundingBox();
                await page.touchscreen.tap(thumbnail.x + thumbnail.width / 2, thumbnail.y + thumbnail.height / 2);
                const tapped = await page.locator('.vplayer iframe').waitFor({ timeout: 3000 }).then(() => true, () => false);

                // A long drag from the handle, here with the content scrolled down
                await host.evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
                await touchMoves(page);
                const long = { by: Math.round(rest.height * 0.6) };
                long.during = await touchDrag(page, handle, long.by, { during: () => sheetPane(page) });
                long.closed = await page.locator('mat-dialog-container').waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false);
                long.stopped = await touchMoves(page);
                const behindAfter = await scrollBehind(page);
                if (!long.closed) await close(page);

                report.setDialog.drag = { rest, short, scrolled, tapped, long, behind, behindAfter };
                const follows = drag => Math.abs(drag.during.top - (rest.top + drag.by)) <= 2;
                check('set dialog on a phone: a short drag down from the handle moves the sheet with the finger, and on release it springs back and stays open',
                    follows(short) && short.after.top === rest.top && short.after.transform === '' && short.open, { rest, short });
                check('set dialog on a phone: with the content scrolled down, a drag down on it scrolls it and the sheet stays where it is',
                    !scrolled.scrollable || (scrolled.during.top === rest.top && scrolled.after.top === rest.top && scrolled.to < scrolled.from && scrolled.open), { rest, scrolled });
                check('set dialog on a phone: a tap after a drag still plays the video', tapped, { tapped });
                check('set dialog on a phone: a long drag down from the handle moves the sheet with the finger, and on release it slides away and the dialog closes',
                    follows(long) && long.closed, { rest, long });
                check('set dialog on a phone: every move of a drag on the handle is stopped, and nothing behind the sheet scrolls',
                    short.stopped.length > 0 && short.stopped.every(Boolean) && long.stopped.length > 0 && long.stopped.every(Boolean) && behind === behindAfter, { short: short.stopped, long: long.stopped, behind, behindAfter });
            } catch (e) {
                report.setDialog.drag = { crashed: String(e.message).slice(0, 300) };
                check('dragging the set dialog on a phone', false, report.setDialog.drag);
            }
            await context.close();
        }

        // The same drags in Safari's engine on an iPhone, as touch events made in the page (WebKit has
        // no touch input to drive from here): the sheet's own handling, not Safari's scrolling
        {
            const safari = await webkit.launch();
            const { context, page, quiet } = await openPage(safari, respond, devices['iPhone 13']);
            try {
                await icons(page);
                await page.goto(appUrl + eventPath + '/1001');
                await quiet();
                await open(page, 106);
                await quiet(600);
                const rest = await sheetPane(page);
                const handle = { x: page.viewportSize().width / 2, y: rest.top + 9 };
                const short = { by: Math.round(rest.height * 0.12) };
                // The touches go to whatever is under the handle point, which is the handle only once
                // the dialog's open animation has scaled the sheet to its full size
                short.at = await handleAt(page, handle, { wait: 5000 });
                short.stopped = await scriptedDrag(page, handle, short.by, { hold: 300 });
                await page.waitForTimeout(500);
                Object.assign(short, { after: await sheetPane(page), open: await page.locator('mat-dialog-container').count() === 1 });
                const long = { by: Math.round(rest.height * 0.6), at: await handleAt(page, handle) };
                long.stopped = await scriptedDrag(page, handle, long.by);
                long.closed = await page.locator('mat-dialog-container').waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false);
                report.setDialog.dragSafari = { rest, short, long };
                check('set dialog on an iPhone (WebKit, scripted touches): a short drag from the handle springs back, a long one closes the dialog, and every move is stopped',
                    short.at.handle && long.at.handle && short.open && short.after.top === rest.top && short.after.transform === '' && long.closed
                    && short.stopped.length > 0 && short.stopped.every(Boolean) && long.stopped.length > 0 && long.stopped.every(Boolean), report.setDialog.dragSafari);
            } catch (e) {
                report.setDialog.dragSafari = { crashed: String(e.message).slice(0, 300) };
                check('dragging the set dialog on an iPhone', false, report.setDialog.dragSafari);
            }
            await context.close();
            await safari.close();
        }
    }

    // 25. The Attendees page and the attendee dialog (e2e/attendees.mjs)
    await attendeeChecks({ browser, openPage, appUrl, eventPath, check, report, count, devices });

    // 26. The tournament page: results, events, schedule, and tournaments that are small, upcoming, or live (e2e/tournament-page.mjs)
    await tournamentPageChecks({ browser, openPage, appUrl, check, report, count, devices });

    // 27. From a start.gg page to the same page here: /open, the paste and bookmark buttons, the Event Link box, and the manifest (e2e/open-links.mjs)
    await openLinkChecks({ browser, openPage, appUrl, check, report, devices });
} finally {
    await browser.close();
}

report.passed = report.checks.every(c => c.ok);
console.log(JSON.stringify(report, null, 2));
if (!reportOnly && !report.passed) process.exit(1);
