import { getPauseState, setPaused } from "./pause.js";
import { findMatchingRule, loadConfig, saveConfig } from "./rules.js";

const $ = (id) => document.getElementById(id);

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const config = await loadConfig();
  const paused = await getPauseState(tab);
  const grouped = tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;

  // Clicking the toolbar icon keeps a multi-tab selection, so the same button
  // can act on every selected tab.
  const selected = await chrome.tabs.query({
    currentWindow: true,
    highlighted: true,
  });
  const multiple = selected.length > 1;
  const targets = multiple ? selected : [tab];
  const matching = targets.filter((t) => findMatchingRule(config.rules, t));

  const render = () => {
    const off = !config.settings.enabled;
    const rule = matching[0] ?? null;
    $("pauseTab").disabled = off;
    $("pauseWindow").disabled = off;
    $("applyTab").textContent = multiple
      ? `Apply rules to ${selected.length} selected tabs`
      : "Apply rules to this tab";
    $("applyTab").disabled =
      off ||
      (multiple
        ? matching.length === 0
        : !rule || tab.pinned || paused.tab || paused.window);

    if (multiple) {
      $("match").textContent = matching.length
        ? `${matching.length} of ${selected.length} selected tabs match a rule.`
        : "None of the selected tabs match a rule.";
    } else if (!rule) $("match").textContent = "This tab matches no rule.";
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
      type: "applyTabs",
      tabIds: targets.map((t) => t.id),
    });
    if (moved) {
      window.close();
    } else {
      $("applied").textContent = multiple
        ? "No selected tabs were moved."
        : "This tab is already in its matching group.";
      $("applyTab").disabled = false;
    }
  });

  $("mergeGroups").addEventListener("click", async () => {
    $("mergeGroups").disabled = true;
    const { merged } = await chrome.runtime.sendMessage({
      type: "mergeGroups",
    });
    $("applied").textContent = merged
      ? `Merged ${merged} group${merged === 1 ? "" : "s"}.`
      : "No groups share a name.";
    $("mergeGroups").disabled = false;
  });

  $("options").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });

  render();
}

init();
