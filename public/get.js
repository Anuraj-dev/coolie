import { $, h, show, formatBytes, formatDuration } from "/util.js";

const dropId = location.pathname.split("/")[2];

init();

async function init() {
  const res = await fetch(`/api/drops/${dropId}`).catch(() => null);
  const drop = res ? await res.json().catch(() => ({})) : {};
  if (!res || !res.ok || drop.status !== "ready") {
    if (drop.senderName) $("gone-text").textContent = `This jugaad from ${drop.senderName} expired. Ask them to send it again.`;
    else if (res?.status === 404) $("gone-text").textContent = "Nothing here. The link may be wrong or not posted yet.";
    return show("gone");
  }

  const total = drop.files.reduce((a, f) => a + f.size, 0);
  const count = drop.files.length;
  $("title").textContent = `${drop.senderName} sent ${count} file${count === 1 ? "" : "s"} · ${formatBytes(total)}`;
  document.title = `${drop.senderName}'s files · Jugaad`;

  $("files").append(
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
