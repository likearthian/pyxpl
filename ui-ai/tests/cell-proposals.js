import {createAITab} from "../../web/lib/notebook/ai-tab.js";

async function test() {
  const root = document.querySelector("main");
  let code = {id: "original", cell_type: "code", source: ["x = 1\n"], outputs: [], metadata: {tag: "keep"}};
  let notebook = {kind: "notebook", name: "test.ipynb", path: "test.ipynb", revision: "original",
    change: 0, book: {nbformat_minor: 5, cells: [code]}};
  const workspace = {
    tabs: [notebook], addTab(tab) { this.tab = tab; }, edit(tab) { tab.change++; },
    renderTabs() {}, updateUnsaved() {}, async refreshProject() {},
  };
  const view = {updateStatus() {}};
  let ai = createAITab({project: {}}, {workspace}, view);
  const check = (condition, label) => { if (!condition) throw new Error(label); };
  const sidecar = {
    notebookName: notebook.name, notebookPath: notebook.path, path: "test.ai.json", revision: "chat",
    sidecar: {version: 1, messages: []},
  };
  let diskRevision = notebook.revision;
  window.mygo = {call(method, ...args) {
    if (method === "Workbench.OpenAISidecar") return structuredClone(sidecar);
    if (method === "Workbench.SaveAISidecar") {
      sidecar.sidecar = JSON.parse(args[2]);
      return structuredClone(sidecar);
    }
    if (method === "Workbench.Open") return {revision: diskRevision};
    check(method === "Workbench.AskAITab", "Unexpected IPC");
    check(args.at(-1).cells[0].source === "x = 1\n", "Selected cell missing from context");
    return {reply: "Review the cell changes.", openui: "", cell_edits: [
      {cell: 1, cell_type: "code", source: "x = 2\n"},
      {cell: 0, cell_type: "markdown", source: "# Result"},
    ]};
  }};
  async function open() {
    await ai.openForNotebook(notebook);
    ai.mount(workspace.tab, root);
  }
  await open();
  const click = label => {
    const scope = root.querySelector("dialog[open]") || root;
    const button = [...scope.querySelectorAll("button")].find(button => button.textContent === label);
    check(button && !button.disabled, "Missing action: " + label);
    button.click();
  };
  async function review() {
    const textarea = root.querySelector("textarea");
    textarea.value = "Update x and add a heading";
    textarea.dispatchEvent(new Event("input"));
    click("Send");
    await waitFor(() => !workspace.tab.pending, "AI response timed out");
    click("Review cell changes");
  }
  async function waitFor(condition, label) {
    for (let i = 0; i < 40; i++) {
      if (condition()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(label);
  }
  async function apply() {
    const button = [...root.querySelectorAll("dialog[open] button")].find(button => button.textContent === "Apply changes");
    click("Apply changes");
    await waitFor(() => !button.disabled, "Approval timed out");
  }

  await review();
  check(root.querySelector("dialog[open]").textContent.includes("+ x = 2"), "Diff preview absent");
  check(code.source[0] === "x = 1\n" && notebook.book.cells.length === 1, "Edited before approval");
  click("Discard proposal");
  check(notebook.change === 0 && notebook.book.cells.length === 1, "Discard mutated notebook");

  await review();
  click("Cancel");
  await ai.save(workspace.tab);
  check(sidecar.sidecar.messages.some(message => message.cellProposal?.changes.length === 2), "Proposal missing from save");
  ai.unmount(workspace.tab);
  root.replaceChildren();
  notebook = structuredClone(notebook);
  code = notebook.book.cells[0];
  workspace.tabs = [notebook];
  ai = createAITab({project: {}}, {workspace}, view);
  await open();
  click("Review cell changes");
  check(root.querySelector("dialog[open]").textContent.includes("+ x = 2"), "Saved diff missing after reopen");
  diskRevision = "external edit";
  await apply();
  check(root.querySelector("dialog[open] [role=status]").textContent.includes("changed on disk"), "Disk change was accepted");
  diskRevision = notebook.revision;
  code.source = "x = 9\n";
  await apply();
  check(root.querySelector("dialog[open] [role=status]").textContent.includes("notebook changed"), "Stale proposal accepted");
  check(code.source === "x = 9\n" && notebook.book.cells.length === 1 && notebook.change === 0, "Stale edit partly applied");
  code.source = ["x = 1\n"];
  await apply();
  check(code.source === "x = 2\n" && code.id === "original" && code.metadata.tag === "keep", "Replacement failed");
  check(notebook.book.cells[1]?.source === "# Result" && notebook.change === 1, "Append or dirty tracking failed");
  await ai.save(workspace.tab);
  check(!sidecar.sidecar.messages.some(message => message.cellProposal), "Applied proposal remained pending");
}

test().then(() => document.querySelector("#result").textContent = "PASS",
  error => document.querySelector("#result").textContent = "FAIL " + error.message);
