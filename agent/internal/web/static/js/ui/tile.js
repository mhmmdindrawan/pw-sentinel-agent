import { h, setText } from "../core/dom.js";

// tile is a stat tile whose value/sub text can be updated in place. Before
// the first update it shows a skeleton. With onclick it is a toggle button
// (aria-pressed) that filters the list below, like the status tabs above an
// issue stream.
export function tile(label, { icon, sub, onclick } = {}) {
  const value = h("div", { class: "value skeleton-text", text: "00" });
  const subEl = h("div", { class: "sub", text: sub || "" });
  const labelText = h("span", { text: label });
  const labelEl = h("div", { class: "label" }, icon, labelText);
  const el = onclick
    ? h("button", { type: "button", class: "tile", "aria-pressed": "false", onclick }, labelEl, value, subEl)
    : h("div", { class: "tile" }, labelEl, value, subEl);
  el.update = (v, s) => {
    value.classList.remove("skeleton-text");
    setText(value, v);
    if (s !== undefined) setText(subEl, s);
  };
  el.setLabel = (t) => setText(labelText, t);
  el.setPressed = (on) => el.setAttribute("aria-pressed", on ? "true" : "false");
  return el;
}
