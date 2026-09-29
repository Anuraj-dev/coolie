import { $, h, show, formatBytes, formatDuration, trunks } from "/util.js";

const dropId = location.pathname.split("/")[2];
// The token lives in the URL fragment, so it never reaches the server except in our own header.
const token = location.hash.slice(1);
const PARALLEL_PARTS = 4;
const MAX_TRIES = 5;
const FRESH = "Run /coolie in Discord again to get a fresh one.";

/** @type {{file: File, status: string, fileId?: string, loaded: number[], xhrs: Set<XMLHttpRequest>, error?: string, el?: HTMLElement}[]} */
const items = [];
let info;
let wantPost = false;
let posting = false;
let wakeLock = null;
const speed = { bytes: 0, at: 0, rate: 0 };

init();

async function init() {
  if (!dropId || !token) return dead("This link is incomplete", "Open the Pick files button from Discord again.");
  try {
    info = await api("GET", "");
  } catch (e) {
    return dead("This link doesn't work", e.status === 404 ? FRESH : e.message);
  }
  if (info.status === "expired") return dead("Gayab.", "These files already expired. Run /coolie to send more.");
  if (info.status === "abandoned")
    return dead("Link expired", "Upload links work for 2 hours. Run /coolie in Discord again.");
  if (info.status === "ready") return posted(info, true);

  $("hello").textContent = `Kya bhejna hai, ${info.senderName}?`;
  $("limits").textContent =
    `${formatBytes(info.maxFileBytes)} per file · ${formatBytes(info.quotaLeftBytes)} left today · ` +
    `gone ${info.ttlHours}h after you finish`;
  renderManifest();
  show("picker");

  const drop = $("drop");
  $("input").addEventListener("change", (e) => {
    addFiles(e.target.files);
    e.target.value = "";
  });
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    addFiles(e.dataTransfer.files);
  });
  $("post").addEventListener("click", () => {
    wantPost = true;
    maybePost();
    renderControls();
  });
  addEventListener("beforeunload", (e) => {
    if (busy() || posting) e.preventDefault();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (busy()) keepAwake();
    // Back from Discord's picker before uploading: show who they just picked.
    if (!items.length)
      api("GET", "")
        .then((fresh) => {
          if (items.length || fresh.status !== "open") return;
          info = fresh;
          renderManifest();
        })
        .catch(() => {});
  });
}

// ─── Queue ──────────────────────────────────────────────────────────────────

function addFiles(fileList) {
  for (const file of fileList) {
    const item = { file, status: "queued", loaded: [], xhrs: new Set() };
    if (file.size === 0) Object.assign(item, { status: "rejected", error: "Empty file" });
    else if (file.size > info.maxFileBytes)
      Object.assign(item, { status: "rejected", error: `Too big — max ${formatBytes(info.maxFileBytes)}` });
    items.push(item);
    $("files").append(renderItem(item));
  }
  renderManifest();
  pump();
  renderControls();
}

const busy = () => items.some((i) => i.status === "queued" || i.status === "uploading");

// One file at a time (so the first file finishes early), several parts of it in parallel.
function pump() {
  if (items.some((i) => i.status === "uploading")) return;
  const next = items.find((i) => i.status === "queued");
  if (next) {
    upload(next).then(pump);
  } else {
    releaseWake();
    maybePost();
  }
  renderControls();
}

async function upload(item) {
  if (!items.some((i) => i.status === "done")) new Image().src = "/art/coolie-wave.webp"; // warm the finish art
  item.status = "uploading";
  item.error = undefined;
  keepAwake();
  renderItem(item);
  try {
    const { fileId, partSize } = await api("POST", "/files", {
      name: item.file.name,
      size: item.file.size,
      type: item.file.type,
    });
    item.fileId = fileId;
    const count = Math.ceil(item.file.size / partSize);
    item.loaded = new Array(count).fill(0);
    const parts = new Array(count);
    let next = 0;
    const worker = async () => {
      while (next < count) {
        if (item.status !== "uploading") throw new Error("cancelled");
        const i = next++;
        parts[i] = await putPartWithRetry(item, i, partSize);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_PARTS, count) }, worker));
    await api("POST", `/files/${fileId}/complete`, { parts });
    item.status = "done";
  } catch (e) {
    for (const xhr of item.xhrs) xhr.abort();
    // Release the server-side upload so it doesn't block posting or eat quota.
    if (item.fileId) api("DELETE", `/files/${item.fileId}`).catch(() => {});
    item.fileId = undefined;
    if (item.status === "removed") return;
    item.status = "failed";
    item.error = e.message;
  }
  renderItem(item);
  renderControls();
}

async function putPartWithRetry(item, i, partSize) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await putPart(item, i, partSize);
    } catch (e) {
      if (item.status !== "uploading" || e.fatal || attempt >= MAX_TRIES) throw e;
      item.loaded[i] = 0;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }
}

// XHR, not fetch: fetch can't report upload progress.
function putPart(item, i, partSize) {
  const blob = item.file.slice(i * partSize, Math.min((i + 1) * partSize, item.file.size));
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    item.xhrs.add(xhr);
    xhr.open("PUT", `/api/drops/${dropId}/files/${item.fileId}/parts/${i + 1}`);
    xhr.setRequestHeader("x-coolie-token", token);
    xhr.upload.onprogress = (e) => {
      item.loaded[i] = e.loaded;
      scheduleProgress(item);
    };
    xhr.onload = () => {
      item.xhrs.delete(xhr);
      if (xhr.status === 200) {
        item.loaded[i] = blob.size;
        return resolve(JSON.parse(xhr.responseText));
      }
      let message = `Upload failed (${xhr.status})`;
      try {
        message = JSON.parse(xhr.responseText).error || message;
      } catch {}
      const retryable = xhr.status >= 500 || xhr.status === 408 || xhr.status === 429;
      reject(Object.assign(new Error(message), { fatal: !retryable }));
    };
    xhr.onerror = () => {
      item.xhrs.delete(xhr);
      reject(new Error("Network hiccup"));
    };
    xhr.onabort = () => {
      item.xhrs.delete(xhr);
      reject(new Error("cancelled"));
    };
    xhr.send(blob);
  });
}

function remove(item) {
  const wasUploading = item.status === "uploading";
  if (item.status === "done") api("DELETE", `/files/${item.fileId}`).catch(() => {});
  item.status = "removed";
  if (wasUploading) for (const xhr of item.xhrs) xhr.abort(); // upload()'s catch releases the server side
  items.splice(items.indexOf(item), 1);
  item.el.remove();
  pump();
}

function retry(item) {
  item.status = "queued";
  item.error = undefined;
  item.loaded = [];
  renderItem(item);
  pump();
}

// ─── Posting ────────────────────────────────────────────────────────────────

async function maybePost() {
  if (!wantPost || posting || busy()) return renderControls();
  if (items.some((i) => i.status === "failed")) {
    wantPost = false;
    return renderControls("Some files failed. Retry or remove them, then tap Done.");
  }
  if (!items.some((i) => i.status === "done")) return renderControls();
  posting = true;
  renderControls();
  try {
    posted(await api("POST", "/finish"), false);
  } catch (e) {
    posting = false;
    wantPost = false;
    renderControls(e.message);
  }
}

const VIA = {
  dm: ["✓", "In their DMs"],
  channel: ["#", "DMs closed · pinged in the channel"],
  failed: ["!", "Couldn't reach · share the link yourself"],
  pending: ["…", "Still on the way"],
  role: ["@", "Role tagged in the channel"],
};

/** The private delivery report: who got it, how, and the link to share by hand if needed. */
function posted({ url, expiresAt, posted: didPost, mode, recipients = [] }, already) {
  posting = false; // finished: leaving the page is safe now, so no "leave site?" prompt
  releaseWake();
  $("share").value = url;
  const left = already && expiresAt ? formatDuration(expiresAt - Date.now()) : `${info.ttlHours}h`;
  if (!didPost) {
    $("posted-title").textContent = "Packed, but Coolie couldn't deliver";
    $("posted-text").textContent = `Coolie can't post in that channel or reach anyone's DMs. Share this link yourself. It works for ${left}.`;
  } else if (already) {
    $("posted-title").textContent = "Already delivered";
    $("posted-text").textContent = `Downloads are open for another ${left}. Here's who got it, and the link again.`;
  } else {
    $("posted-text").textContent = `Downloads are open. Every message now has a Download button. Gone in ${left}.`;
  }

  // In channel mode everyone is tagged in the post on purpose, not as a closed-DMs fallback.
  const tagged = (p) => (mode === "channel" && p.via === "channel" ? "Tagged in the channel" : undefined);
  const row = (via, name, text) =>
    h("li", { className: via }, h("span", { className: "mark", ariaHidden: "true" }, VIA[via][0]), h("b", { title: name }, name), h("small", {}, text ?? VIA[via][1]));
  $("report").replaceChildren(
    ...(recipients.length
      ? recipients.map((p) => row(VIA[p.via] ? p.via : "pending", p.via === "role" ? `@${p.name}` : p.name, tagged(p)))
      : [didPost ? row("dm", "The channel", "Posted with a Download button") : row("failed", "The channel", "Couldn't post · share the link yourself")]),
  );

  $("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
      $("copy").textContent = "Copied!";
    } catch {
      $("share").select();
      $("copy").textContent = "Selected";
    }
  };
  show("posted");
}

// ─── Rendering ──────────────────────────────────────────────────────────────

function renderItem(item) {
  if (!item.el) {
    item.el = h("li", { className: "file" });
  }
  const { file, status } = item;
  const uploaded = item.loaded.reduce((a, b) => a + b, 0);
  let meta = formatBytes(file.size);
  if (status === "queued") meta = `Waiting · ${meta}`;
  if (status === "uploading")
    meta = `${Math.floor((uploaded / file.size) * 100)}% · ${formatBytes(uploaded)} of ${formatBytes(file.size)}`;
  if (status === "done") meta = `Uploaded · ${meta}`;
  if (status === "failed" || status === "rejected") meta = item.error;

  const actions = h("div", { className: "actions" });
  if (status === "failed") actions.append(h("button", { className: "ghost", onclick: () => retry(item) }, "Retry"));
  if (!posting)
    actions.append(
      h("button", { className: "ghost icon", title: "Remove", ariaLabel: "Remove", onclick: () => remove(item) }, "×"),
    );

  const pct = status === "done" ? 100 : status === "uploading" ? (uploaded / file.size) * 100 : 0;
  item.el.className = `file ${status}`;
  item.el.replaceChildren(
    h("div", { className: "name", title: file.name }, file.name),
    actions,
    h("div", { className: `meta${status === "failed" || status === "rejected" ? " bad" : ""}` }, meta),
    h("div", { className: "bar" }, h("i", { style: `width:${pct}%` })),
  );
  return item.el;
}

let progressFrame = 0;
function scheduleProgress(item) {
  if (progressFrame) return;
  progressFrame = requestAnimationFrame(() => {
    progressFrame = 0;
    renderItem(item);
    renderControls();
  });
}

function renderControls(message) {
  const live = items.filter((i) => ["queued", "uploading", "done"].includes(i.status));
  const button = $("post");
  button.disabled = posting || !live.length || (wantPost && busy());
  button.textContent = posting
    ? "Unlocking…"
    : wantPost && busy()
      ? "Unlocks when uploads finish…"
      : "Done — unlock downloads";
  $("drop").classList.toggle("compact", items.length > 0);
  $("drop-title").textContent = items.length ? "Add more files" : "Tap to pick files";

  const total = live.reduce((a, i) => a + i.file.size, 0);
  const done = live.reduce((a, i) => a + (i.status === "done" ? i.file.size : i.loaded.reduce((x, y) => x + y, 0)), 0);
  const now = performance.now();
  if (now - speed.at > 1000) {
    const rate = speed.at ? ((done - speed.bytes) / (now - speed.at)) * 1000 : 0;
    speed.rate = speed.rate ? speed.rate * 0.6 + rate * 0.4 : rate;
    speed.bytes = done;
    speed.at = now;
  }
  const fraction = total ? done / total : 0;
  $("track").classList.toggle("hidden", !live.length);
  $("runner").style.setProperty("--p", fraction.toFixed(4));
  $("runner").classList.toggle("moving", busy());
  renderPile(live.length, live.filter((i) => i.status === "done").length);
  $("sum-left").replaceChildren(h("b", { className: "pct" }, `${Math.floor(fraction * 100)}%`), ` ${formatBytes(done)} of ${formatBytes(total)}`);
  $("sum-right").textContent = busy()
    ? speed.rate > 0
      ? `${formatBytes(speed.rate)}/s · ${formatDuration(((total - done) / speed.rate) * 1000)} left`
      : "Starting…"
    : live.length && live.every((i) => i.status === "done")
      ? "All packed"
      : "";

  const notice = $("notice");
  notice.classList.toggle("error", !!message);
  notice.textContent =
    message ??
    (busy()
      ? "Keep this tab open until the upload finishes. After that, close it and go."
      : "Pick more files, or tap Done when you're ready.");
}

// Trunks pile up at the far end of the platform; delivered ones turn solid.
let pileKey = "";
function renderPile(count, arrived) {
  const key = `${count}:${arrived}`;
  if (key === pileKey) return;
  const newest = pileKey && Number(pileKey.split(":")[1]) < arrived ? arrived - 1 : -1;
  pileKey = key;
  $("pile").replaceChildren(...trunks(count, arrived, newest));
}

const initial = (name) => ([...name.trim()][0] ?? "?").toUpperCase();

function renderManifest() {
  const people = info.recipients ?? [];
  const before = !items.length;
  const channel = info.mode === "channel";
  const label = (p) => (p.via === "role" ? `@${p.name}` : p.name);
  $("manifest").replaceChildren(
    h("span", { className: "eyebrow" }, people.length ? (channel ? "Coolie tags" : "Coolie delivers to") : "Nobody picked"),
    h(
      "ul",
      { className: "chips" },
      ...(people.length
        ? people.map((p) => h("li", { className: "chip", title: label(p) }, h("i", { ariaHidden: "true" }, p.via === "role" ? "@" : initial(p.name)), h("span", {}, label(p))))
        : [h("li", { className: "chip channel" }, h("i", { ariaHidden: "true" }, "#"), h("span", {}, "The channel"))]),
    ),
    people.length
      ? channel
        ? h("p", {}, h("b", {}, "in the channel."), " The post shows live progress from your first file.")
        : h("p", {}, h("b", {}, "via DM."), " Their DMs show live progress from your first file.")
      : h(
          "p",
          {},
          h("b", {}, "Coolie posts in the channel."),
          before ? " Want DMs or tags instead? Pick people in the Discord reply before you upload." : null,
        ),
  );
}

// ─── Plumbing ───────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const res = await fetch(`/api/drops/${dropId}${path}`, {
    method,
    headers: { "x-coolie-token": token, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 410)
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

// Phones kill uploads when the screen sleeps; hold it awake while bytes are moving.
async function keepAwake() {
  try {
    if (!wakeLock && navigator.wakeLock && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => (wakeLock = null));
    }
  } catch {}
}

function releaseWake() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function dead(title, text) {
  $("dead-title").textContent = title;
  $("dead-text").textContent = text;
  show("dead");
}
