import { getPauseState, setPaused } from "./pause.js";
import { findMatchingRule, loadConfig, saveConfig } from "./rules.js";

const $ = (id) => document.getElementById(id);

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const config = await loadConfig();
  const paused = await getPauseState(tab);
  const grouped = tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;

  const render = () => {
    const off = !config.settings.enabled;
    const rule = findMatchingRule(config.rules, tab);
    $("pauseTab").disabled = off;
    $("pauseWindow").disabled = off;
    $("applyTab").disabled =
      off || tab.pinned || paused.tab || paused.window || !rule;

    if (!rule) $("match").textContent = "This tab matches no rule.";
    else if (grouped && config.settings.skipGroupedTabs) {
      $("match").textContent = `This tab matches the "${rule.group}" rule but is already in a group.`;
    } else {
      $("match").textContent = `This tab matches the "${rule.group}" rule.`;
    }
  };

  $("enabled").checked = config.settings.enabled;
  $("enabled").addEventListener("change", async () => {
    config.settings.enabled = $("enabled").checked;
    await saveConfig(config);
    render();
  });

  $("pauseTab").checked = paused.tab;
  $("pauseTab").addEventListener("change", async () => {
    paused.tab = $("pauseTab").checked;
    await setPaused("tab", tab.id, paused.tab);
    render();
  });

  $("pauseWindow").checked = paused.window;
  $("pauseWindow").addEventListener("change", async () => {
    paused.window = $("pauseWindow").checked;
    await setPaused("window", tab.windowId, paused.window);
    render();
  });

  $("applyTab").addEventListener("click", async () => {
    $("applyTab").disabled = true;
    const { moved } = await chrome.runtime.sendMessage({
      type: "applyTab",
      tabId: tab.id,
    });
    if (moved) {
      window.close();
    } else {
      $("applied").textContent = "This tab is already in its matching group.";
      $("applyTab").disabled = false;
    }
  });

  $("options").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });

  render();
}

init();
