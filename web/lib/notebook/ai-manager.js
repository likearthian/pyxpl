import {element} from "../../components/dom.js";

export function normalizeChat(raw = {}) {
  const dashboard = raw.dashboard || {};
  return {
    title: typeof raw.title === "string" ? raw.title : "",
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    dashboard: {
      title: typeof dashboard.title === "string" ? dashboard.title : "",
      openui: typeof dashboard.openui === "string" ? dashboard.openui : "",
      cachedResults: dashboard.cachedResults && typeof dashboard.cachedResults === "object"
        ? dashboard.cachedResults : {},
    },
  };
}

export function chatName(chat) {
  return chat.title || chat.messages.find(message => message.role === "user")?.content?.slice(0, 60) || "New chat";
}

export function createChatManager(tab, onChange) {
  const dialog = element("dialog", "ai-manager");
  dialog.setAttribute("aria-label", "Manage chats and dashboards");

  function button(label, action, style = "tool") {
    const node = element("button", style, label);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function finish(chat, reset = false) {
    dialog.close();
    onChange(chat, reset);
  }

  function prompt(title, description, label, apply, initial) {
    const form = element("form");
    const input = element("input");
    const editing = initial !== undefined;
    form.append(element("h2", "", title), element("p", "", description));
    if (editing) {
      input.value = initial;
      input.maxLength = 80;
      input.required = true;
      input.setAttribute("aria-label", "Chat name");
      form.append(input);
    }
    const actions = element("div", "dialog-actions");
    const submit = button(label, null, editing ? "primary" : "danger");
    submit.type = "submit";
    actions.append(button("Cancel", list), submit);
    form.append(actions);
    form.onsubmit = event => {
      event.preventDefault();
      if (!editing || input.value.trim()) apply(input.value.trim());
    };
    dialog.replaceChildren(form);
    if (editing) input.select();
    else actions.firstChild.focus();
  }

  function list() {
    const current = tab.sidecar;
    const head = element("div", "dialog-head");
    head.append(element("h2", "", "Chats and dashboards"),
      button("New chat", () => prompt("New chat", "Start with an empty conversation and dashboard.", "Create", title => {
        const chat = normalizeChat({title});
        tab.chats.unshift(chat);
        finish(chat);
      }, "Chat " + (tab.chats.length + 1)), "primary"));
    const rows = element("div", "ai-chat-list");
    for (const chat of tab.chats) {
      const active = chat === current;
      const name = chatName(chat);
      const row = element("div", "ai-chat-row");
      const open = button("", () => active ? dialog.close() : finish(chat), "ai-chat-open");
      open.title = name;
      if (active) open.setAttribute("aria-current", "true");
      open.append(element("strong", "", name), element("span", "",
        (active ? "Current · " : "") + chat.messages.length + (chat.messages.length === 1 ? " message" : " messages") +
        (chat.dashboard.openui ? " · Dashboard" : "")));
      const rename = button("Rename", () => prompt("Rename chat", "Choose a name for this conversation.", "Rename", title => {
        chat.title = title;
        finish(current);
      }, name));
      const remove = button("Delete", () => prompt("Delete chat?", "Remove “" + name + "” and its dashboard, saved versions and draft.", "Delete chat", () => {
        tab.chats.splice(tab.chats.indexOf(chat), 1);
        finish(active ? tab.chats[0] : current);
      }), "tool danger");
      row.append(open, rename);
      if (tab.chats.length > 1) row.append(remove);
      rows.append(row);
    }

    const controls = element("div", "ai-clear-controls");
    const messages = button("Clear chat", () => prompt("Clear chat?", "Remove messages, draft and earlier dashboard versions from “" +
      chatName(current) + "”. The current dashboard stays available.", "Clear chat", () => {
      current.messages = [];
      tab.draft = "";
      finish(current);
    }));
    messages.disabled = !current.messages.length && !tab.draft;
    const dashboard = button("Clear dashboard", () => prompt("Clear dashboard?", "Remove the current dashboard, all its versions and cached results from “" +
      chatName(current) + "”. Chat text stays available.", "Clear dashboard", () => {
      current.dashboard = normalizeChat().dashboard;
      for (const message of current.messages) delete message.openui;
      finish(current, true);
    }));
    dashboard.disabled = !current.dashboard.openui && !current.messages.some(m => m.openui) &&
      !Object.keys(current.dashboard.cachedResults).length;
    controls.append(messages, dashboard);
    const footer = element("div", "dialog-actions");
    const all = button("Clear all", () => prompt("Clear all chats and dashboards?",
      "Remove every chat, draft, dashboard and cached result for this notebook. Notebook cells and outputs stay unchanged.", "Clear all", () => {
        tab.chats = [normalizeChat()];
        finish(tab.chats[0], true);
      }), "danger");
    footer.append(all, button("Done", () => dialog.close(), "primary"));
    dialog.replaceChildren(head, rows, element("strong", "", "Current chat"), controls,
      element("p", "", "Use Save in the AI tab to keep changes on disk."), footer);
    if (dialog.open) head.lastChild.focus();
  }

  const manage = button("Manage", () => {
    list();
    dialog.showModal();
  });
  manage.setAttribute("aria-haspopup", "dialog");
  manage.title = "Manage chats and dashboards";
  return {manage, dialog};
}
