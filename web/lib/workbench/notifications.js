import {$} from "../../components/dom.js";

let noticeTimer;

export function report(message, error = false) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").title = message;
  $("notice").classList.toggle("error", error);
  noticeTimer = setTimeout(() => { $("notice").textContent = ""; $("notice").title = ""; }, error ? 11000 : 4400);
}

export function handle(error) {
  report(error?.message || String(error), true);
}
