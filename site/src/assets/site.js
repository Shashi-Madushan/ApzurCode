const root = document.documentElement;
const dark = matchMedia("(prefers-color-scheme: dark)");
const themeButton = document.getElementById("theme");

function isDark() {
  return root.dataset.theme ? root.dataset.theme === "dark" : dark.matches;
}

if (themeButton) {
  const label = () => {
    themeButton.textContent = isDark() ? "Light" : "Dark";
    themeButton.setAttribute("aria-label", `Use ${isDark() ? "light" : "dark"} theme`);
  };
  themeButton.hidden = false;
  label();
  dark.addEventListener("change", label);
  themeButton.addEventListener("click", () => {
    root.dataset.theme = isDark() ? "light" : "dark";
    try {
      localStorage.setItem("azcode-theme", root.dataset.theme);
    } catch {}
    label();
  });
}

for (const button of document.querySelectorAll(".copy")) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    const code = button.parentElement.querySelector("code").textContent;
    try {
      await navigator.clipboard.writeText(code);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(button.parentElement.querySelector("code"));
      button.textContent = "Press Ctrl+C or ⌘C";
    }
    setTimeout(() => (button.textContent = "Copy"), 2000);
  });
}

// Without this script every screen in the tour is simply shown one after the other.
const tour = document.querySelector(".tour");
if (tour) {
  const panels = [...tour.querySelectorAll(".tour-panel")];
  const list = document.createElement("div");
  list.className = "tour-tabs";
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", "Commands");
  const tabs = panels.map((panel, i) => {
    const heading = panel.querySelector("h3");
    const tab = document.createElement("button");
    tab.type = "button";
    tab.id = `tab-${i}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", (panel.id = `panel-${i}`));
    tab.innerHTML = `<code>${panel.dataset.command}</code><span>${heading.textContent}</span>`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tab.id);
    heading.hidden = true;
    list.append(tab);
    return tab;
  });
  const select = (i, focus) => {
    tabs.forEach((tab, n) => {
      tab.setAttribute("aria-selected", String(n === i));
      tab.tabIndex = n === i ? 0 : -1;
      panels[n].hidden = n !== i;
    });
    if (focus) tabs[i].focus();
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(i));
    tab.addEventListener("keydown", (ev) => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[ev.key];
      const next = step ? (i + step + tabs.length) % tabs.length : ev.key === "Home" ? 0 : ev.key === "End" ? tabs.length - 1 : -1;
      if (next < 0) return;
      ev.preventDefault();
      select(next, true);
    });
  });
  tour.prepend(list);
  tour.classList.add("ready");
  select(0);
}
