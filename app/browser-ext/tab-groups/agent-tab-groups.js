// The agent app calls groupTab() here over CDP (Runtime.evaluate on this service worker):
// Chrome has no CDP command for tab groups, only this extension API.

// A listener for new tabs wakes this worker whenever an agent opens its tab, so the app finds it.
chrome.tabs.onCreated.addListener(() => {});

async function group(targetId, title) {
  const target = (await chrome.debugger.getTargets()).find((t) => t.id === targetId);
  if (target?.tabId === undefined) return "no-tab";
  const tab = await chrome.tabs.get(target.tabId);
  const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
  const group = groups.find((g) => g.title === title);
  if (group) {
    if (tab.groupId !== group.id) await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
    return "joined";
  }
  const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(groupId, { title, collapsed: false });
  return "created";
}

// One at a time: two helpers starting together would each create their own group of the same title.
let queue = Promise.resolve();
globalThis.groupTab = (targetId, title) => {
  const result = queue.then(() => group(targetId, title));
  queue = result.catch(() => undefined);
  return result;
};
