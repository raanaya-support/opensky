const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { shrink, encodePng } = require("../app/headless/gdi");
const { createScreen } = require("../app/headless/capture");

// 2×2 BGRA: red, green / blue, white.
const pixels = Buffer.from([
  0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 255, 255,
]);

test("encodePng writes a valid RGB PNG with the right pixels", () => {
  const png = encodePng(pixels, 2, 2);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 2);
  const idatAt = png.indexOf("IDAT");
  const length = png.readUInt32BE(idatAt - 4);
  const raw = zlib.inflateSync(png.subarray(idatAt + 4, idatAt + 4 + length));
  assert.deepEqual(
    [...raw],
    [0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255],
  );
  // Same pixels, same bytes: the target check compares crops exactly.
  assert.deepEqual(encodePng(pixels, 2, 2), png);
});

test("shrink averages blocks", () => {
  const one = shrink(pixels, 2, 2, 1, 1);
  assert.deepEqual([...one], [128, 128, 128, 255]);
  assert.equal(shrink(pixels, 2, 2, 2, 2), pixels);
});

test("Windows frames and crops use the in-process grab", async () => {
  const grabs = [];
  const native = {
    bounds: () => ({ x: 0, y: 0, width: 2000, height: 1000 }),
    cursor: () => ({ x: 0, y: 0 }),
    grab: (x, y, w, h) => {
      grabs.push([x, y, w, h]);
      return Buffer.alloc(w * h * 4, 200);
    },
  };
  const exec = async () => {
    throw Error("PowerShell should not run");
  };
  const screen = createScreen({ platform: "win32", native, exec });
  const frame = await screen.frame();
  assert.match(frame, /^data:image\/png;base64,/);
  const png = Buffer.from(frame.split(",")[1], "base64");
  assert.equal(png.readUInt32BE(16), 1440);
  assert.equal(png.readUInt32BE(20), 720);
  await screen.crop({ x: 990, y: 500, w: 100, h: 100 });
  assert.deepEqual(grabs, [
    [0, 0, 2000, 1000],
    [1980, 500, 20, 100],
  ]);
});
