import { $, h, show, formatBytes, formatDuration, trunks } from "/util.js";

const dropId = location.pathname.split("/")[2];
// While the sender is still uploading, check back this often; the page unlocks by itself.
const POLL_MS = 3000;
let senderName = "";
let wasUploading = false;
let pileCount = -1;

init();

async function init() {
  route(await load());
}

async function load() {
  try {
    const res = await fetch(`/api/drops/${dropId}`, { cache: "no-store" });
    return { res, drop: await res.json().catch(() => ({})) };
  } catch {
    return { res: null, drop: {} };
  }
}

function route({ res, drop }) {
  if (drop.senderName) senderName = drop.senderName;
  if (res?.status === 202 && drop.status === "uploading") {
    uploading(drop);
    return setTimeout(poll, POLL_MS);
  }
  if (res?.ok && drop.status === "ready") return ready(drop);
  gone(res);
}

async function poll() {
  if (document.hidden) return document.addEventListener("visibilitychange", poll, { once: true });
  const result = await load();
  // A blip mid-wait shouldn't bin a live page; keep the last progress and try again.
  if (!result.res || result.res.status >= 500) {
    $("up-right").textContent = "Reconnecting…";
    return setTimeout(poll, POLL_MS);
  }
  route(result);
}

// ─── Uploading: the coolie walks as the sender's bytes arrive ────────────────

function uploading({ fileCount, totalBytes, uploadedBytes }) {
  wasUploading = true;
  const fraction = totalBytes ? Math.min(1, uploadedBytes / totalBytes) : 0;
  const pct = Math.floor(fraction * 100);
  const packed = totalBytes > 0 && uploadedBytes >= totalBytes;

  $("up-title").textContent = packed ? `${senderName} is almost done` : `${senderName} is sending you files`;
  $("up-sub").textContent = fileCount
    ? `${fileCount} file${fileCount === 1 ? "" : "s"} · ${formatBytes(totalBytes)} so far. Coolie's carrying them over, and this page unlocks by itself.`
    : "Packing the first file. This page unlocks by itself.";
  $("up-left").replaceChildren(
    h("b", { className: "pct" }, `${pct}%`),
    ` ${formatBytes(uploadedBytes)} of ${formatBytes(totalBytes)}`,
  );
  $("up-right").textContent = packed ? `Waiting for ${senderName} to finish` : "Live";
  $("runner").style.setProperty("--p", fraction.toFixed(4));
  $("runner").classList.toggle("moving", !packed);
  if (fileCount !== pileCount) $("pile").replaceChildren(...trunks(fileCount, fileCount));
  pileCount = fileCount;
  document.title = `${pct}% · ${senderName}'s files · Coolie`;
  show("uploading");
}

// ─── Ready ──────────────────────────────────────────────────────────────────

function ready(drop) {
  const total = drop.files.reduce((a, f) => a + f.size, 0);
  const count = drop.files.length;
  $("title").textContent = `${drop.senderName} sent ${count} file${count === 1 ? "" : "s"} · ${formatBytes(total)}`;
  document.title = `${drop.senderName}'s files · Coolie`;

  $("files").replaceChildren(
    ...drop.files.map((f) =>
      h(
        "li",
        { className: "file" },
        h("div", { className: "name", title: f.name }, f.name),
        h("div", { className: "actions" }, h("a", { className: "button ghost", href: f.url, download: f.name }, "Download")),
        h("div", { className: "meta" }, formatBytes(f.size)),
      ),
    ),
  );

  // Browsers throttle rapid multi-downloads; spacing them out avoids most "blocked" prompts.
  $("all").addEventListener("click", async () => {
    for (const a of document.querySelectorAll("#files a")) {
      a.click();
      await new Promise((r) => setTimeout(r, 800));
    }
  });
  $("all").classList.toggle("hidden", count < 2);

  const tick = () => {
    const left = drop.expiresAt - Date.now();
    if (left <= 0) return location.reload();
    $("countdown").textContent = `Gone in ${formatDuration(left)}. Grab it before it vanishes.`;
  };
  tick();
  setInterval(tick, 1000);
  show("ready");
}

// ─── Gone ───────────────────────────────────────────────────────────────────

function gone(res) {
  const from = senderName ? ` from ${senderName}` : "";
  let title = "Gayab.";
  let text = `These files${from} expired. Ask them to send it again.`;
  if (!res) {
    title = "Couldn't reach Coolie";
    text = "Check your connection and refresh.";
  } else if (res.status === 404 && wasUploading) {
    title = "Not coming after all";
    text = `${senderName || "The sender"} didn't finish sending these. Ask them to try again.`;
  } else if (res.status === 404) {
    title = "Nothing here yet";
    text = "The link may be wrong, or these files haven't been sent yet.";
  }
  // Only an expired drop gets the departing train; otherwise the platform is just quiet.
  $("gone-train").classList.toggle("hidden", res?.status !== 410);
  $("gone-title").textContent = title;
  $("gone-text").textContent = text;
  document.title = `${title} · Coolie`;
  show("gone");
}
