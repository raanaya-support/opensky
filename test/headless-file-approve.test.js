const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileApprover } = require("../app/headless/approve");
const { createScreen } = require("../app/headless/capture");

const steps = [
  { action: "click", x: 500, y: 250 },
  { action: "type", text: "hello" },
];

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-approvals-"));
  let n = 0;
  const approve = fileApprover({ dir, interval: 10, id: () => "r" + ++n });
  const answer = (id, body) =>
    fs.writeFileSync(path.join(dir, "answers", id + ".json"), body);
  const request = (id) =>
    JSON.parse(fs.readFileSync(path.join(dir, "pending", id + ".json")));
  const waitFor = async (id) => {
    while (!fs.existsSync(path.join(dir, "pending", id + ".json")))
      await new Promise((r) => setTimeout(r, 5));
  };
  return { dir, approve, answer, request, waitFor };
}

test("a file approval writes the batch and waits for an allow", async () => {
  const { dir, approve, answer, request, waitFor } = setup();
  assert.equal(approve.inPlace, true);
  const result = approve(steps);
  await waitFor("r1");
  const r = request("r1");
  assert.equal(r.engine, "opensky");
  assert.deepEqual(
    r.steps.map((s) => s.action),
    ["click", "type"],
  );
  assert.match(r.why, /click at 50% across, 25% down; type "hello"/);
  answer("r1", JSON.stringify({ allow: true }));
  await result;
  fs.rmSync(dir, { recursive: true });
});

test("a refusal, a BOM and a half-written answer are handled", async () => {
  const { dir, approve, answer, waitFor } = setup();
  const result = approve(steps);
  await waitFor("r1");
  answer("r1", "{\"allow\":");
  await new Promise((r) => setTimeout(r, 30));
  answer("r1", "\uFEFF" + JSON.stringify({ allow: false, note: "not now" }));
  await assert.rejects(result, /Action cancelled · not now/);
  fs.rmSync(dir, { recursive: true });
});

test("no answer in time refuses, and a cancel stops the wait", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-approvals-"));
  const late = fileApprover({ dir, timeout: 30, interval: 5 });
  await assert.rejects(late(steps), /No answer in time/);
  const controller = new AbortController();
  const waiting = fileApprover({ dir, interval: 5 })(steps, controller.signal);
  controller.abort();
  await assert.rejects(waiting, /Cancelled/);
  fs.rmSync(dir, { recursive: true });
});

test("Windows capture reports the focused window", async () => {
  const native = {
    bounds: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    cursor: () => ({ x: 1, y: 2 }),
    focus: () => "4196430",
  };
  const exec = async () => "";
  const screen = createScreen({ platform: "win32", native, exec });
  assert.equal(await screen.focus(), "4196430");
  const old = createScreen({ platform: "win32", native: {}, exec });
  assert.equal(await old.focus(), null);
});
