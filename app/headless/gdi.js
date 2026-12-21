// Windows screen capture in process, with GDI (BitBlt + GetDIBits), and a
// small PNG encoder. The CLI used to run a PowerShell script for every frame
// and crop; security software can block such scripts, and starting PowerShell
// costs about a second each time. Pixels are physical, like the rest of the
// headless Windows path (see user32() in capture.js).
const zlib = require("node:zlib");

const SRCCOPY = 0x00cc0020;
const CAPTUREBLT = 0x40000000;

function gdi(ffi = require("koffi")) {
  const user = ffi.load("user32.dll");
  const g = ffi.load("gdi32.dll");
  const getDC = user.func("intptr_t GetDC(intptr_t)");
  const releaseDC = user.func("int ReleaseDC(intptr_t, intptr_t)");
  const compatibleDC = g.func("intptr_t CreateCompatibleDC(intptr_t)");
  const compatibleBitmap = g.func(
    "intptr_t CreateCompatibleBitmap(intptr_t, int, int)",
  );
  const select = g.func("intptr_t SelectObject(intptr_t, intptr_t)");
  const bitBlt = g.func(
    "int BitBlt(intptr_t, int, int, int, int, intptr_t, int, int, uint32_t)",
  );
  const getBits = g.func(
    "int GetDIBits(intptr_t, intptr_t, uint32_t, uint32_t, _Out_ uint8_t *, _Inout_ uint8_t *, uint32_t)",
  );
  const deleteObject = g.func("int DeleteObject(intptr_t)");
  const deleteDC = g.func("int DeleteDC(intptr_t)");

  // BGRA pixels of a screen rectangle, top row first.
  return function grab(x, y, width, height) {
    const screen = getDC(0);
    if (!screen) throw Error("Windows blocked screen capture.");
    const memory = compatibleDC(screen);
    const bitmap = compatibleBitmap(screen, width, height);
    const old = select(memory, bitmap);
    try {
      // Fails while the secure desktop (a UAC prompt or the lock screen) is up.
      const copied = bitBlt(
        memory,
        0,
        0,
        width,
        height,
        screen,
        x,
        y,
        SRCCOPY | CAPTUREBLT,
      );
      if (!copied) throw Error("Windows blocked screen capture.");
      const info = Buffer.alloc(44);
      info.writeUInt32LE(40, 0); // biSize
      info.writeInt32LE(width, 4);
      info.writeInt32LE(-height, 8); // top-down
      info.writeUInt16LE(1, 12); // planes
      info.writeUInt16LE(32, 14); // bits per pixel
      const pixels = Buffer.alloc(width * height * 4);
      select(memory, old);
      if (getBits(memory, bitmap, 0, height, pixels, info, 0) !== height)
        throw Error("Windows could not read the screen image.");
      return pixels;
    } finally {
      deleteObject(bitmap);
      deleteDC(memory);
      releaseDC(0, screen);
    }
  };
}

// Area-average a BGRA image down to width × height.
function shrink(pixels, w, h, width, height) {
  if (width === w && height === h) return pixels;
  const out = Buffer.alloc(width * height * 4);
  const sx = w / width,
    sy = h / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy),
      y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx),
        x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let b = 0,
        g = 0,
        r = 0,
        n = 0;
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * w + xx) * 4;
          b += pixels[i];
          g += pixels[i + 1];
          r += pixels[i + 2];
          n++;
        }
      const o = (y * width + x) * 4;
      out[o] = Math.round(b / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(r / n);
      out[o + 3] = 255;
    }
  }
  return out;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

// An RGB PNG from BGRA pixels. Same pixels give the same bytes, which the
// target check relies on when it compares crops.
function encodePng(pixels, width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0, o = 0; y < height; y++) {
    raw[o++] = 0; // no filter
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      raw[o++] = pixels[i + 2];
      raw[o++] = pixels[i + 1];
      raw[o++] = pixels[i];
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

module.exports = { gdi, shrink, encodePng };
