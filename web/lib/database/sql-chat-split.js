import {element, icon, iconButton} from "../../components/dom.js";

export function sqlChatSplit(root, editor, measure) {
  const chat = element("section", "ai-tab-chat sql-ai-pane");
  const header = element("header", "sql-toolbar sql-ai-header");
  const splitter = element("div", "sql-chat-divider");
  splitter.tabIndex = 0;
  splitter.setAttribute("role", "separator");
  splitter.setAttribute("aria-orientation", "vertical");
  splitter.setAttribute("aria-label", "Resize SQL and AI panes");
  splitter.setAttribute("aria-valuemin", "20");
  splitter.setAttribute("aria-valuemax", "80");
  let mode = "closed";
  const toggle = iconButton("sparkle", "Ask AI", () => setMode(mode === "closed" ? "split" : "closed"));
  const expandEditor = iconButton("expand-pane", "Expand SQL", () => setMode(mode === "editor" ? "split" : "editor"));
  const expandChat = iconButton("expand-pane", "Expand chat", () => setMode(mode === "chat" ? "split" : "chat"));
  const close = iconButton("close", "Close chat", () => {
    setMode("closed");
    toggle.focus();
  });
  header.append(element("strong", "", "SQL AI"), element("div", "spacer"), expandChat, close);
  chat.append(header);
  root.append(editor, splitter, chat);

  function setMode(value) {
    mode = value;
    editor.hidden = mode === "chat";
    chat.hidden = mode === "closed" || mode === "editor";
    splitter.hidden = mode !== "split";
    expandEditor.hidden = mode === "closed";
    toggle.hidden = mode === "editor";
    toggle.title = mode === "closed" ? "Ask AI" : "Hide AI";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-pressed", String(!chat.hidden));
    for (const [control, expanded, label] of [
      [expandEditor, mode === "editor", "Expand SQL"],
      [expandChat, mode === "chat", "Expand chat"],
    ]) {
      icon(control, expanded ? "split-pane" : "expand-pane");
      control.title = expanded ? "Restore split" : label;
      control.setAttribute("aria-label", control.title);
    }
    root.classList.toggle("sql-chat-open", mode === "split");
    measure();
  }

  let width = 36;
  function resize(percent) {
    width = Math.round(Math.max(20, Math.min(80, percent)));
    root.style.setProperty("--sql-chat-width", width + "%");
    splitter.setAttribute("aria-valuenow", String(100 - width));
    measure();
  }
  splitter.onpointerdown = event => {
    if (event.button !== 0) return;
    splitter.setPointerCapture(event.pointerId);
    splitter.focus();
  };
  splitter.onpointermove = event => {
    if (!splitter.hasPointerCapture(event.pointerId)) return;
    const rect = root.getBoundingClientRect();
    resize(100 * (rect.right - event.clientX) / rect.width);
  };
  splitter.onkeydown = event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Home") resize(80);
    else if (event.key === "End") resize(20);
    else resize(width + (event.key === "ArrowLeft" ? 3 : -3));
  };
  splitter.ondblclick = () => resize(36);
  setMode("closed");
  resize(width);
  return {chat, toggle, expandEditor, revealEditor: () => { if (mode === "chat") setMode("split"); }};
}
