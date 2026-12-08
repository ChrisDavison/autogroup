# Autogroup

A browser extension for Chrome and other Chromium-based browsers (Brave,
Edge, Vivaldi, …) that moves tabs into named tab groups using rules, e.g.
"YouTube pages with *ASMR* in the title go to the **Media** group".

## Install

1. Open `chrome://extensions` and turn on **Developer mode**. (Other Chromium
   browsers redirect this address to their own extensions page.)
2. Click **Load unpacked** and choose the `src/` folder.
3. Click the extension's toolbar icon, then **Edit rules…**, to add rules.

After changing code, click the reload button on the extension's card.

## How rules work

Each rule has:

- **Group name** and **colour**. The colour is only used when the extension
  creates the group.
- **Domain** (optional). `youtube.com` also matches subdomains like
  `www.youtube.com`.
- **Pattern** (optional). A case-insensitive regular expression tested against
  the tab's **URL**, **title**, or **either**. Match on the title when the
  thing you care about isn't in the URL: a YouTube video's URL is just
  `watch?v=…`.

A rule needs a domain, a pattern, or both. Rules are checked top to bottom, and
the first match wins.

When a tab's URL or title changes and a rule matches:

- If a group with that exact name is open, the tab joins it, even if the
  group is in a different window. Groups in the tab's own window are
  preferred. If that group is collapsed, it opens so the new tab is visible.
- Otherwise, a new group is created in the tab's current window.
- Pinned tabs, tabs that match no rule, and tabs in popup or app windows are
  left alone.

By default, tabs that are already in a tab group are also left alone, so
groups you make by hand stay where you put them. Turn off **Leave tabs that
are already in a group alone** in the options to let rules regroup them.

If a match would move the tab you're looking at into another window, the move
waits until you switch to a different tab. You can turn this off in the
options.

Groups are found by name, so there's nothing to set up. To keep "Media" in its
own window, drag the group into a window once. From then on, new matches go
there. This also holds after a restart, as long as the browser is set to reopen
your previous tabs, because it restores groups with their names.

If a group is opened with the same name as a group that is already around (for
example, by reopening a saved group), the newer group is merged into the older
one. The older group keeps its window, position and colour, and opens if it was
collapsed so the merged tabs are visible. This also works across windows, and
duplicates that were already open when the extension started are merged too.
Turn off **Merge groups that share a name when one is opened** in the options
to keep duplicates separate.

## Pausing

The toolbar popup has switches to pause autogrouping for the current tab or the
whole window. Paused tabs, and every tab in a paused window, are never moved or
grouped. Tabs elsewhere can still be moved into groups that live in a paused
window. The toolbar icon shows an "off" badge while the current tab is paused.

Pauses last until the browser restarts, and a pause ends when its tab or window
closes. After you unpause, the tab is sorted the next time its URL or title
changes.

The popup also has a switch that turns autogrouping off everywhere.

## Applying rules to existing tabs

**Apply rules to open tabs** on the options page runs the rules over every
tab you already have open. Tabs that are already in a group are skipped when
that setting is on.

The toolbar popup's **Apply rules to this tab** button runs the rules on the
current tab immediately, even if it's already in a group and even if the move
would otherwise wait for you to switch tabs. Use it to undo a manual grouping
that the rules disagree with.

Select several tabs before opening the popup and the same button reads
**Apply rules to N selected tabs**, then runs the rules on all of them at once.
It says how many of the selected tabs match a rule.

**Merge groups with the same name** in the toolbar popup, and on the options
page, merges every set of groups sharing a name right away, instead of waiting
for one of them to be reopened. As usual the oldest group in each set keeps its
window, position and colour. This works whether or not the merge setting above
is on.

## Development

```sh
npm test   # unit tests for rule matching (Node 20+)
```

- `src/rules.js` holds rule validation, matching, and storage. Rules are
  stored in `chrome.storage.sync`.
- `src/background.js` is the service worker that watches tabs and moves them.
- `src/pause.js` stores per-tab and per-window pauses in
  `chrome.storage.session`.
- `src/options.*` is the rules editor; `src/popup.*` is the toolbar popup.
