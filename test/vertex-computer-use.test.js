const test = require("node:test");
const assert = require("node:assert/strict");
const {
  VertexComputerUse,
  stepsFor,
  EXCLUDED,
} = require("../app/vertex-computer-use");

test("Gemini's desktop functions map onto Opensky steps", () => {
  assert.deepEqual(stepsFor("click", { x: 999, y: 0 }), [
    { effect: "none", action: "click", x: 1000, y: 0 },
  ]);
  assert.deepEqual(
    stepsFor("type", { text: "hi", press_enter: true }).map((s) => s.action),
    ["type", "press"],
  );
  assert.equal(
    stepsFor("hotkey", { keys: ["Control", "Shift", "N"] })[0].text,
    "ctrl+shift+n",
  );
  assert.equal(stepsFor("press_key", { key: "Return" })[0].text, "enter");
  const scroll = stepsFor("scroll", { x: 500, y: 500, direction: "up" });
  assert.deepEqual(
    scroll.map((s) => s.action),
    ["move", "scroll"],
  );
  assert.equal(scroll[1].dy, -300);
  assert.throws(() => stepsFor("open_app", { name: "notepad" }), /not supported/);
  assert.throws(() => stepsFor("scroll", { direction: "left" }), /up and down/);
  assert.throws(() => stepsFor("drag_and_drop", {}), /not supported/);
  assert.ok(EXCLUDED.includes("drag_and_drop"));
});

const shot = "data:image/png;base64,QUJD";
function reply(parts) {
  return Response.json({ candidates: [{ content: { role: "model", parts } }] });
}
function client(replies, extra = {}) {
  const sent = [],
    acts = [],
    done = [],
    errors = [];
  const c = new VertexComputerUse(
    "token",
    {
      project: "my-project",
      model: "gemini-3.5-flash",
      frame: async () => shot,
      act: async (steps) => {
        acts.push(steps);
        return "Executed";
      },
      done: (t) => done.push(t),
      error: (m) => errors.push(m),
      ...extra,
    },
    async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body), init });
      return replies.shift()();
    },
  );
  return { c, sent, acts, done, errors };
}

test("a computer-use turn acts, returns a screenshot and keeps signatures", async () => {
  const call = {
    functionCall: { name: "click", args: { x: 100, y: 200, intent: "go" } },
    thoughtSignature: "sig-1",
  };
  const { c, sent, acts, done, errors } = client([
    () => reply([call]),
    () => reply([{ text: "Saved F:\\work\\a.txt." }]),
  ]);
  await c.ask("Do it");
  assert.deepEqual(errors, []);
  assert.deepEqual(done, ["Saved F:\\work\\a.txt."]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0][0].action, "click");
  assert.match(
    sent[0].url,
    /\/v1\/projects\/my-project\/locations\/global\/publishers\/google\/models\/gemini-3\.5-flash:generateContent$/,
  );
  assert.equal(sent[0].init.headers.Authorization, "Bearer token");
  const tools = sent[0].body.tools;
  assert.equal(tools[0].computerUse.environment, "ENVIRONMENT_DESKTOP");
  // No custom functions: Vertex rejects mixing them with computer use.
  assert.equal(tools.length, 1);
  // The playbook tells the model to wait for the password manager, never to type secrets.
  const playbook = sent[0].body.systemInstruction.parts[0].text;
  assert.match(playbook, /never type a password or a verification code yourself/);
  assert.match(playbook, /needs login: /);
  const second = sent[1].body.contents;
  assert.equal(second[1].role, "model");
  assert.equal(second[1].parts[0].thoughtSignature, "sig-1");
  const fr = second[2].parts[0].functionResponse;
  assert.equal(fr.name, "click");
  assert.equal(fr.response.result, "Executed");
  assert.deepEqual(fr.parts[0].inlineData, {
    mimeType: "image/png",
    data: "QUJD",
  });
});

test("a step Gemini flags is confirmed first, or the request stops", async () => {
  const flagged = () =>
    reply([
      {
        functionCall: {
          name: "click",
          args: {
            x: 1,
            y: 1,
            safety_decision: {
              decision: "require_confirmation",
              explanation: "Sends a message",
            },
          },
        },
      },
    ]);
  const asked = [];
  const yes = client([flagged, () => reply([{ text: "Sent." }])], {
    confirm: async (why) => asked.push(why) && true,
  });
  await yes.c.ask("Send it");
  assert.deepEqual(asked, ["Sends a message"]);
  assert.equal(
    yes.sent[1].body.contents[2].parts[0].functionResponse.response
      .safety_acknowledgement,
    "true",
  );
  assert.deepEqual(yes.done, ["Sent."]);

  const no = client([flagged], { confirm: async () => false });
  await no.c.ask("Send it");
  assert.deepEqual(no.acts, []);
  assert.match(no.errors[0], /Not confirmed: Sends a message/);
  const none = client([flagged]);
  await none.c.ask("Send it");
  assert.deepEqual(none.acts, []);
});

test("unsupported calls go back to the model; other failures stop", async () => {
  const { c, sent, acts, done } = client([
    () => reply([{ functionCall: { name: "drag_and_drop", args: {} } }]),
    () => reply([{ text: "Done another way." }]),
  ]);
  await c.ask("Move it");
  assert.deepEqual(acts, []);
  assert.match(
    sent[1].body.contents[2].parts[0].functionResponse.response.error,
    /not supported/,
  );
  assert.deepEqual(done, ["Done another way."]);

  const failing = client(
    [() => reply([{ functionCall: { name: "click", args: { x: 1, y: 1 } } }])],
    {
      act: async () => {
        throw Error("Paused · You took control");
      },
    },
  );
  await failing.c.ask("Click");
  assert.deepEqual(failing.errors, ["Paused · You took control"]);
});

test("missing project, HTTP errors and the step limit report clearly", async () => {
  const noProject = client([]);
  noProject.c.project = "";
  await noProject.c.ask("x");
  assert.match(noProject.errors[0], /OPENSKY_VERTEX_PROJECT/);
  const denied = client([() => new Response("{}", { status: 403 })]);
  await denied.c.ask("x");
  assert.match(denied.errors[0], /refused/);
  const loop = client(
    [1, 2].map(
      () => () => reply([{ functionCall: { name: "wait", args: {} } }]),
    ),
    { maxRounds: 2 },
  );
  await loop.c.ask("x");
  assert.deepEqual(loop.errors, ["Paused after 2 steps."]);
});
