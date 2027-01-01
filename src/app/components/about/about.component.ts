import { Component, ChangeDetectionStrategy } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PasteLinkComponent } from '../paste-link/paste-link.component';

@Component({
    selector: 'app-about',
    templateUrl: './about.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./about.component.scss'],
    imports: [RouterLink, PasteLinkComponent]
})
export class AboutComponent {

}
