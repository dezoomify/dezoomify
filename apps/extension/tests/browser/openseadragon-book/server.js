import {
  seadragonLibrary,
  seadragonVersions,
} from "../../../../../test/browser/seadragon-fixture.mjs";
import { fileResponse } from "../../../../../test/fixture-files.mjs";

const root = "/fixtures/openseadragon-book/";
const reader = seadragonLibrary(seadragonVersions.find(({ version }) => version === "2.4.2"));
let openedPlate = false;

function descriptor(size) {
  return new Response(
    `<Image xmlns="http://schemas.microsoft.com/deepzoom/2008" TileSize="256" Format="png" Overlap="0">
       <Size Width="${size}" Height="${size}"/>
     </Image>`,
    { headers: { "content-type": "application/xml", "cache-control": "no-store" } },
  );
}

export function serve(request) {
  const { pathname, searchParams } = new URL(request.url);
  if (!pathname.startsWith(root)) return null;
  const name = pathname.slice(root.length);
  if (name === "viewer.html") return fileResponse(new URL("./viewer.html", import.meta.url));
  if (name === "reader.js")
    return new Response(reader, { headers: { "content-type": "application/javascript" } });
  const image = name === "image" ? searchParams.get("Deepzoom") : null;
  if (image === "/book/plate.jp2.dzi") {
    if (openedPlate) return new Response("Descriptor expired", { status: 403 });
    openedPlate = true;
    return descriptor(512);
  }
  if (image === "/book/cover.jp2.dzi" || image === "/book/appendix.jp2.dzi") return descriptor(256);
  const tile = image?.match(/^\/book\/(plate|appendix|cover)\.jp2_files\/\d+\/([01])_([01])\.png$/);
  if (!tile) return new Response(null, { status: 404 });
  if (tile[1] === "plate" && request.headers.get("x-book-reader") !== "illustrations")
    return new Response("Use the book reader", { status: 403 });
  return fileResponse(
    new URL(`../../../../../fixtures/tiles/${tile[2]}-${tile[3]}.png`, import.meta.url),
  );
}
