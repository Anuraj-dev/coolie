// End-to-end check against a local `wrangler dev --test-scheduled`.
//   node scripts/smoke.mjs init    → writes .dev.vars with a throwaway Discord signing key
//   node scripts/smoke.mjs [base]  → runs the flow (default base http://localhost:8787)
// The Worker talks to a fake Discord REST API that this script serves on port 8788.
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import assert from "node:assert/strict";

const FAKE_DISCORD_PORT = 8788;

if (process.argv[2] === "init") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
  const priv = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  writeFileSync(
    ".dev.vars",
    `DISCORD_APPLICATION_ID=local\nDISCORD_PUBLIC_KEY=${pub}\nDISCORD_BOT_TOKEN=local\nSMOKE_PRIVATE_KEY=${priv}\n` +
      `DISCORD_API_BASE=http://localhost:${FAKE_DISCORD_PORT}\n`,
  );
  console.log("wrote .dev.vars");
  process.exit(0);
}

const base = process.argv[2] ?? "http://localhost:8787";
const vars = Object.fromEntries(
  readFileSync(".dev.vars", "utf8").split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)),
);
const key = createPrivateKey({ key: Buffer.from(vars.SMOKE_PRIVATE_KEY, "base64"), format: "der", type: "pkcs8" });

async function discord(payload, { badSignature = false } = {}) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  let sig = sign(null, Buffer.from(ts + body), key).toString("hex");
  if (badSignature) sig = sig.replace(/^./, (c) => (c === "0" ? "1" : "0"));
  return fetch(`${base}/interactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature-ed25519": sig, "x-signature-timestamp": ts },
    body,
  });
}

// ─── Fake Discord ───────────────────────────────────────────────────────────
// u3 has DMs closed; u6's DM hits a Discord outage; role r1 holds u4 and a bot. Every request is logged for assertions.
const calls = [];
let nextMessage = 1;
const fake = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  calls.push({ method: req.method, path: req.url, body });
  const reply = (status, json) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  };
  if (req.method === "POST" && req.url === "/users/@me/channels") return reply(200, { id: `dm-${body.recipient_id}` });
  if (req.method === "POST" && req.url === "/channels/dm-u3/messages")
    return reply(403, { code: 50007, message: "Cannot send messages to this user" });
  if (req.method === "POST" && req.url === "/channels/dm-u6/messages") return reply(500, { message: "outage" });
  if (req.method === "POST" && /^\/channels\/[\w-]+\/messages$/.test(req.url)) return reply(200, { id: `m${nextMessage++}` });
  if (req.method === "GET" && req.url.startsWith("/guilds/g1/members"))
    return reply(200, [
      { nick: "Four", roles: ["r1"], user: { id: "u4", username: "four" } },
      { roles: ["r1"], user: { id: "b1", username: "somebot", bot: true } },
      { roles: [], user: { id: "u5", username: "five" } },
    ]);
  reply(200, {});
});
await new Promise((r) => fake.listen(FAKE_DISCORD_PORT, r));
const sent = (pattern, method = "POST") => calls.filter((c) => c.method === method && pattern.test(c.path));
const until = async (what, check) => {
  for (let i = 0; i < 50; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const step = (name) => console.log(`✓ ${name}`);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

// 1. Discord handshake
assert.equal((await discord({ type: 1 }, { badSignature: true })).status, 401);
assert.deepEqual(await (await discord({ type: 1 })).json(), { type: 1 });
step("PING verified; bad signature → 401");

// 2. /coolie
const raja = { nick: "Raja", user: { id: "u1", username: "raja" } };
const cmd = await (
  await discord({
    type: 2,
    token: "itok1",
    guild_id: "g1",
    channel_id: "c1",
    member: raja,
    data: { name: "coolie", options: [{ name: "expires", value: 1 }] },
  })
).json();
assert.equal(cmd.data.flags, 64, "reply is ephemeral");
const [pickerRow, buttonRow] = cmd.data.components;
assert.equal(pickerRow.components[0].type, 7, "people-or-roles picker");
assert.equal(buttonRow.components[0].custom_id, `mode:${pickerRow.components[0].custom_id.slice(3)}`, "mode switch");
const link = new URL(buttonRow.components[1].url);
const dropId = link.pathname.split("/")[2];
const token = link.hash.slice(1);
assert.ok(dropId && token.length === 32);
step(`/coolie → private picker + link for drop ${dropId}`);

// 3. Pick u2, u3 (DMs closed), u6 (outage), role r1 (u4 + a bot) and @everyone (g1), which must be refused.
const pick = (member) =>
  discord({
    type: 3,
    token: "itok2",
    guild_id: "g1",
    channel_id: "c1",
    member,
    message: { components: cmd.data.components },
    data: {
      custom_id: pickerRow.components[0].custom_id,
      values: ["u2", "u3", "u6", "r1", "g1"],
      resolved: {
        users: {
          u2: { id: "u2", username: "snehit" },
          u3: { id: "u3", username: "closed" },
          u6: { id: "u6", username: "six_" },
        },
        members: { u2: { nick: "Snehit" } },
        roles: { r1: { id: "r1", name: "squad" }, g1: { id: "g1", name: "@everyone" } },
      },
    },
  });
assert.equal((await (await pick({ user: { id: "u9", username: "stranger" } })).json()).data.flags, 64, "stranger refused");
assert.equal((await (await pick(raja)).json()).type, 6, "deferred update");
const reply = await until("picker reply edit", () => sent(/^\/webhooks\/local\/itok2\/messages\/@original$/, "PATCH")[0]);
assert.match(reply.body.content, /Delivering to 4 DMs:\*\* Snehit, closed, six\\_, Four/, "names escaped");
assert.deepEqual(reply.body.allowed_mentions, { parse: [] });
assert.match(reply.body.content, /@everyone is off-limits/);
assert.equal(reply.body.components[1].components[1].url, link.href, "upload link survives the re-render");
step("picker: roles expanded, bots and @everyone skipped, stranger refused");

const api = (method, path, body, headers = { "x-coolie-token": token }) =>
  fetch(`${base}/api/drops/${dropId}${path}`, {
    method,
    headers: { ...headers, ...(body && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}) },
    body: body instanceof Uint8Array ? body : body && JSON.stringify(body),
  });

const info = await (await api("GET", "")).json();
assert.equal(info.status, "open");
assert.equal(info.ttlHours, 1);
assert.equal((await api("POST", "/files", { name: "x", size: 1 }, {})).status, 403);
assert.equal((await api("GET", "", undefined, { "x-coolie-token": "wrong" })).status, 403, "wrong token is refused");
assert.equal((await fetch(`${base}/api/drops/${dropId}`)).status, 404, "not visible before posting");
step("sender sees open drop; strangers can't upload or peek");

// 4. Upload a 40 MB file in 3 parts (16 + 16 + 8 MiB)
const data = randomBytes(40 * 1024 * 1024);
const created = await (await api("POST", "/files", { name: "clip ✨.mp4", size: data.length, type: "video/mp4" })).json();
const parts = [];
for (let i = 0; i * created.partSize < data.length; i++) {
  const chunk = data.subarray(i * created.partSize, (i + 1) * created.partSize);
  const res = await api("PUT", `/files/${created.fileId}/parts/${i + 1}`, new Uint8Array(chunk));
  assert.equal(res.status, 200, await res.clone().text());
  parts.push(await res.json());
}
assert.equal(parts.length, 3);
assert.equal((await api("POST", `/files/${created.fileId}/complete`, { parts })).status, 200);
step("40 MB uploaded in 3 parts");

// The first file set Coolie off: DMs to u2 and u4, and one channel message pinging u3.
await until("deliveries", () => sent(/^\/channels\/c1\/messages$/).length);
const dms = sent(/^\/channels\/dm-[\w-]+\/messages$/).map((c) => c.path.split("/")[2]);
assert.deepEqual(dms.sort(), ["dm-u2", "dm-u3", "dm-u4", "dm-u6"]);
const channelPost = sent(/^\/channels\/c1\/messages$/)[0].body;
assert.deepEqual(channelPost.allowed_mentions, { parse: [], users: ["u3"], roles: [] }, "only closed DMs fall back; the outage doesn't");
assert.equal(channelPost.embeds[0].color, 0xffd23f, "posted while uploading");
assert.equal(channelPost.components[0].components[0].disabled, true, "download button waits");
const report = await until("sender report", () =>
  sent(/^\/webhooks\/local\/itok2\/messages\/@original$/, "PATCH").find((c) => /on the way/.test(c.body.content)),
);
assert.deepEqual(
  report.body.components.flatMap((r) => r.components.map((c) => c.url)),
  [link.href],
  "picker and mode switch gone once delivery starts; only the upload link stays",
);
const edits = sent(/^\/channels\/[\w-]+\/messages\/m\d+$/, "PATCH");
assert.ok(edits.some((c) => /100%/.test(c.body.embeds[0].description)), "live progress reached 100%");
const watching = await fetch(`${base}/api/drops/${dropId}`);
assert.equal(watching.status, 202);
assert.equal((await watching.json()).status, "uploading");
step("delivered at first upload: 2 DMs, channel ping only for closed DMs; live progress edits");

// Touching the stale picker updates the reply in place instead of posting another message.
const stale = await (
  await discord({
    type: 3,
    token: "itok7",
    guild_id: "g1",
    channel_id: "c1",
    member: raja,
    message: { components: cmd.data.components },
    data: { custom_id: pickerRow.components[0].custom_id, values: ["u2"], resolved: { users: { u2: { id: "u2", username: "snehit" } } } },
  })
).json();
assert.equal(stale.type, 7, "update in place");
assert.match(stale.data.content, /on the way/);
assert.ok(!stale.data.components.some((r) => r.components.some((c) => c.type === 7)), "no picker left");
step("stale picker → reply updates in place to the delivery report");

// A second file that gets removed must not block posting.
const dropped = await (await api("POST", "/files", { name: "oops.txt", size: 10 })).json();
assert.equal((await api("DELETE", `/files/${dropped.fileId}`)).status, 200);
assert.equal((await api("POST", "/files", { name: "huge", size: 5 * 1024 ** 3 })).status, 413);
step("removed file released; oversize rejected");

// 5. Finish
const before = calls.length;
const fin = await (await api("POST", "/finish")).json();
assert.equal(fin.posted, true);
assert.deepEqual(
  fin.recipients.map((r) => `${r.name}:${r.via}`),
  ["Snehit:dm", "closed:channel", "six_:failed", "Four:dm"],
);
assert.equal((await api("POST", "/finish")).status, 409, "double finish blocked");
const readyEdits = calls.slice(before).filter((c) => c.method === "PATCH" && c.body?.embeds?.[0]?.color === 0x1f8a4c);
assert.equal(readyEdits.length, 3, "all three messages flipped to ready");
const summary = await until("sender summary", () =>
  sent(/^\/webhooks\/local\/itok7\/messages\/@original$/, "PATCH").find((c) => /Delivered/.test(c.body.content)),
);
assert.deepEqual(
  summary.body.components.flatMap((r) => r.components.map((c) => c.label)),
  ["Download"],
  "the finished reply has nothing left to pick",
);
step("finish → every message shows Download; sender's reply collapses to a summary");

// 5b. Channel mode: switch after picking, tag people and roles in one post, no DMs.
const cmd2 = await (
  await discord({ type: 2, token: "itok3", guild_id: "g1", channel_id: "c1", member: raja, data: { name: "coolie" } })
).json();
const link2 = new URL(cmd2.data.components[1].components[1].url);
const drop2 = link2.pathname.split("/")[2];
const component = (token, custom_id, extra = {}, member = raja, app_permissions) =>
  discord({ type: 3, token, guild_id: "g1", channel_id: "c1", member, app_permissions, message: { components: cmd2.data.components }, data: { custom_id, ...extra } });
const roles = {
  r1: { id: "r1", name: "squad", mentionable: true },
  r2: { id: "r2", name: "mods", mentionable: false },
  g1: { id: "g1", name: "@everyone", mentionable: false },
};
const picked = { values: ["u2", "r1", "r2", "g1"], resolved: { users: { u2: { id: "u2", username: "snehit" } }, members: { u2: { nick: "Snehit" } }, roles } };
const edited = (token) => until(`reply ${token}`, () => sent(new RegExp(`^/webhooks/local/${token}/messages/@original$`), "PATCH")[0]);

await component("itok4", `to:${drop2}`, picked);
assert.match((await edited("itok4")).body.content, /Delivering to 2 DMs:\*\* Snehit, Four/);
assert.equal((await (await component("itok5", `mode:${drop2}`)).json()).type, 6);
const switched = (await edited("itok5")).body;
assert.match(switched.content, /Posting here, tagging:\*\* @squad, Snehit/, "same picks, now tagged; members not expanded");
assert.match(switched.content, /Can't tag @mods/);
assert.match(switched.content, /Can't tag @everyone/);
assert.equal(switched.components[1].components[0].label, "Send to DMs instead");
assert.equal(switched.components[0].components[0].default_values.length, 4, "picker keeps the selection");
const mentionAll = String(1 << 17);
await component("itok6", `to:${drop2}`, picked, { ...raja, permissions: mentionAll }, mentionAll);
assert.match((await edited("itok6")).body.content, /tagging:\*\* @squad, @mods, @everyone, Snehit/, "sender and bot may mention all");
step("channel mode: switch keeps picks; unmentionable roles need permission from sender and bot");

const api2 = (method, path, body) =>
  fetch(`${base}/api/drops/${drop2}${path}`, {
    method,
    headers: { "x-coolie-token": link2.hash.slice(1), ...(body && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}) },
    body: body instanceof Uint8Array ? body : body && JSON.stringify(body),
  });
const dmsBefore = sent(/^\/channels\/dm-[\w-]+\/messages$/).length;
const channelBefore = sent(/^\/channels\/c1\/messages$/).length;
const small = await (await api2("POST", "/files", { name: "note.txt", size: 5 })).json();
const part = await (await api2("PUT", `/files/${small.fileId}/parts/1`, new Uint8Array(Buffer.from("hello")))).json();
assert.equal((await api2("POST", `/files/${small.fileId}/complete`, { parts: [part] })).status, 200);
const fin2 = await (await api2("POST", "/finish")).json();
assert.equal(fin2.mode, "channel");
const tagPost = sent(/^\/channels\/c1\/messages$/)[channelBefore].body;
assert.equal(tagPost.content, "@everyone <@&r1> <@&r2> <@u2>");
assert.deepEqual(tagPost.allowed_mentions, { parse: ["everyone"], users: ["u2"], roles: ["r1", "r2"] });
assert.equal(sent(/^\/channels\/dm-[\w-]+\/messages$/).length, dmsBefore, "channel mode sends no DMs");
const summary2 = await until("channel summary", () =>
  sent(/^\/webhooks\/local\/itok6\/messages\/@original$/, "PATCH").find((c) => /Delivered/.test(c.body.content)),
);
assert.match(summary2.body.content, /Posted here, tagging @squad, @mods, @everyone, Snehit/);
step("channel mode: one post tags roles and people; no DMs; sender gets the summary");

// 6. Download
const pub = await (await fetch(`${base}/api/drops/${dropId}`)).json();
assert.equal(pub.files.length, 1);
// wrangler dev reports the route's hostname as the origin; fetch through the local server instead.
const file = { ...pub.files[0], url: base + new URL(pub.files[0].url).pathname };
const full = await fetch(file.url);
assert.equal(full.status, 200);
assert.match(full.headers.get("content-disposition"), /filename\*=UTF-8''clip%20%E2%9C%A8\.mp4/);
assert.equal(sha(Buffer.from(await full.arrayBuffer())), sha(data));
const ranged = await fetch(file.url, { headers: { range: "bytes=20000000-20000099" } });
assert.equal(ranged.status, 206);
assert.equal(ranged.headers.get("content-range"), `bytes 20000000-20000099/${data.length}`);
assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), data.subarray(20000000, 20000100));
const tail = await fetch(file.url, { headers: { range: "bytes=-10" } });
assert.deepEqual(Buffer.from(await tail.arrayBuffer()), data.subarray(-10));
const open = await fetch(file.url, { headers: { range: `bytes=${data.length - 5}-` } });
assert.equal(open.headers.get("content-range"), `bytes ${data.length - 5}-${data.length - 1}/${data.length}`);
assert.deepEqual(Buffer.from(await open.arrayBuffer()), data.subarray(-5));
assert.equal((await fetch(file.url, { headers: { range: `bytes=${data.length + 10}-` } })).status, 416);
step("download matches byte-for-byte; Range, open and suffix ranges work; past-end → 416");

for (const page of [`/s/${dropId}`, `/d/${dropId}`, "/"]) {
  const res = await fetch(base + page);
  assert.equal(res.status, 200, page);
  assert.match(await res.text(), /<title>/);
}
step("pages serve");

// 7. Expiry: backdate, confirm the link dies, run the cron, confirm storage is gone.
const d1 = (sql) =>
  execFileSync("npx", ["wrangler", "d1", "execute", "jugaad", "--local", "--json", "--command", sql], {
    encoding: "utf8",
  });
d1(`UPDATE drops SET expires_at = ${Date.now() - 1000} WHERE id = '${dropId}'`);
assert.equal((await fetch(file.url)).status, 410);
assert.equal((await fetch(`${base}/api/drops/${dropId}`)).status, 410);
await fetch(`${base}/cdn-cgi/handler/scheduled`);
const row = JSON.parse(d1(`SELECT status FROM drops WHERE id = '${dropId}'`))[0].results[0];
assert.equal(row.status, "expired");
assert.ok(calls.some((c) => c.method === "PATCH" && /Gayab/.test(c.body?.embeds?.[0]?.description ?? "")));
step("expired → 410; cron marked drop expired and edited the messages");

fake.close();
console.log("\nAll good.");
