import {element, icon} from "../../components/dom.js";
import {markdown} from "../../components/markdown.js";

export function conversationHistory(messages) {
  return messages.filter(msg => !msg.error).slice(-8)
    .map(({role, content}) => ({role, content}));
}

export function chatMessage(message, previous, fillDraft) {
  const bubble = element("div", "ai-msg ai-msg-" + message.role + (message.error ? " ai-msg-error" : ""));
  bubble.append(element("div", "ai-msg-role", message.role === "user" ? "You" : "AI"));
  bubble.append(message.role === "assistant" && !message.error
    ? markdown(String(message.content || "")) : element("div", "ai-msg-text", message.content));
  if (message.error && previous?.role === "user") {
    const retry = element("button", "ai-msg-openui", "Edit and retry");
    retry.type = "button";
    retry.onclick = () => fillDraft(previous.content);
    bubble.append(retry);
  }
  return bubble;
}

export function chatComposer(tab, label, placeholder, {sendIcon} = {}) {
  const form = element("form", "ai-tab-form");
  const textarea = element("textarea", "ai-tab-input");
  textarea.rows = 2;
  textarea.placeholder = placeholder;
  textarea.setAttribute("aria-label", label);
  textarea.value = tab.draft || "";
  function fillDraft(text) {
    textarea.value = text;
    textarea.oninput();
    textarea.focus();
  }
  textarea.oninput = () => {
    tab.draft = textarea.value;
    sendBtn.disabled = tab.pending || !tab.draft.trim();
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
  };
  textarea.onkeydown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  const statusEl = element("div", "ai-tab-status");
  statusEl.setAttribute("role", "status");
  const sendBtn = element("button", "primary", "Send");
  sendBtn.type = "submit";
  if (sendIcon) {
    icon(sendBtn, sendIcon);
    sendBtn.classList.add("icon-btn");
    sendBtn.title = "Send";
    sendBtn.setAttribute("aria-label", "Send");
  }
  const formFoot = element("div", "ai-tab-form-foot");
  formFoot.append(statusEl, sendBtn);
  form.append(textarea, formFoot);

  return {form, textarea, fillDraft, statusEl, sendBtn};
}
