// The names of a double elimination bracket's last winners rounds. start.gg can name every winners round
// by its number: P+ Cashbox's Brawl Top 8, with one of its 8 seeds still empty (2026-12-30), called its
// grand final and its grand final reset both "Winners Round 3". The rest of the app tells the reset by its
// name, so it was drawn as a second set of the grand final's round and the lines between rounds broke.
//
// The links between sets say which set is which: the grand final takes the winner of a losers side set,
// and the reset takes both players of the grand final. Names start.gg got right are left alone.
const NUMBERED = /^Winners Round \d+$/;
const BEFORE_GRAND_FINAL = ['Winners Final', 'Winners Semi-Final', 'Winners Quarter-Final'];

export function nameFinalRounds(sets: any[]): void {
    const byId = new Map<string, any>(sets.map(set => [String(set.id), set]));
    const sourcesOf = (set: any) => (set.slots ?? []).map(slot => slot?.prereqType === 'set' ? byId.get(String(slot.prereqId)) : null);

    const grandFinal = sets.find(set => set.round > 0 && sourcesOf(set).some(source => source?.round < 0));
    if (!grandFinal) return;
    const isReset = (set: any) => {
        const sources = sourcesOf(set);
        return sources.length === 2 && sources.every(source => source === grandFinal);
    };

    for (const set of sets) {
        if (!(set.round > 0) || !NUMBERED.test(set.fullRoundText ?? '')) continue;
        if (set === grandFinal) set.fullRoundText = 'Grand Final';
        else if (isReset(set)) set.fullRoundText = 'Grand Final Reset';
        else set.fullRoundText = BEFORE_GRAND_FINAL[grandFinal.round - set.round - 1] ?? set.fullRoundText;
    }
}
