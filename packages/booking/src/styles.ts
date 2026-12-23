import { css } from "lit";

export const styles = css`
  :host {
    --ink: var(--nileo-text,#173935);
    --muted: var(--nileo-muted,#526861);
    --accent: var(--nileo-accent,#07564f);
    --surface: var(--nileo-surface,#fff);
    --line: var(--nileo-border,#d8e3df);
    --radius: var(--nileo-radius,1rem);
    --tint: var(--nileo-tint,#f1f5f3);
    display: block;
    min-width: 0;
    color: var(--ink);
    font: 400 1rem/1.5 var(--nileo-font, system-ui, sans-serif);
    container-type: inline-size;
    overflow-wrap: anywhere;
    text-align: start;
  }
  :host([hidden]) {
    display: none;
  }
  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }
  section[part="panel"] {
    max-width: var(--nileo-width, 40rem);
    margin-inline: auto;
    border: 1px solid var(--line);
    border-radius: calc(var(--radius) * 1.65);
    padding: clamp(1rem, 5cqi, 2rem);
    background: var(--surface);
    box-shadow: var(--nileo-shadow, 0 16px 48px -20px rgb(23 57 53 / 0.18));
  }
  section[part="panel"],
  form,
  .stack,
  header {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1rem;
  }
  slot:not([name="brand"]):not(:has(*)) {
    display: contents;
  }
  h2,
  h3,
  p {
    margin: 0;
  }
  h2 {
    font: 500 clamp(1.7em, 6.6cqi, 2.4em)/1.12 var(--nileo-heading-font, Georgia, serif);
    letter-spacing: -0.03em;
    outline: none;
  }
  h3,
  label {
    font-size: 0.925em;
    font-weight: 650;
  }
  h3 {
    margin-block-start: 0.4em;
  }
  small,
  .description,
  .duration,
  p {
    color: var(--muted);
    font-size: 0.89em;
    font-weight: 400;
  }
  strong,
  b {
    font-weight: 650;
  }
  b {
    font-variant-numeric: tabular-nums;
  }
  .row,
  .title {
    display: flex;
    align-items: center;
    gap: 0.75em;
  }
  .row {
    justify-content: space-between;
    flex-wrap: wrap;
  }
  header .row {
    color: var(--accent);
    font-size: 0.925em;
  }
  header .row small {
    font-variant-numeric: tabular-nums;
  }
  .progress {
    display: flex;
    gap: 0.35rem;
  }
  .progress span {
    flex: 1;
    background: var(--line);
    height: 0.24rem;
    border-radius: 1em;
  }
  .progress .filled {
    background: var(--accent);
  }
  button,
  input {
    font: inherit;
    color: inherit;
    background: var(--surface);
    width: 100%;
    min-width: 0;
    min-height: 46px;
    border: 1px solid var(--line);
    border-radius: calc(var(--radius) * 0.78);
    padding: 0.65rem 0.85rem;
  }
  button {
    cursor: pointer;
    transition:
      background 0.16s,
      border-color 0.16s,
      box-shadow 0.16s;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75em;
  }
  button:not(:disabled):hover {
    background: var(--tint);
    border-color: var(--accent);
  }
  button:disabled {
    opacity: 0.52;
    cursor: default;
  }
  button:focus-visible,
  input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 3px;
  }
  svg {
    display: block;
    flex: none;
  }
  .icon,
  .arrow {
    border-radius: 50%;
    flex: none;
    display: grid;
    place-items: center;
    color: var(--accent);
    padding: 0;
  }
  .icon {
    width: 44px;
    height: 44px;
    min-height: 44px;
  }
  .flip svg {
    transform: rotate(180deg);
  }
  .primary {
    color: var(--nileo-on-accent, #fff);
    background: var(--accent);
    border-color: var(--accent);
    min-height: 52px;
  }
  .primary:not(:disabled):hover,
  .service:hover .arrow {
    color: var(--nileo-on-accent, #fff);
    background: var(--accent);
    box-shadow: 0 6px 16px -6px color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .text {
    border-color: transparent;
    color: var(--accent);
    font-size: 0.9em;
  }
  .stack {
    gap: 0.65em;
  }
  .service {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    text-align: start;
    font-size: 1em;
    gap: 1em;
    padding: 1.15em;
    border-radius: var(--radius);
  }
  .service strong {
    font-size: 1.0625em;
  }
  .service b {
    color: var(--accent);
  }
  .duration {
    display: inline-block;
    font-size: 0.81em;
    margin-inline-start: 0.6em;
  }
  .description {
    display: block;
    margin-block-start: 0.25em;
  }
  .arrow {
    width: 34px;
    height: 34px;
    background: var(--tint);
  }
  .summary {
    background: var(--tint);
    border-radius: var(--radius);
    padding: 1rem;
    font-size: 0.925em;
    display: grid;
    gap: 0.35rem;
  }
  .summary div + .row,
  .summary div + div {
    color: var(--muted);
  }
  .date {
    flex-wrap: nowrap;
  }
  .date input {
    max-width: 13rem;
    flex: 1;
  }
  .slots {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(5.5rem, 100%), 1fr));
    gap: 0.5rem;
  }
  .slots button {
    font-size: 0.95em;
    font-variant-numeric: tabular-nums;
    color: var(--accent);
  }
  input {
    padding: 0.75rem;
    font-size: 1rem;
    font-weight: 400;
    border-color: color-mix(in srgb, var(--muted) 65%, var(--line));
  }
  label:not(.accept) input {
    display: block;
    margin-block-start: 0.35em;
  }
  input[name="code"] {
    text-align: center;
    letter-spacing: 0.35em;
    font-variant-numeric: tabular-nums;
    font-size: 1.375em;
  }
  .accept {
    display: flex;
    align-items: center;
    gap: 0.75em;
    min-height: 44px;
    cursor: pointer;
    font-weight: 500;
  }
  input[type="checkbox"] {
    width: 1.2em;
    min-height: 1.2em;
    margin: 0;
    accent-color: var(--accent);
    flex: none;
  }
  .error {
    background: var(--nileo-error-bg, #fff0ea);
    color: var(--nileo-error, #922f1a);
    padding: 0.85rem 1rem;
    border-radius: var(--radius);
  }
  @container (max-width:26rem) {
    .service {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 0.4em;
      padding: 1em;
    }
    .service b {
      grid-column: 1;
    }
    .arrow {
      grid-row: 1/3;
      grid-column: 2;
    }
    .duration {
      display: block;
      margin: 0;
    }
    .date {
      gap: 0.35em;
    }
    .date input {
      padding-inline: 0.25em;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    button {
      transition: none;
    }
  }
`;
