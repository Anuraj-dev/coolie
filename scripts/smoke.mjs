// End-to-end check against a local `wrangler dev --test-scheduled`.
//   node scripts/smoke.mjs init    → writes .dev.vars with a throwaway Discord signing key
//   node scripts/smoke.mjs [base]  → runs the flow (default base http://localhost:8787)
// Posting to Discord fails locally (fake bot token), so the flow expects `posted: false`.
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

if (process.argv[2] === "init") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
  const priv = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  writeFileSync(
    ".dev.vars",
    `DISCORD_APPLICATION_ID=local\nDISCORD_PUBLIC_KEY=${pub}\nDISCORD_BOT_TOKEN=local\nSMOKE_PRIVATE_KEY=${priv}\n`,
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

const step = (name) => console.log(`✓ ${name}`);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

// 1. Discord handshake
assert.equal((await discord({ type: 1 }, { badSignature: true })).status, 401);
assert.deepEqual(await (await discord({ type: 1 })).json(), { type: 1 });
step("PING verified; bad signature → 401");

// 2. /jugaad
const cmd = await (
  await discord({
    type: 2,
    guild_id: "g1",
    channel_id: "c1",
    member: { nick: "Raja", user: { id: "u1", username: "raja" } },
    data: { name: "jugaad", options: [{ name: "expires", value: 1 }, { name: "to", value: "u2" }] },
  })
).json();
assert.equal(cmd.data.flags, 64, "reply is ephemeral");
const link = new URL(cmd.data.components[0].components[0].url);
const dropId = link.pathname.split("/")[2];
const token = link.hash.slice(1);
assert.ok(dropId && token.length === 32);
step(`/jugaad → private link for drop ${dropId}`);

const api = (method, path, body, headers = { "x-jugaad-token": token }) =>
  fetch(`${base}/api/drops/${dropId}${path}`, {
    method,
    headers: { ...headers, ...(body && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}) },
    body: body instanceof Uint8Array ? body : body && JSON.stringify(body),
  });

const info = await (await api("GET", "")).json();
assert.equal(info.status, "open");
assert.equal(info.ttlHours, 1);
assert.equal((await api("POST", "/files", { name: "x", size: 1 }, {})).status, 403);
assert.equal((await fetch(`${base}/api/drops/${dropId}`)).status, 404, "not visible before posting");
step("sender sees open drop; strangers can't upload or peek");

// 3. Upload a 40 MB file in 3 parts (16 + 16 + 8 MiB)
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

// A second file that gets removed must not block posting.
const dropped = await (await api("POST", "/files", { name: "oops.txt", size: 10 })).json();
assert.equal((await api("DELETE", `/files/${dropped.fileId}`)).status, 200);
assert.equal((await api("POST", "/files", { name: "huge", size: 5 * 1024 ** 3 })).status, 413);
step("removed file released; oversize rejected");

// 4. Post
const fin = await (await api("POST", "/finish")).json();
assert.equal(fin.posted, false, "fake bot token can't post");
assert.equal((await api("POST", "/finish")).status, 409, "double post blocked");
step("finish → download link (Discord post skipped locally)");

// 5. Download
const pub = await (await fetch(`${base}/api/drops/${dropId}`)).json();
assert.equal(pub.files.length, 1);
const file = pub.files[0];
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

// 6. Expiry: backdate, confirm the link dies, run the cron, confirm storage is gone.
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
step("expired → 410; cron marked drop expired");

console.log("\nAll good.");
