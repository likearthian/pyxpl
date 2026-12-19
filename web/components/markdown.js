import {element} from "./dom.js";
import {escapeHTML} from "../lib/text.js";

export function markdown(source) {
  const block = element("div", "markdown-content");
  const inline = (text) => escapeHTML(text).replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\*([^*]+)\*/g, "<em>$1</em>");
  let list;
  let code;
  for (const line of source.split("\n")) {
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      const item = /^\s*[-*]\s+(.+)$/.exec(line);
      if (/^\x60{3}/.test(line)) {
        list = null;
        if (code) code = null;
        else { code = element("pre"); block.append(code); }
      } else if (code) {
        code.append(document.createTextNode(line + "\n"));
      } else if (item) {
        if (!list) { list = element("ul"); block.append(list); }
        const child = element("li");
        child.innerHTML = inline(item[1]);
        list.append(child);
      } else if (line.trim()) {
        list = null;
        const child = element(heading ? "h" + heading[1].length : "p");
        child.innerHTML = inline(heading ? heading[2] : line);
        block.append(child);
      } else list = null;
  }
  if (!block.children.length) block.append(element("p", "", "Double-click to edit Markdown."));
  return block;
}
