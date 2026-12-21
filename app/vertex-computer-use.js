// Gemini's built-in computer-use tool on Vertex AI, for the desktop.
//
// The model sees a screenshot and calls predefined functions (click, type,
// hotkey, scroll…) on a 0–999 grid. Each call becomes Opensky steps and goes
// through act(), so the same review, target checks and input driver apply as
// for any other model. A call that Gemini marks "require_confirmation" is
// confirmed through confirm() first; without that callback it is refused.
//
// Request format: https://docs.cloud.google.com/gemini/platform/models/tools/computer-use
const { normalizeShortcut } = require("./commands");

const ENVIRONMENT = "ENVIRONMENT_DESKTOP";
// Predefined functions Opensky can't perform. Gemini won't call them.
const EXCLUDED = [
  "triple_click",
  "middle_click",
  "mouse_down",
  "mouse_up",
  "key_down",
  "key_up",
  "drag_and_drop",
];
const RECENT_SCREENSHOTS = 3;

// How Windows and the apps on it behave, so the model doesn't have to find
// out by trial. Kept short: it goes with every request.
const PLAYBOOK = `You operate a Windows 11 desktop through screenshots. Each image is the whole primary screen.

Opening apps: use the Run box. hotkey ["meta","r"], then type the command with press_enter: notepad, calc (Calculator), ms-settings:about (Settings > System > About), explorer F:\some\folder (File Explorer at that folder; use explorer F:\ if the folder doesn't exist yet). For other apps, hotkey ["meta","s"], type the app's name and press enter. The Windows key cannot be pressed alone.

Keys: use hotkey with names like ["ctrl","s"] or ["ctrl","shift","n"]. Single keys: enter, tab, escape, backspace, delete, up, down, left, right, home, end, pageup, pagedown, and letters, digits and f1–f12.

File Explorer: to go to a folder, click the address bar (or press ctrl+l), type the full path such as F:\\work and press enter. A new folder is ctrl+shift+n; type its name right away and press enter. If a folder already exists, just use it.

Saving: in Notepad, ctrl+s opens Save as for a new file. In Save as, click the "File name" box, select all with ctrl+a, type the full path such as F:\\work\\notes.txt and press enter. If asked to replace a file you created in this task, say yes.

Settings: run ms-settings:about to see the Windows edition and version directly (scroll down to "Windows specifications" if needed).

Calculator: run calc and type the expression, for example 1234*56, then press enter; read the result from the display.

Signing in to websites: never type a password or a verification code yourself, and never ask for one. A password manager fills sign-in pages in Chrome by itself: on a page that asks for an email, password or code, click once in the first empty box and then wait about 5 seconds (use wait) and look again. The page usually moves on by itself, possibly through several pages (email, then password, then a code). If after two waits the page still shows the same empty sign-in box, stop and answer "needs login: " followed by the site's address, instead of trying anything else.

Work step by step: after every action, look at the new screenshot and check it did what you expected before the next one. If something didn't work, try a different way instead of repeating it.

When the task is done, answer in text and cite what the screen showed as proof (for example the saved file name and its contents).`;

const grid = (v) => Math.max(0, Math.min(1000, (Number(v) * 1000) / 999));
const point = (a) => ({ x: grid(a.x), y: grid(a.y) });
const keyName = (k) => normalizeShortcut(String(k));

// Gemini's computer-use mode rejects a conversation that mixes its own
// functions with custom ones (400 INVALID_ARGUMENT from the second
// predefined call on), so there are no custom functions: apps open through
// the Run box, as the playbook explains.

// Gemini's call → Opensky steps. Throws for anything it can't map.
function stepsFor(name, a = {}) {
  const step = (s) => ({ effect: "none", ...s });
  switch (name) {
    case "click":
    case "double_click":
    case "right_click":
      return [step({ action: name, ...point(a) })];
    case "move":
      return [step({ action: "move", ...point(a) })];
    case "type": {
      const text = String(a.text ?? "");
      if (!text) throw Error("type needs text");
      const steps = [step({ action: "type", text })];
      if (a.press_enter) steps.push(step({ action: "press", text: "enter" }));
      return steps;
    }
    case "press_key":
      return [step({ action: "press", text: keyName(a.key) })];
    case "hotkey":
      return [
        step({
          action: "press",
          text: (a.keys || []).map(keyName).join("+"),
        }),
      ];
    case "scroll": {
      const size = Math.min(3000, Math.max(1, Number(a.magnitude_in_pixels ?? a.magnitude ?? 300)));
      const sign = { up: -1, down: 1 }[a.direction];
      if (!sign) throw Error("Only up and down scrolling is supported");
      return [
        step({ action: "move", ...point(a) }),
        step({ action: "scroll", dy: Math.round(sign * size) }),
      ];
    }
    case "wait":
      return [step({ action: "wait" })];
    default:
      throw Error(name + " is not supported here");
  }
}

function image(dataUrl) {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl || "");
  if (!match) throw Error("No screenshot.");
  return { inlineData: { mimeType: match[1], data: match[2] } };
}

class VertexComputerUse {
  static label = "Vertex AI";
  constructor(key, callbacks, request = fetch) {
    Object.assign(this, callbacks);
    this.key = key;
    this.request = request;
    this.closed = false;
  }
  endpoint() {
    const project = this.project;
    const location = this.location || "global";
    const host =
      location === "global"
        ? "aiplatform.googleapis.com"
        : `${location}-aiplatform.googleapis.com`;
    if (!project || !/^[a-z][a-z0-9-]{4,61}$/.test(project))
      throw Error("Set OPENSKY_VERTEX_PROJECT to your Google Cloud project.");
    return `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${encodeURIComponent(this.model)}:generateContent`;
  }
  interrupt() {
    this.controller?.abort();
  }
  close() {
    this.closed = true;
    this.interrupt();
  }
  fail(message) {
    if (this.closed) return;
    this.error(message);
  }
  async generate(contents, signal) {
    const res = await this.request(this.endpoint(), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      headers: {
        Authorization: "Bearer " + this.key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: PLAYBOOK + "\n" + (this.preferences || "") }] },
        contents,
        tools: [
          { computerUse: { environment: ENVIRONMENT, excludedPredefinedFunctions: EXCLUDED } },
        ],
        generationConfig: { candidateCount: 1 },
      }),
    });
    if (!res.ok) {
      const status = res.status;
      throw Error(
        {
          401: "Check your Vertex AI access token.",
          403: "Vertex AI refused the request. Check the project and its access.",
          429: "Vertex AI rate limit reached. Try again shortly.",
        }[status] || `Vertex AI returned ${status}. Check model availability.`,
      );
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw Error("Invalid response from Vertex AI.");
    }
    const content = body?.candidates?.[0]?.content;
    if (!content || !Array.isArray(content.parts))
      throw Error("No response from Vertex AI.");
    return content;
  }
  async ask(text) {
    const controller = (this.controller = new AbortController());
    const { signal } = controller;
    try {
      this.arm?.();
      this.status?.("Looking…");
      const contents = [
        { role: "user", parts: [{ text }, image(await this.frame())] },
      ];
      const rounds = this.maxRounds ?? 20;
      for (let i = 0; i < rounds; i++) {
        if (signal.aborted) return;
        this.status?.("Thinking…");
        const content = await this.generate(contents, signal);
        if (signal.aborted) return;
        // Sent back unchanged: Gemini 3 needs its thought signatures.
        contents.push({ ...content, role: "model" });
        const calls = content.parts.filter((p) => p.functionCall);
        if (!calls.length) {
          const answer = content.parts
            .filter((p) => typeof p.text === "string" && !p.thought)
            .map((p) => p.text)
            .join("")
            .trim();
          if (!answer) throw Error("No answer from this model.");
          return this.done(answer);
        }
        const responses = [];
        for (const { functionCall: call } of calls) {
          const args = call.args || {};
          const response = {};
          if (args.safety_decision?.decision === "require_confirmation") {
            const ok = this.confirm
              ? await this.confirm(args.safety_decision.explanation || call.name, call)
              : false;
            if (!ok) throw Error("Paused · Not confirmed: " + (args.safety_decision.explanation || call.name));
            response.safety_acknowledgement = "true";
          }
          if (call.name !== "take_screenshot") {
            try {
              const steps = stepsFor(call.name, args);
              const result = await this.act(steps);
              response.result = result || "Executed";
            } catch (e) {
              // Only problems the model can fix go back to it.
              if (/not supported|needs text|Unsupported|Nothing ran/.test(e.message)) response.error = e.message;
              else throw e;
            }
          }
          if (signal.aborted) return;
          // The id ties each answer to its call; Vertex rejects the next turn without it.
          responses.push({
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            response,
          });
        }
        this.arm?.();
        this.status?.("Looking…");
        const shot = image(await this.frame());
        // Keep screenshots only in the latest few turns.
        let kept = 0;
        for (let j = contents.length - 1; j >= 0; j--)
          for (const p of contents[j].parts)
            if (p.functionResponse?.parts?.length && ++kept > RECENT_SCREENSHOTS - 1) delete p.functionResponse.parts;
        contents.push({
          role: "user",
          parts: responses.map((r, k) => ({
            functionResponse: {
              ...r,
              ...(k === responses.length - 1 ? { parts: [shot] } : {}),
            },
          })),
        });
      }
      throw Error(`Paused after ${rounds} steps.`);
    } catch (e) {
      if (signal.aborted) return;
      this.fail(e?.name === "TimeoutError" ? "Vertex AI took too long to answer." : e.message);
    }
  }
}

module.exports = { VertexComputerUse, stepsFor, PLAYBOOK, EXCLUDED };
