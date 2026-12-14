// Renders the README's header and chips from scripts/art/*.html with headless Chrome: `bun scripts/art.ts`.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const Chips = z.array(z.object({ file: z.string(), svg: z.string() }));
const unescape = (text: string) =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

// Apple's license lets the bezel be drawn into mock-ups, not redistributed, so it stays out of git.
if (!existsSync("scripts/art/bezel.png")) {
  throw new Error(
    "scripts/art/bezel.png is missing: copy 'MacBook Pro M5 14-inch Space Black.png' from Bezel-MacBook-Pro-M5.dmg on developer.apple.com/design/resources",
  );
}

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const work = mkdtempSync(join(tmpdir(), "rooms-art-"));

function shoot(html: string, out: string, width: number, height: number, scale: number, transparent: boolean) {
  const done = Bun.spawnSync(
    [
      CHROME,
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      `--user-data-dir=${join(work, "profile")}`,
      `--force-device-scale-factor=${scale}`,
      `--window-size=${width},${height}`,
      ...(transparent ? ["--default-background-color=00000000"] : []),
      `--screenshot=${resolve(out)}`,
      `file://${html}`,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if (done.exitCode !== 0) throw new Error(`Chrome failed for ${out}: ${done.stderr.toString()}`);
}

try {
  shoot(resolve("scripts/art/header.html"), ".github/assets/header.png", 1600, 976, 1.5, false);
  const dumped = Bun.spawnSync(
    [
      CHROME,
      "--headless=new",
      "--disable-gpu",
      `--user-data-dir=${join(work, "profile")}`,
      "--dump-dom",
      `file://${resolve("scripts/art/chips.html")}`,
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const json = dumped.stdout.toString().match(/<pre id="out">([^<]*)<\/pre>/)?.[1];
  if (dumped.exitCode !== 0 || json === undefined) throw new Error("Chrome did not render scripts/art/chips.html");
  mkdirSync(".github/assets/chips", { recursive: true });
  for (const chip of Chips.parse(JSON.parse(unescape(json)))) {
    writeFileSync(`.github/assets/chips/${chip.file}.svg`, chip.svg);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
