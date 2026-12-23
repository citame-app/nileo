import "@ui-sdk/web/segmented-control";
import { LitElement, css, html } from "lit";
import { repeat } from "lit/directives/repeat.js";

export interface NileoChoice {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
}

/** A controlled, keyboard-navigable single choice. No booking client required. */
export class NileoChoices extends LitElement {
  static override properties = {
    label: {},
    value: {},
    options: { attribute: false },
    disabled: { type: Boolean },
  };
  declare label: string;
  declare value: string;
  declare options: readonly NileoChoice[];
  declare disabled: boolean;

  constructor() {
    super();
    this.label = "";
    this.value = "";
    this.options = [];
    this.disabled = false;
  }

  static override styles = css`
    :host {
      display: block;
      min-width: 0;
      font: inherit;
    }
    ui-segmented-control {
      display: flex;
      flex-wrap: wrap;
      gap: 0.3em;
      padding: 0.3em;
      background: var(--nileo-tint, #f1f5f3);
      border-radius: var(--nileo-radius, 1rem);
      color: var(--nileo-text, #173935);
    }
    ui-segmented-control-item {
      display: grid;
      align-content: center;
      text-align: center;
      padding: 0.5em 0.7em;
      min-height: 44px;
      flex: 1 1 auto;
      font-size: 0.875em;
      font-weight: 600;
      line-height: 1.35;
      border-radius: calc(var(--nileo-radius, 1rem) * 0.75);
      box-sizing: border-box;
      overflow-wrap: anywhere;
      cursor: pointer;
      transition:
        background-color 0.15s,
        color 0.15s;
    }
    ui-segmented-control-item:hover {
      background: var(--nileo-surface, #fff);
    }
    ui-segmented-control-item[data-checked] {
      background: var(--nileo-accent, #07564f);
      color: var(--nileo-on-accent, white);
    }
    ui-segmented-control-item[data-disabled] {
      cursor: not-allowed;
      opacity: 0.55;
    }
    ui-segmented-control-item:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: -4px;
    }
    small {
      font-size: 0.875em;
      font-weight: 500;
      text-transform: capitalize;
    }
    strong {
      font-variant-numeric: tabular-nums;
      font-size: 1.25em;
    }
    @media (prefers-reduced-motion: reduce) {
      ui-segmented-control-item {
        transition: none;
      }
    }
    @media (forced-colors: active) {
      ui-segmented-control-item[data-checked] {
        outline: 2px solid Highlight;
      }
    }
  `;

  private choose(event: CustomEvent<{ value: string }>) {
    const value = event.detail.value;
    this.value = value;
    this.dispatchEvent(
      new CustomEvent("nileo-change", { detail: { value }, bubbles: true, composed: true }),
    );
  }

  protected override render() {
    return html`<ui-segmented-control
      part="group"
      aria-label=${this.label}
      .value=${this.value}
      ?disabled=${this.disabled}
      @valuechange=${this.choose}
    >
      ${repeat(
        this.options,
        (item) => item.value,
        (item) =>
          html` <ui-segmented-control-item
            part="choice"
            value=${item.value}
            ?disabled=${item.disabled}
          >
            ${item.detail ? html`<small>${item.detail}</small><strong>${item.label}</strong>` : item.label}
          </ui-segmented-control-item>`,
      )}
    </ui-segmented-control>`;
  }
}
