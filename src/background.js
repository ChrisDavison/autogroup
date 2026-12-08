import { getPauseState, isPauseChange, isPaused, setPaused } from "./pause.js";
import { findMatchingRule, loadConfig } from "./rules.js";

// Tab events arrive in bursts (URL, then title, then title again), so all
// grouping work runs one task at a time. Without this, two tabs matching the
// same rule could each create their own copy of a group that doesn't exist yet.
let queue = Promise.resolve();
function enqueue(task) {
  queue = queue.then(task).catch((e) => console.error("autogroup:", e));
  return queue;
}

// Tab IDs whose cross-window move is waiting for the user to switch away.
// Session storage survives the service worker being suspended.
async function getDeferred() {
  const { deferred = [] } = await chrome.storage.session.get("deferred");
  return new Set(deferred);
}

async function setDeferred(tabId, isDeferred) {
  const deferred = await getDeferred();
  if (deferred.has(tabId) === isDeferred) return;
  isDeferred ? deferred.add(tabId) : deferred.delete(tabId);
  await chrome.storage.session.set({ deferred: [...deferred] });
}

// Groups this extension has seen, with a sequence number. A group that appears
// later gets a higher number, so when a duplicate opens we can keep the older
// one. Group IDs only last for a browser session, so this lives in session
// storage too.
async function getGroupTimes() {
  const { groupFirstSeen = {} } = await chrome.storage.session.get(
    "groupFirstSeen",
  );
  return groupFirstSeen;
}

async function saveGroupTimes(times) {
  await chrome.storage.session.set({ groupFirstSeen: times });
}

async function reconcileGroupTimes(groups) {
  const times = await getGroupTimes();
  const live = new Set(groups.map((g) => String(g.id)));
  let changed = false;
  for (const id of Object.keys(times)) {
    if (!live.has(id)) {
      delete times[id];
      changed = true;
    }
  }
  let max = 0;
  for (const value of Object.values(times)) max = Math.max(max, value);
  // Groups that were already open when the extension started all tie as oldest.
  for (const group of groups) {
    const id = String(group.id);
    if (!(id in times)) {
      times[id] = max;
      changed = true;
    }
  }
  if (changed) await saveGroupTimes(times);
  return times;
}

async function markNewGroup(groupId) {
  const groups = await chrome.tabGroups.query({});
  const times = await reconcileGroupTimes(groups);
  let max = 0;
  for (const value of Object.values(times)) max = Math.max(max, value);
  times[String(groupId)] = max + 1;
  await saveGroupTimes(times);
}

async function forgetGroup(groupId) {
  const times = await getGroupTimes();
  if (!(String(groupId) in times)) return;
  delete times[String(groupId)];
  await saveGroupTimes(times);
}

// A cross-window merge waits for the active tab to be switched away, just like
// normal cross-window grouping.
async function getDeferredMerges() {
  const { deferredMerges = [] } = await chrome.storage.session.get(
    "deferredMerges",
  );
  return new Set(deferredMerges);
}

async function setDeferredMerge(groupId, isDeferred) {
  const deferred = await getDeferredMerges();
  if (deferred.has(groupId) === isDeferred) return;
  isDeferred ? deferred.add(groupId) : deferred.delete(groupId);
  await chrome.storage.session.set({ deferredMerges: [...deferred] });
}

// Groups created while the extension is running, and the timers waiting for
// them to finish filling in before they are checked for duplicates.
const newGroups = new Set();
const mergeTimers = new Map();

// Tab edits fail while the user is dragging a tab; retry briefly.
async function retry(fn, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !/cannot be edited right now/i.test(e.message)) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 200 * i));
    }
  }
}

async function findGroup(title, tab) {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  const eligible = new Set(
    windows.filter((w) => w.incognito === tab.incognito).map((w) => w.id),
  );
  const groups = (await chrome.tabGroups.query({})).filter(
    (g) => g.title === title && eligible.has(g.windowId),
  );
  // Prefer a group in the tab's own window, so nothing jumps windows needlessly.
  return groups.find((g) => g.windowId === tab.windowId) ?? groups[0] ?? null;
}

// Move every tab from `loser` into `keep`. Groups cannot span windows, so
// cross-window tabs are moved to the keeper's window first.
async function moveGroupTabsInto(keep, loser) {
  const tabs = await chrome.tabs.query({ groupId: loser.id });
  if (!tabs.length) return true;
  // Don't move tabs that a pause says to leave alone.
  for (const tab of tabs) {
    if (await isPaused(tab)) return false;
  }
  for (const tab of tabs) {
    if (tab.windowId !== keep.windowId) {
      await retry(() =>
        chrome.tabs.move(tab.id, { windowId: keep.windowId, index: -1 }),
      );
    }
  }
  await retry(() =>
    chrome.tabs.group({ groupId: keep.id, tabIds: tabs.map((t) => t.id) }),
  );
  if (keep.collapsed) {
    await chrome.tabGroups.update(keep.id, { collapsed: false });
  }
  return true;
}

// Merge every group sharing `groupId`'s title into the oldest one. Returns the
// number of groups folded into the keeper.
async function mergeDuplicateGroups(groupId, settings, { force = false } = {}) {
  const group = await chrome.tabGroups.get(groupId).catch(() => null);
  if (!group || !group.title) {
    await setDeferredMerge(groupId, false);
    return 0;
  }

  const [groups, windows] = await Promise.all([
    chrome.tabGroups.query({}),
    chrome.windows.getAll({ windowTypes: ["normal"] }),
  ]);
  const normal = new Map(windows.map((w) => [w.id, w]));
  const selfWindow = normal.get(group.windowId);
  if (!selfWindow) return 0;

  const order = new Map(groups.map((g, index) => [g.id, index]));
  const matching = groups.filter((g) => {
    if (g.title !== group.title) return false;
    const win = normal.get(g.windowId);
    return win && win.incognito === selfWindow.incognito;
  });
  if (matching.length < 2) {
    await setDeferredMerge(groupId, false);
    return 0;
  }

  // Another duplicate may still be opening. Let it finish before moving tabs
  // out of it, so Chrome doesn't keep adding tabs to a group we removed.
  if (matching.some((g) => g.id !== groupId && newGroups.has(g.id))) {
    scheduleGroupMerge(groupId);
    return 0;
  }

  const times = await reconcileGroupTimes(groups);
  matching.sort(
    (a, b) =>
      (times[String(a.id)] ?? 0) - (times[String(b.id)] ?? 0) ||
      (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
  );
  const keep = matching[0];

  let merged = 0;
  for (const loser of matching.slice(1)) {
    const tabs = await chrome.tabs.query({ groupId: loser.id });
    const crossWindow = loser.windowId !== keep.windowId;
    const loserWindow = normal.get(loser.windowId);
    if (
      !force &&
      crossWindow &&
      settings.deferActiveMoves &&
      loserWindow?.focused &&
      tabs.some((tab) => tab.active)
    ) {
      await setDeferredMerge(loser.id, true);
      continue;
    }
    await setDeferredMerge(loser.id, false);
    if (await moveGroupTabsInto(keep, loser)) {
      await forgetGroup(loser.id);
      merged++;
    }
  }
  return merged;
}

// Merge every set of groups sharing a name, whatever window they are in. Used
// by the explicit "merge groups" button, which does not wait for a switch and
// ignores the setting that merges duplicates as they open, and by the check
// that runs when the worker starts.
async function mergeAllDuplicateGroups({ force = false } = {}) {
  const { settings } = await loadConfig();
  const [groups, windows] = await Promise.all([
    chrome.tabGroups.query({}),
    chrome.windows.getAll({ windowTypes: ["normal"] }),
  ]);
  const incognito = new Map(windows.map((w) => [w.id, w.incognito]));
  const name = (group) => `${incognito.get(group.windowId)}:${group.title}`;

  const counts = new Map();
  for (const group of groups) {
    if (!group.title) continue;
    counts.set(name(group), (counts.get(name(group)) ?? 0) + 1);
  }

  let merged = 0;
  for (const group of groups) {
    if (!group.title || counts.get(name(group)) < 2) continue;
    merged += await mergeDuplicateGroups(group.id, settings, { force });
  }
  return merged;
}

async function processDeferredMerges() {
  const ids = await getDeferredMerges();
  if (!ids.size) return;
  const { settings } = await loadConfig();
  if (!settings.enabled || !settings.mergeDuplicateGroups) return;
  for (const groupId of ids) {
    try {
      await mergeDuplicateGroups(groupId, settings);
    } catch (e) {
      console.error("autogroup:", e);
    }
  }
}

// Returns true if the tab was moved into a group. `force` applies the rules
// even when the tab is already grouped and the move would wait for a switch.
async function processTab(tab, config, { force = false } = {}) {
  const { rules, settings } = config;
  if (!settings.enabled || tab.pinned || (await isPaused(tab))) {
    await setDeferred(tab.id, false);
    return false;
  }

  const win = await chrome.windows.get(tab.windowId);
  if (win.type !== "normal") return false;

  const rule = findMatchingRule(rules, tab);
  if (!rule) {
    await setDeferred(tab.id, false);
    return false;
  }

  if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
    if (settings.skipGroupedTabs && !force) {
      await setDeferred(tab.id, false);
      return false;
    }
    const current = await chrome.tabGroups.get(tab.groupId);
    if (current.title === rule.group) {
      await setDeferred(tab.id, false);
      return false;
    }
  }

  const target = await findGroup(rule.group, tab);
  const crossWindow = target && target.windowId !== tab.windowId;
  if (crossWindow && tab.active && settings.deferActiveMoves && !force) {
    await setDeferred(tab.id, true);
    return false;
  }
  await setDeferred(tab.id, false);

  if (target) {
    if (crossWindow) {
      await retry(() =>
        chrome.tabs.move(tab.id, { windowId: target.windowId, index: -1 }),
      );
    }
    await retry(() => chrome.tabs.group({ groupId: target.id, tabIds: tab.id }));
    // Adding a tab to a collapsed group leaves the group collapsed, hiding the
    // new tab. Opening it makes the tab visible where it just went.
    if (target.collapsed) {
      await chrome.tabGroups.update(target.id, { collapsed: false });
    }
  } else {
    const groupId = await retry(() =>
      chrome.tabs.group({
        tabIds: tab.id,
        createProperties: { windowId: tab.windowId },
      }),
    );
    await chrome.tabGroups.update(groupId, {
      title: rule.group,
      color: rule.color,
    });
  }
  return true;
}

async function processTabId(tabId, options) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    await setDeferred(tabId, false); // Closed before we got to it.
    return false;
  }
  return processTab(tab, await loadConfig(), options);
}

async function processDeferred() {
  for (const tabId of await getDeferred()) await processTabId(tabId);
}

async function processAllTabs() {
  const config = await loadConfig();
  const tabs = await chrome.tabs.query({ windowType: "normal" });
  let moved = 0;
  for (const tab of tabs) {
    try {
      if (await processTab(tab, config)) moved++;
    } catch (e) {
      console.error("autogroup:", tab.url, e);
    }
  }
  return moved;
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url || change.title || change.pinned === false) {
    enqueue(() => processTabId(tabId));
  }
});

// Switching tabs is the cue to carry out moves that were waiting on the
// previously active tab.
chrome.tabs.onActivated.addListener(() =>
  enqueue(async () => {
    await processDeferred();
    await processDeferredMerges();
  }),
);

chrome.tabs.onRemoved.addListener((tabId) =>
  enqueue(async () => {
    await setDeferred(tabId, false);
    await setPaused("tab", tabId, false);
  }),
);

chrome.windows.onRemoved.addListener((windowId) =>
  enqueue(() => setPaused("window", windowId, false)),
);

// Saved groups can be reopened next to a live group with the same name. Wait
// for the new group to finish filling in, then merge it into the older one.
function scheduleGroupMerge(groupId) {
  clearTimeout(mergeTimers.get(groupId));
  mergeTimers.set(
    groupId,
    setTimeout(() => {
      mergeTimers.delete(groupId);
      enqueue(async () => {
        const { settings } = await loadConfig();
        if (!settings.enabled || !settings.mergeDuplicateGroups) {
          newGroups.delete(groupId);
          return;
        }
        const group = await chrome.tabGroups.get(groupId).catch(() => null);
        if (!group) {
          newGroups.delete(groupId);
          return;
        }
        // The title can arrive after the group itself is created.
        if (!group.title) return;
        try {
          await mergeDuplicateGroups(groupId, settings);
        } finally {
          newGroups.delete(groupId);
        }
      });
    }, 500),
  );
}

chrome.tabGroups.onCreated.addListener((group) => {
  newGroups.add(group.id);
  // Record creation order immediately, before a later group can be queued.
  enqueue(() => markNewGroup(group.id));
  scheduleGroupMerge(group.id);
});

chrome.tabGroups.onUpdated.addListener((group) => {
  if (newGroups.has(group.id) && group.title) scheduleGroupMerge(group.id);
});

chrome.tabGroups.onRemoved.addListener((group) => {
  newGroups.delete(group.id);
  clearTimeout(mergeTimers.get(group.id));
  mergeTimers.delete(group.id);
  enqueue(() => forgetGroup(group.id));
});

// Tabs joining a new group are a sign it is still being populated, so keep
// delaying the merge until the group goes quiet.
chrome.tabs.onUpdated.addListener((_tabId, change) => {
  if (
    change.groupId !== undefined &&
    change.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
    newGroups.has(change.groupId)
  ) {
    scheduleGroupMerge(change.groupId);
  }
});

// Groups restored with the browser session are already open when this worker
// starts, so they never fire onCreated. Check once for the duplicates they
// leave behind.
enqueue(async () => {
  const { settings } = await loadConfig();
  if (settings.enabled && settings.mergeDuplicateGroups) {
    await mergeAllDuplicateGroups();
  }
});

// The toolbar badge reads "off" on tabs that autogroup will leave alone.
async function updateBadge(tab) {
  const { settings } = await loadConfig();
  const state = await getPauseState(tab);
  const off = !settings.enabled || state.tab || state.window;
  await chrome.action.setBadgeText({ tabId: tab.id, text: off ? "off" : "" });
}

async function updateActiveBadges() {
  for (const tab of await chrome.tabs.query({ active: true })) {
    await updateBadge(tab).catch(() => {});
  }
}

chrome.action.setBadgeBackgroundColor({ color: "#777" });
chrome.tabs.onActivated.addListener(updateActiveBadges);
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.status === "loading") updateBadge(tab).catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" ? "settings" in changes : isPauseChange(changes)) {
    updateActiveBadges();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "applyAll") {
    enqueue(async () => sendResponse({ moved: await processAllTabs() }));
    return true; // Keep the channel open for the async response.
  }
  if (message?.type === "applyTabs") {
    enqueue(async () => {
      let moved = 0;
      for (const tabId of message.tabIds) {
        if (await processTabId(tabId, { force: true })) moved++;
      }
      sendResponse({ moved });
    });
    return true;
  }
  if (message?.type === "mergeGroups") {
    enqueue(async () =>
      sendResponse({
        merged: await mergeAllDuplicateGroups({ force: true }),
      }),
    );
    return true;
  }
});
