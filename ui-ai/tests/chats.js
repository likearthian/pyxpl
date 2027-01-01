import {createAITab} from "../../web/lib/notebook/ai-tab.js";

async function test() {
  const root = document.querySelector("main");
  const notebook = {kind: "notebook", name: "test.ipynb", path: "test.ipynb"};
  const workspace = {
    tabs: [notebook], addTab(tab) { this.tab = tab; },
    edit(tab) { tab.change++; }, renderTabs() {}, updateUnsaved() {}, refreshProject() {},
  };
  const ai = createAITab({}, {workspace}, {updateStatus() {}});
  const file = {
    notebookName: notebook.name, notebookPath: notebook.path, path: "test.ai.json",
    sidecar: {version: 1, messages: [{role: "user", content: "Revenue"}, {role: "assistant", content: "Chart", openui: "old"}],
      dashboard: {openui: "current", cachedResults: {sales: 42}}},
  };
  window.mygo = {call(method, path, revision, data) {
    if (method === "Workbench.SaveAISidecar") file.sidecar = JSON.parse(data);
    return file;
  }};
  const check = (value, label) => { if (!value) throw new Error(label); };
  const click = label => {
    const scope = root.querySelector("dialog[open]") || root;
    const button = [...scope.querySelectorAll("button")].find(b => b.textContent === label);
    check(button && !button.disabled, "Missing action " + label);
    button.click();
  };
  async function open() {
    await ai.openForNotebook(notebook);
    root.replaceChildren();
    ai.mount(workspace.tab, root);
    return workspace.tab;
  }
  let tab = await open();
  const input = root.querySelector("textarea");
  input.value = "Draft";
  input.dispatchEvent(new Event("input"));
  click("Manage");
  click("New chat");
  click("Create");
  check(!input.value && tab.chats.length === 2 && !tab.sidecar.dashboard.openui, "New chat isolation");
  click("Manage");
  click("Rename");
  root.querySelector("dialog input").value = "Expenses";
  click("Rename");
  click("Manage");
  root.querySelector(".ai-chat-open:not([aria-current])").click();
  check(input.value === "Draft" && tab.sidecar.dashboard.openui === "current", "Draft restore");
  await ai.save(tab);
  ai.unmount(tab);
  tab = await open();
  check(tab.chats.length === 2 && tab.chats[1].title === "Expenses", "Saved conversations");
  click("Manage");
  click("Clear chat");
  click("Cancel");
  check(tab.sidecar.messages.length === 2, "Cancel");
  click("Clear dashboard");
  click("Clear dashboard");
  check(!tab.sidecar.dashboard.openui && !tab.sidecar.messages[1].openui &&
    !Object.keys(tab.sidecar.dashboard.cachedResults).length, "Clear dashboard");
  tab.sidecar.dashboard.openui = "retained";
  click("Manage");
  click("Clear chat");
  click("Clear chat");
  check(!tab.sidecar.messages.length && tab.sidecar.dashboard.openui === "retained", "Clear chat only");
  click("Manage");
  click("Delete");
  click("Delete chat");
  check(tab.chats.length === 1 && tab.sidecar.title === "Expenses", "Delete active");
  click("Manage");
  click("Clear all");
  click("Clear all");
  await ai.save(tab);
  check(!file.sidecar.title && !file.sidecar.messages.length && !file.sidecar.otherChats.length &&
    !file.sidecar.dashboard.openui, "Clear all");
}

test().then(() => document.querySelector("#result").textContent = "PASS",
  error => document.querySelector("#result").textContent = "FAIL " + error.stack);
