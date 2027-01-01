import { ChangeDetectionStrategy, Component, ElementRef, ViewChild, signal } from '@angular/core';
import { Router } from '@angular/router';
import { MatIcon } from '@angular/material/icon';
import { enteredPath } from '../../services/startgg-link';

// The "Paste link" button: reads the clipboard on the tap and opens the start.gg link in it here.
// When the browser refuses or can't read the clipboard, a text box takes the link instead.
@Component({
    selector: 'app-paste-link',
    templateUrl: './paste-link.component.html',
    styleUrls: ['./paste-link.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    imports: [MatIcon]
})
export class PasteLinkComponent {
    @ViewChild('form') form: ElementRef<HTMLFormElement>;
    @ViewChild('box') box: ElementRef<HTMLInputElement>;

    // The text box is shown
    manual = signal(false);
    message = signal('');

    constructor(private router: Router) { }

    async paste() {
        this.message.set('');
        let text: string;
        try {
            // Safari and Firefox ask with a small "Paste" button of their own; Chrome asks once
            text = await navigator.clipboard.readText();
        } catch {
            this.askForLink('Your browser didn\'t share the clipboard. Paste the link here.');
            return;
        }
        if (this.open(text)) return;
        this.askForLink('The clipboard has no start.gg tournament link. Paste one here.');
    }

    // The text box's Open button, or Enter
    submit(event: Event) {
        event.preventDefault();
        const text = this.box.nativeElement.value;
        if (!text.trim()) return;
        if (!this.open(text)) this.message.set('That isn\'t a start.gg tournament link.');
    }

    // A link pasted into the text box opens right away
    pasted(event: ClipboardEvent) {
        if (this.open(event.clipboardData?.getData('text') ?? '')) event.preventDefault();
    }

    // Goes to the page the text names, if it names one. The path is one of this site's own.
    private open(text: string): boolean {
        const path = enteredPath(text, [location.host]);
        if (path) this.router.navigateByUrl(path);
        return !!path;
    }

    // Shown and focused before change detection runs, so a phone's keyboard opens while the tap still counts
    private askForLink(message: string) {
        this.message.set(message);
        this.manual.set(true);
        this.form.nativeElement.hidden = false;
        this.box.nativeElement.focus();
    }
}
