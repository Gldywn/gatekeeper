// The fixture host first: the window asks it for its version and profiles as it loads.
import "./host";
import "../src/main";

const view = new URLSearchParams(location.search).get("view");
if (view) {
  const show = async () => {
    async function click(selector: string) {
      for (let i = 0; i < 600; i++) {
        const button = document.querySelector<HTMLButtonElement>(selector);
        if (button && !button.disabled && !button.closest("[inert]")) {
          button.click();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw Error("Missing fixture control");
    }
    if (view.startsWith("recent")) await click(".ix-row.done, .ix-row:not(.pend)");
    else if (view === "settings") await click(".bar .gear");
    else {
      await click(".ix-row.pend");
      if (view === "confirm") await click("[data-approve]");
      if (view === "menu") await click(".bar [data-mode-trigger]");
      if (view === "help") await click(".bar .help-auto");
      if (view === "status") await click(".bar .inspect");
    }
  };
  void show();
}
