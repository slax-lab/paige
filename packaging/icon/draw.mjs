// Draws the app icon: a snail that carries an open book. The shell is a spiral like tree rings.
// Usage: node packaging/icon/draw.mjs. It writes the SVG files next to this script.
import fs from "node:fs";
import path from "node:path";

// Colours from src/styles.css.
const css = fs.readFileSync(path.join(import.meta.dirname, "../../src/styles.css"), "utf8");
const colour = (name) => css.match(new RegExp(`--${name}: (#[0-9a-f]{6})`))[1];
const [paper, moss, shell, shellSoft, ink] = ["paper", "moss", "shell", "shell-soft", "ink"].map(colour);

const round = (n) => Math.round(n * 10) / 10;

/** A spiral from the centre to the edge, as short straight parts. */
function spiral(cx, cy, from, to, turns, start) {
  const steps = Math.round(turns * 40);
  const points = Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const angle = start + t * turns * 2 * Math.PI;
    const radius = from + (to - from) * t;
    return `${round(cx + radius * Math.cos(angle))} ${round(cy + radius * Math.sin(angle))}`;
  });
  return `M${points.join("L")}`;
}

/** `small` has fewer rings and thicker lines, for 16 to 48 pixels. */
function snail(small) {
  const line = small ? 46 : 26;
  const cx = 452;
  const cy = 540;
  const r = 232;
  return `<g transform="translate(-6 36)">
  <path fill="${paper}" d="M150 806C150 770 190 752 250 752H640C700 752 716 700 716 640V560C716 500 748 462 800 462S884 500 884 556C884 720 830 822 690 822H172C158 822 150 818 150 806Z"/>
  <g stroke="${paper}" stroke-width="${small ? 40 : 28}" stroke-linecap="round">
    <path d="M776 480L748 ${small ? 372 : 356}"/><path d="M828 480L868 ${small ? 372 : 356}"/>
  </g>
  ${small ? "" : `<circle cx="826" cy="548" r="17" fill="${ink}"/>`}
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${shell}" stroke="${moss}" stroke-width="${small ? 30 : 22}"/>
  <path fill="none" stroke="${shellSoft}" stroke-width="${line}" stroke-linecap="round" stroke-linejoin="round" d="${
    small ? spiral(cx, cy, 14, 158, 1.75, 2.2) : spiral(cx, cy, 10, 186, 3, 2.2)
  }"/>
  <g stroke-linejoin="round">
    <path fill="${paper}" d="M452 356C396 300 306 286 210 306L176 152C286 128 392 146 452 206C512 146 618 128 728 152L694 306C598 286 508 300 452 356Z"/>
    <path fill="none" stroke="${moss}" stroke-width="${small ? 34 : 18}" d="M452 206V356"/>
    ${
      small
        ? ""
        : `<path fill="none" stroke="${moss}" stroke-width="14" stroke-linecap="round" d="M240 204C300 196 356 208 402 236M252 252C308 246 360 258 402 286M664 204C604 196 548 208 502 236M652 252C596 246 544 258 502 286"/>`
    }
  </g></g>`;
}

/** 16 pixels: every edge is on the pixel grid, and one ring replaces the spiral. */
const tiny = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="${moss}"/>
  <path fill="${paper}" d="M1 13H11V8Q11 7 12 7H14Q15 7 15 8V12Q15 15 12 15H1ZM11 5H12V7H11ZM14 5H15V7H14ZM1 1H5Q6 1 6 2V5H5Q4 4 1 4ZM11 1H7.9Q7 1 7 2V5H8Q9 4 11 4Z"/>
  <circle cx="6.5" cy="9.5" r="4.5" fill="${shell}" stroke="${moss}" stroke-width=".5"/>
  <circle cx="6.5" cy="9.5" r="2" fill="none" stroke="${shellSoft}" stroke-width="1.2"/>
</svg>
`;

/** The menu bar of macOS: one colour, the shell is a ring. */
const tray = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22">
  <path d="M2 18H15V12.5Q15 11 16.5 11H18Q20 11 20 13V15.5Q20 20 15 20H2ZM15.5 8H16.5V11.5H15.5ZM18.5 8H19.5V11.5H18.5ZM2 2.5Q6.5 2 8.3 4V7.5Q6.5 5.5 2.5 6.2ZM15 2.5Q10.5 2 8.7 4V7.5Q10.5 5.5 14.5 6.2Z"/>
  <path fill="none" stroke="#000" stroke-width="1.5" stroke-linecap="round" d="${spiral(8.5, 12.8, 0.6, 4.4, 1.75, 2.2)}"/>
</svg>
`;

const page = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${body}\n</svg>\n`;
const scaled = (size, body) => {
  const move = round((1024 * (1 - size)) / 2);
  return `<g transform="translate(${move} ${move}) scale(${size})">${body}</g>`;
};

const files = {
  // Windows, Linux and web: the tile fills the square.
  "icon.svg": page(`<rect width="1024" height="1024" rx="224" fill="${moss}"/>${snail(false)}`),
  "icon-small.svg": page(`<rect width="1024" height="1024" rx="200" fill="${moss}"/>${snail(true)}`),
  "icon-16.svg": tiny,
  "tray-macos.svg": tray,
  // macOS: Apple's grid has an empty border around the tile.
  "icon-macos.svg": page(scaled(0.805, `<rect width="1024" height="1024" rx="230" fill="${moss}"/>${snail(false)}`)),
  "icon-macos-small.svg": page(scaled(0.88, `<rect width="1024" height="1024" rx="224" fill="${moss}"/>${snail(true)}`)),
  // iOS: a full square. The system cuts the corners.
  "icon-ios.svg": page(`<rect width="1024" height="1024" fill="${moss}"/>${scaled(0.94, snail(false))}`),
  // Android: the system can cut everything outside the central 66 %.
  "icon-android.svg": page(scaled(0.74, snail(false))),
};
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(import.meta.dirname, name), content);
