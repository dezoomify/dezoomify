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
