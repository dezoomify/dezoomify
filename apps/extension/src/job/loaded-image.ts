export interface LoadedImage {
  url: string;
  width: number;
  height: number;
}

/** Injected without module closures. Prefer viewer originals, then body images,
 * then navigation images, then an unambiguous download link. Supplied candidates
 * must belong to live scanned documents. Read sizes without fetching or decoding. */
export function findOriginalImage(viewerImages: LoadedImage[] = []) {
  let image: LoadedImage | undefined;
  for (const candidate of viewerImages) select(candidate);
  if (!image) selectDomImages(false);
  if (!image) selectDomImages(true);
  return { documentUrl: location.href, image, url: image ? undefined : downloadLink() };

  function selectDomImages(navigation: boolean) {
    for (const img of document.images) {
      const inNavigation = !!img.closest(
        'header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"]',
      );
      if (inNavigation !== navigation) continue;
      const { naturalWidth: width, naturalHeight: height } = img;
      const url = img.currentSrc || img.src;
      if (img.complete && Math.min(width, height) >= 512 && width * height >= 2_000_000)
        select({ url, width, height });
    }
  }

  function downloadLink() {
    let downloadUrl: string | undefined;
    for (const link of document.querySelectorAll<HTMLAnchorElement>("a[download][href]")) {
      const url = URL.parse(link.href);
      if (
        url &&
        /^https?:$/.test(url.protocol) &&
        url.href.length <= 2048 &&
        /\.(jpe?g|png|webp|gif|avif|tiff?|bmp)$/i.test(url.pathname)
      ) {
        if (downloadUrl && url.href !== downloadUrl) return undefined;
        downloadUrl = url.href;
      }
    }
    return downloadUrl;
  }

  function select(candidate: LoadedImage) {
    const { url, width, height } = candidate;
    if (
      Number.isSafeInteger(width) &&
      width > 0 &&
      Number.isSafeInteger(height) &&
      height > 0 &&
      (!image || width * height > image.width * image.height) &&
      ((url.length <= 2048 && /^https?:\/\//.test(url)) ||
        (url.length <= 8 * 1024 * 1024 && /^data:image\/[^;,]+;base64,/.test(url)))
    )
      image = { url, width, height };
  }
}

/** Injected without module closures. Capture only an unambiguous visible canvas. */
export async function captureCanvas(maxUrlLength: number) {
  const documentUrl = location.href;
  const canvases = document.getElementsByTagName("canvas");
  if (canvases.length > 64) return { documentUrl };
  let canvas: HTMLCanvasElement | undefined;
  for (const candidate of canvases) {
    if (candidate.width < 512 || candidate.height < 512 || !visible(candidate)) continue;
    if (canvas) return { documentUrl };
    canvas = candidate;
  }
  if (!canvas || canvas.width * canvas.height > 16_000_000) return { documentUrl };
  const { width, height } = canvas;
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  const prefix = "data:image/png;base64,";
  if (!png?.size || prefix.length + 4 * Math.ceil(png.size / 3) > maxUrlLength)
    return { documentUrl };
  const url = prefix + new Uint8Array(await png.arrayBuffer()).toBase64();
  return { documentUrl, image: { url, width, height } };

  function visible(candidate: HTMLCanvasElement) {
    if (!candidate.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
      return false;
    const rect = candidate.getBoundingClientRect();
    return rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  }
}
