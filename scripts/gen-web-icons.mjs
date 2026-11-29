// The extension uses grayscale artwork for its idle toolbar action.
import { readFile, writeFile } from "node:fs/promises";
import sharp from "sharp";

const root = new URL("../", import.meta.url);
const artwork = await readFile(new URL("favicon.svg", root));
const extensionIcons = new URL("apps/extension/src/icons/", root);

for (const size of [16, 48, 128]) {
  const icon = sharp(artwork, { density: 384 }).resize(size, size);
  const color = await icon.clone().png().toBuffer();
  const grey = await icon.toColourspace("b-w").png().toBuffer();
  await writeFile(new URL(`icon${size}.png`, extensionIcons), color);
  await writeFile(new URL(`icon${size}-grey.png`, extensionIcons), grey);
  if (size === 128) await writeFile(new URL("favicon.png", root), color);
}
