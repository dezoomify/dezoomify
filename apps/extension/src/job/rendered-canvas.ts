const pngPrefix = "data:image/png;base64,";

export const canvasLimits = { minSide: 512, maxPixels: 16_000_000, maxBytes: 8 * 1024 * 1024 };

// Injected without module closures.
export async function captureCanvas(limits: typeof canvasLimits) {
  const documentUrl = location.href;
  const canvases = document.getElementsByTagName("canvas");
  if (canvases.length > 64) return { documentUrl };
  let selected: HTMLCanvasElement | undefined;
  for (const canvas of canvases) {
    if (canvas.width < limits.minSide || canvas.height < limits.minSide || !visible(canvas))
      continue;
    if (selected) return { documentUrl };
    selected = canvas;
  }
  if (!selected) return { documentUrl };
  const { width, height } = selected;
  if (width * height > limits.maxPixels) return { documentUrl };
  try {
    const blob = await new Promise<Blob | null>((resolve) => selected.toBlob(resolve, "image/png"));
    if (!blob?.size || blob.size > limits.maxBytes) return { documentUrl };
    const url = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = reader.onabort = () => resolve(null);
      reader.readAsDataURL(blob);
    });
    return { documentUrl, width, height, url };
  } catch {
    // A tainted canvas cannot be read even when the frame is accessible.
    return { documentUrl };
  }

  function visible(canvas: HTMLCanvasElement) {
    if (!canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = canvas.getBoundingClientRect();
    return rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  }
}

export function canvasFromReply({ width, height, url }: Awaited<ReturnType<typeof captureCanvas>>) {
  const { minSide, maxPixels, maxBytes } = canvasLimits;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < minSide ||
    height < minSide ||
    width * height > maxPixels ||
    typeof url !== "string" ||
    url.length > pngPrefix.length + Math.ceil(maxBytes / 3) * 4 ||
    !url.startsWith(pngPrefix)
  )
    return undefined;
  const binary = atob(url.slice(pngPrefix.length));
  if (!binary.length || binary.length > maxBytes) return undefined;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return { blob: new Blob([bytes], { type: "image/png" }), width, height };
}
