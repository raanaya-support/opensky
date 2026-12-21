// The desktop reviews guarded steps in its own window. Headless, the only
// channel the model and a pipe can't answer is the controlling terminal, so
// approval is read from /dev/tty and never from stdin. Each prompt shows a new
// code, so keys typed before it appeared, including by the model, don't count.
const fs = require("node:fs");
const tty = require("node:tty");
const { randomInt } = require("node:crypto");
const { createInterface } = require("node:readline");

function openTerminal(file = "/dev/tty") {
  let fd;
  try {
    fd = fs.openSync(file, "r+");
  } catch {
    return null;
  }
  if (!tty.isatty(fd)) {
    fs.closeSync(fd);
    return null;
  }
  return {
    input: new tty.ReadStream(fd),
    write: (text) => fs.writeSync(fd, text),
  };
}

// Escape control and format characters so model text can't move the cursor,
// clear a line or reorder what the terminal shows. Newlines and tabs stay.
const escapeCodeUnit = (u) =>
  "\\u" + u.charCodeAt(0).toString(16).padStart(4, "0");
const printable = (text) =>
  String(text).replace(/(?![\n\t])\p{C}/gu, (c) =>
    c.length === 1
      ? escapeCodeUnit(c)
      : escapeCodeUnit(c[0]) + escapeCodeUnit(c[1]),
  );
// Match the desktop approval's hidden characters. Keep the quoted text
// reversible, including a literal backslash followed by an escape.
const quote = (text) =>
  printable(JSON.stringify(text)).replace(
    /[\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0]/gu,
    escapeCodeUnit,
  );
const pointer = (a) => a === "move" || a.includes("click") || a === "scroll";

// Only the fields the runner uses for this action, already validated.
function describe({ action, x, y, dy, text }) {
  return [
    action.replaceAll("_", " "),
    pointer(action) && x != null && `at ${x / 10}% across, ${y / 10}% down`,
    action === "scroll" && `by ${dy}`,
    ["type", "press", "open", "label"].includes(action) && quote(text),
  ]
    .filter(Boolean)
    .join(" ");
}

function answer(lines, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(Error("Cancelled"));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    lines.once("line", resolve);
    lines.once("close", () => resolve(""));
  });
}

function terminalApprover({
  open = openTerminal,
  code = () => String(randomInt(1000, 10000)),
} = {}) {
  return async function approve(steps, signal) {
    // A cancelled batch must not show its prompt over the next request's.
    if (signal?.aborted) throw Error("Cancelled");
    const terminal = open();
    if (!terminal)
      throw Error(
        "Paused · Clicks and typing need approval in a terminal. Nothing was sent.",
      );
    const expected = code();
    const lines = createInterface({ input: terminal.input, terminal: false });
    try {
      terminal.write(
        "\nOpensky wants to:\n" +
          steps.map((s) => "  " + describe(s) + "\n").join("") +
          `Type ${expected} and press Enter to allow, anything else to refuse: `,
      );
      if ((await answer(lines, signal)).trim() !== expected)
        throw Error("Action cancelled");
    } finally {
      lines.close();
      terminal.input.destroy();
    }
  };
}

// Approval through files, for machines with no controlling terminal (Windows)
// or where another program or person approves. Each guarded batch is written
// to DIR/pending/ID.json and the CLI waits for DIR/answers/ID.json:
//   { "allow": true }  or  { "allow": false, "note": "why" }
// Nothing on screen takes focus, so the target stays in front (`inPlace`).
function fileApprover({
  dir,
  timeout = 10 * 60 * 1000,
  interval = 500,
  now = () => new Date(),
  id = () => `${Date.now().toString(36)}-${randomInt(1e6).toString(36)}`,
} = {}) {
  const path = require("node:path");
  const pending = path.join(dir, "pending");
  const answers = path.join(dir, "answers");
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(answers, { recursive: true });
  const approve = async function approve(steps, signal) {
    if (signal?.aborted) throw Error("Cancelled");
    const name = id();
    const described = steps.map(describe);
    const request = {
      id: name,
      created: now().toISOString(),
      engine: "opensky",
      why: "Opensky wants to: " + described.join("; "),
      steps: steps.map(({ action, x, y, dy, text }) => ({
        action,
        x,
        y,
        dy,
        text,
      })),
      described,
    };
    const file = path.join(pending, name + ".json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(request, null, 2));
    fs.renameSync(file + ".tmp", file);
    const answerFile = path.join(answers, name + ".json");
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (signal?.aborted) throw Error("Cancelled");
      let text = null;
      try {
        text = fs.readFileSync(answerFile, "utf8");
      } catch {}
      if (text != null) {
        let answer = {};
        try {
          answer = JSON.parse(text.replace(/^﻿/, ""));
        } catch {
          // Half-written: read again on the next turn.
          await new Promise((r) => setTimeout(r, interval));
          continue;
        }
        if (answer.allow === true) return;
        throw Error(
          "Action cancelled" +
            (answer.note ? " · " + printable(answer.note) : ""),
        );
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    throw Error("Action cancelled · No answer in time.");
  };
  approve.inPlace = true;
  return approve;
}

module.exports = {
  terminalApprover,
  fileApprover,
  openTerminal,
  describe,
  printable,
};
