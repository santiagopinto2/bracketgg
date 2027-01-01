import { Component, EventEmitter, Output, ChangeDetectionStrategy } from '@angular/core';
import { FormControl, FormGroup, FormsModule, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { MatError, MatFormField, MatLabel } from '@angular/material/form-field';
import { enteredPath } from '../../services/startgg-link';
import { MatInput } from '@angular/material/input';

@Component({
    selector: 'app-search',
    templateUrl: './search.component.html',
    styleUrls: ['./search.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [FormsModule, ReactiveFormsModule, MatFormField, MatLabel, MatError, MatInput]
})
export class SearchComponent {

    @Output() submitted = new EventEmitter<void>();

    eventFormControl = new FormGroup({
        url: new FormControl('')
    });
    url = this.eventFormControl.get('url');

    constructor(private router: Router) { }

    // Takes a start.gg link, a link to this site, or a bare "tournament/..." path, and says so when the
    // text is none of them. The error goes away at the next change to the text.
    submit() {
        const text = this.url.value ?? '';
        if (!text.trim()) return;
        const path = enteredPath(text, [location.host]);
        if (!path) {
            this.url.setErrors({ link: true });
            this.url.markAsTouched();
            return;
        }
        this.router.navigateByUrl(path);
        this.submitted.emit();
    }
}
