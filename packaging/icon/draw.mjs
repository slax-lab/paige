// Run node packaging/icon/draw.mjs to write the SVG files next to this script.
import fs from "node:fs";
import path from "node:path";

// One line follows the left page, crosses the spine and curls into the shell on the right.
const book = "M33 28Q24 22 12 22V69Q33 69 49 81C65 69 88 73 88 61V43";
const shell = "C88 29 78 19 65 19C53 19 43 28 43 40C43 50 50 57 59 57C67 57 73 51 73 43C73 34 62 32 58 40";

const mark = (colour, width, line = book + shell) =>
  `<path fill="none" stroke="${colour}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" d="${line}"/>`;

const ivory = "#FAF7F0";
// The Android background and the iOS export in build.sh use the same midnight blue.
const tile = (radius, size = 100) => `<rect width="${size}" height="${size}" rx="${radius}" fill="#172A46"/>`;
const scaled = (size, body) => `<g transform="translate(50 50) scale(${size}) translate(-50 -50)">${body}</g>`;
const page = (body, size = 100) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">\n  ${body}\n</svg>\n`;

const small = mark(ivory, 8);
const large = scaled(0.86, small);
// At 16 pixels, the straight edges sit on pixel centres. The curl has a wider gap.
const tiny =
  "M4.5 4.5Q3.5 3.5 1.5 3.5V11.5Q5 11.5 8 13.5C11 11 14.5 12 14.5 10V7" +
  "C14.5 1.5 6.5 1.5 6.5 6.5C6.5 10.25 11.5 10.25 11.5 7Q11.5 5.3 9.5 6.25";

const files = {
  "icon.svg": page(tile(22) + large),
  "icon-small.svg": page(tile(20) + small),
  "icon-16.svg": page(tile(3, 16) + mark(ivory, 1.4, tiny), 16),
  // macOS needs space around the tile. The menu bar uses only the alpha channel.
  "icon-macos.svg": page(scaled(0.805, tile(22) + large)),
  "icon-macos-small.svg": page(scaled(0.88, tile(22) + small)),
  "tray-macos.svg": page(mark("#000", 8)),
  // The gap between the pages must stay open at 20 pixels on iOS.
  "icon-ios.svg": page(tile(0) + scaled(0.9, small)),
  // Android uses a separate background.
  "icon-android.svg": page(scaled(0.56, small)),
};
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(import.meta.dirname, name), content);
