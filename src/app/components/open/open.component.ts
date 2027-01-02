import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { DomSanitizer, SafeUrl } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { PasteLinkComponent } from '../paste-link/paste-link.component';
import { BOOKMARK_FILE_NAME, bookmarkFile, bookmarkletHref, deviceOf, shortcutLink } from '../../services/startgg-link';
import { IPHONE_SHORTCUT_URL } from './iphone-shortcut';

type Way = 'paste' | 'bookmark' | 'android' | 'iphone';

// /open: how to get from a start.gg page to the same page here. A visit with ?url=, ?text=, or ?title=
// (a phone's share menu, the iPhone Shortcut) never reaches this page when one of them holds a start.gg
// link: the route's guard sends it on (app-routing.module.ts). Otherwise the page says so.
@Component({
    selector: 'app-open',
    templateUrl: './open.component.html',
    styleUrls: ['./open.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    imports: [NgTemplateOutlet, PasteLinkComponent]
})
export class OpenComponent {
    device = deviceOf(navigator);
    shortcutUrl = shortcutLink(IPHONE_SHORTCUT_URL);

    // The ways that fit this device, shown in full, and the rest, each behind a line to tap.
    // Without the Shortcut an iPhone has the paste button and nothing of its own.
    first: Way[] = this.device === 'computer' ? ['bookmark', 'paste']
        : this.device === 'android' ? ['paste', 'android']
        : this.shortcutUrl ? ['paste', 'iphone'] : ['paste'];
    rest: Way[] = (['bookmark', 'android', 'iphone'] as Way[]).filter(way => !this.first.includes(way) && !(way === 'iphone' && this.device === 'iphone'));
    restTitle: Record<Way, string> = { paste: 'Paste a link', bookmark: 'On a computer', android: 'On Android', iphone: 'On an iPhone' };

    // The bookmark button's link: the one javascript: address on the site, a constant apart from the
    // site's own origin, so Angular's sanitizer is told to let this one through
    bookmarklet: SafeUrl;
    dragHint = signal(false);

    private params = toSignal(this.route.queryParamMap);
    // The visit came with something shared, and no start.gg link in it
    badLink = computed(() => ['url', 'text', 'title'].some(name => !!this.params()?.get(name)?.trim()));

    constructor(private route: ActivatedRoute, sanitizer: DomSanitizer) {
        this.bookmarklet = sanitizer.bypassSecurityTrustUrl(bookmarkletHref(location.origin));
    }

    // A click here would only open the home page in another tab: the button is for dragging
    explainDrag(event: Event) {
        event.preventDefault();
        this.dragHint.set(true);
    }

    // The same bookmark as a file to import, which gives it the site's icon: made here, since it
    // holds this site's own address, and saved through a link that lives only for the click
    downloadBookmark() {
        const url = URL.createObjectURL(new Blob([bookmarkFile(location.origin)], { type: 'text/html' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = BOOKMARK_FILE_NAME;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
}
