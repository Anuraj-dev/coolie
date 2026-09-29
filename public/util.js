export function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export const $ = (id) => document.getElementById(id);

export function show(...ids) {
  for (const el of document.querySelectorAll("main > section")) el.classList.toggle("hidden", !ids.includes(el.id));
}

/** Build an element without innerHTML so user-supplied names can't inject markup. */
export function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter((c) => c != null));
  return el;
}

/**
 * Luggage for the progress track: one trunk per file, stacked three high, the first `arrived` solid.
 * Past `max` files the last slot becomes a "+N" count. `newest` gets a landing bounce.
 */
export function trunks(count, arrived, newest = -1, max = 9) {
  const shown = count > max ? max - 1 : count;
  const cols = [];
  for (let i = 0; i < shown; i++) {
    if (i % 3 === 0) cols.push(h("div", { className: "col" }));
    const trunk = h("img", { src: "/art/trunk.webp", alt: "", width: 256, height: 197 });
    trunk.className = i >= arrived ? "waiting" : i === newest ? "arrived" : "";
    trunk.style.rotate = `${((i * 37) % 7) - 3}deg`;
    cols.at(-1).append(trunk);
  }
  if (count > shown) cols.push(h("span", { className: "more" }, `+${count - shown}`));
  return cols;
}
