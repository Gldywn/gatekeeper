import { host } from "#host";
import { externalLinkIcon, xIcon } from "../../../ui/src/icons";

const key = "gatekeeper.macSurvey";

export class MacInvitation {
  private readonly root: HTMLElement;
  private readonly open: () => Promise<void>;
  private spent = false;
  private saved = false;
  private panel?: HTMLElement;

  constructor(root: HTMLElement, open: () => Promise<void>) {
    this.root = root;
    this.open = open;
  }

  // A new installation must remember the decision before it can acquire a pairing token.
  async skip(): Promise<void> {
    if (this.saved) return;
    this.spent = true;
    try {
      await host.storage.set({ key, value: true });
      this.saved = true;
    } catch {
      // A promotion must never be a prerequisite for pairing.
    }
  }

  async offer(quiet: () => boolean): Promise<void> {
    if (this.spent || !quiet()) return;
    this.spent = true;
    try {
      if ((await host.storage.get({ key })) !== null || !quiet()) return;
      await host.storage.set({ key, value: true });
    } catch {
      return;
    }
    // A request or a handover may have arrived during either storage call.
    if (!quiet()) return;
    const panel = document.createElement("div");
    panel.className = "mac-invitation";
    panel.innerHTML = `
      <section class="detail-card">
        <header>
          <div>Gatekeeper for Mac<span class="mac-soon">Coming soon</span></div>
          <button type="button" class="detail-close" aria-label="Close">${xIcon}</button>
        </header>
        <p>Gatekeeper is coming to the Mac as a standalone app. Take 5 seconds to tell us what you use and help shape it.</p>
        <button type="button" class="dbn-go">Tell us what you use${externalLinkIcon}</button>
        <div role="alert"></div>
      </section>`;
    this.panel = panel;
    panel.querySelector(".detail-close")!.addEventListener("click", () => this.dismiss());
    const button = panel.querySelector<HTMLButtonElement>(".dbn-go")!;
    let opening = false;
    button.addEventListener("click", async (event) => {
      if (!event.isTrusted || opening || this.panel !== panel || !quiet()) return;
      opening = true;
      try {
        await this.open();
        this.dismiss();
      } catch {
        opening = false;
        panel.querySelector('[role="alert"]')!.textContent = "Couldn’t open the survey. Try again.";
      }
    });
    this.layout();
  }

  // Keep the same buttons across roster and list repaints. Follow the Inbox's container query.
  layout(): void {
    if (!this.panel) return;
    const detail = this.root.querySelector<HTMLElement>("#paneEmpty")!;
    const anchor = detail.parentElement!.offsetParent
      ? detail
      : this.root.querySelector<HTMLElement>("#listQueue")!;
    if (anchor.previousElementSibling !== this.panel) anchor.before(this.panel);
  }

  dismiss(): void {
    if (!this.panel) return;
    const focused = this.panel.contains(document.activeElement);
    this.panel.remove();
    this.panel = undefined;
    if (focused) this.root.querySelector<HTMLElement>("#tabQueue")?.focus({ preventScroll: true });
  }
}
