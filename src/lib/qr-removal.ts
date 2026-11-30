import jsQR from "jsqr";

export interface QrPoint {
  x: number;
  y: number;
}

export interface QrRegion {
  points: QrPoint[];
}

export interface QrRemovalOptions {
  maxDetectionDimension?: number;
  maxCodes?: number;
}

const DEFAULT_MAX_DETECTION_DIMENSION = 2000;
const DEFAULT_MAX_CODES = 4;
const QUIET_ZONE_RATIO = 0.16;

function distance(first: QrPoint, second: QrPoint): number {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

export function expandQrRegion(points: QrPoint[], paddingRatio = QUIET_ZONE_RATIO): QrRegion {
  const center = points.reduce(
    (sum, point) => ({ x: sum.x + point.x / points.length, y: sum.y + point.y / points.length }),
    { x: 0, y: 0 },
  );
  let edgeLength = Number.POSITIVE_INFINITY;
  for (let index = 0; index < points.length; index += 1) {
    edgeLength = Math.min(edgeLength, distance(points[index], points[(index + 1) % points.length]));
  }
  const padding = Math.max(4, edgeLength * paddingRatio);
  return {
    points: points.map((point) => {
      const length = Math.max(0.0001, distance(point, center));
      return {
        x: point.x + (point.x - center.x) / length * padding,
        y: point.y + (point.y - center.y) / length * padding,
      };
    }),
  };
}

export function qrRegionBounds(region: QrRegion): { left: number; top: number; right: number; bottom: number } {
  return {
    left: Math.max(0, Math.floor(Math.min(...region.points.map((point) => point.x)))),
    top: Math.max(0, Math.floor(Math.min(...region.points.map((point) => point.y)))),
    right: Math.ceil(Math.max(...region.points.map((point) => point.x))),
    bottom: Math.ceil(Math.max(...region.points.map((point) => point.y))),
  };
}

export function pointInQrRegion(x: number, y: number, region: QrRegion): boolean {
  let inside = false;
  for (let current = 0, previous = region.points.length - 1; current < region.points.length; previous = current++) {
    const first = region.points[current];
    const second = region.points[previous];
    if ((first.y > y) !== (second.y > y)
      && x < (second.x - first.x) * (y - first.y) / (second.y - first.y) + first.x) {
      inside = !inside;
    }
  }
  return inside;
}

function pixelAt(pixels: Uint8ClampedArray, width: number, height: number, x: number, y: number): [number, number, number] {
  const safeX = Math.max(0, Math.min(width - 1, x));
  const safeY = Math.max(0, Math.min(height - 1, y));
  const offset = (safeY * width + safeX) * 4;
  return [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
}

function isWhitePixel(pixel: [number, number, number]): boolean {
  return Math.min(...pixel) >= 244 && Math.max(...pixel) - Math.min(...pixel) <= 12;
}

function regionHasWhiteBackground(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  bounds: ReturnType<typeof qrRegionBounds>,
): boolean {
  let white = 0;
  let total = 0;
  const sample = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    total += 1;
    if (isWhitePixel(pixelAt(pixels, width, height, x, y))) white += 1;
  };
  for (let x = bounds.left - 2; x <= bounds.right + 2; x += 2) {
    sample(x, bounds.top - 2);
    sample(x, bounds.bottom + 2);
  }
  for (let y = bounds.top - 1; y <= bounds.bottom + 2; y += 2) {
    sample(bounds.left - 2, y);
    sample(bounds.right + 2, y);
  }
  return total > 0 && white / total >= 0.68;
}

export function eraseQrRegions(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  regions: QrRegion[],
): number {
  for (const region of regions) {
    const rawBounds = {
      left: Math.max(0, Math.floor(Math.min(...region.points.map((point) => point.x)))),
      top: Math.max(0, Math.floor(Math.min(...region.points.map((point) => point.y)))),
      right: Math.min(width, Math.ceil(Math.max(...region.points.map((point) => point.x)))),
      bottom: Math.min(height, Math.ceil(Math.max(...region.points.map((point) => point.y)))),
    };
    if (rawBounds.right <= rawBounds.left || rawBounds.bottom <= rawBounds.top) continue;
    const fillWhite = regionHasWhiteBackground(pixels, width, height, rawBounds);
    for (let y = rawBounds.top; y < rawBounds.bottom; y += 1) {
      let left = -1;
      let right = -1;
      for (let x = rawBounds.left; x < rawBounds.right; x += 1) {
        if (!pointInQrRegion(x + 0.5, y + 0.5, region)) continue;
        if (left < 0) left = x;
        right = x;
      }
      if (left < 0) continue;
      const leftColor = pixelAt(pixels, width, height, left - 1, y);
      const rightColor = pixelAt(pixels, width, height, right + 1, y);
      for (let x = left; x <= right; x += 1) {
        if (!pointInQrRegion(x + 0.5, y + 0.5, region)) continue;
        const offset = (y * width + x) * 4;
        if (fillWhite) {
          pixels[offset] = 255;
          pixels[offset + 1] = 255;
          pixels[offset + 2] = 255;
        } else {
          const linear = right > left ? (x - left) / (right - left) : 0.5;
          const blend = linear * linear * (3 - 2 * linear);
          pixels[offset] = Math.round(leftColor[0] * (1 - blend) + rightColor[0] * blend);
          pixels[offset + 1] = Math.round(leftColor[1] * (1 - blend) + rightColor[1] * blend);
          pixels[offset + 2] = Math.round(leftColor[2] * (1 - blend) + rightColor[2] * blend);
        }
        pixels[offset + 3] = 255;
      }
    }
  }
  return regions.length;
}

function regionsOverlap(first: QrRegion, second: QrRegion): boolean {
  const firstBounds = qrRegionBounds(first);
  const secondBounds = qrRegionBounds(second);
  const width = Math.max(0, Math.min(firstBounds.right, secondBounds.right) - Math.max(firstBounds.left, secondBounds.left));
  const height = Math.max(0, Math.min(firstBounds.bottom, secondBounds.bottom) - Math.max(firstBounds.top, secondBounds.top));
  const intersection = width * height;
  if (!intersection) return false;
  const firstArea = Math.max(1, (firstBounds.right - firstBounds.left) * (firstBounds.bottom - firstBounds.top));
  const secondArea = Math.max(1, (secondBounds.right - secondBounds.left) * (secondBounds.bottom - secondBounds.top));
  return intersection / Math.min(firstArea, secondArea) >= 0.55;
}

export function detectAndEraseQrRegions(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  maxCodes = DEFAULT_MAX_CODES,
): QrRegion[] {
  const regions: QrRegion[] = [];
  for (let index = 0; index < maxCodes; index += 1) {
    const detected = jsQR(pixels, width, height, { inversionAttempts: "attemptBoth" });
    if (!detected) break;
    const region = expandQrRegion([
      detected.location.topLeftCorner,
      detected.location.topRightCorner,
      detected.location.bottomRightCorner,
      detected.location.bottomLeftCorner,
    ]);
    if (regions.some((existing) => regionsOverlap(existing, region))) break;
    regions.push(region);
    eraseQrRegions(pixels, width, height, [region]);
  }
  return regions;
}

export async function removeQrCodesFromCanvas(
  canvas: HTMLCanvasElement,
  options: QrRemovalOptions = {},
): Promise<number> {
  const maxDimension = options.maxDetectionDimension ?? DEFAULT_MAX_DETECTION_DIMENSION;
  const scale = Math.min(1, maxDimension / Math.max(canvas.width, canvas.height));
  let detectionCanvas = canvas;
  if (scale < 1) {
    detectionCanvas = document.createElement("canvas");
    detectionCanvas.width = Math.max(1, Math.round(canvas.width * scale));
    detectionCanvas.height = Math.max(1, Math.round(canvas.height * scale));
    const context = detectionCanvas.getContext("2d", { alpha: false });
    if (!context) return 0;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, detectionCanvas.width, detectionCanvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(canvas, 0, 0, detectionCanvas.width, detectionCanvas.height);
  }

  try {
    const detectionContext = detectionCanvas.getContext("2d", { willReadFrequently: true });
    if (!detectionContext) return 0;
    const imageData = detectionContext.getImageData(0, 0, detectionCanvas.width, detectionCanvas.height);
    const detected = detectAndEraseQrRegions(
      imageData.data,
      imageData.width,
      imageData.height,
      options.maxCodes ?? DEFAULT_MAX_CODES,
    );
    if (!detected.length) return 0;
    detectionContext.putImageData(imageData, 0, 0);
    if (detectionCanvas === canvas) return detected.length;

    const outputContext = canvas.getContext("2d", { willReadFrequently: true });
    if (!outputContext) return 0;
    const output = outputContext.getImageData(0, 0, canvas.width, canvas.height);
    const mapped = detected.map((region) => ({
      points: region.points.map((point) => ({ x: point.x / scale, y: point.y / scale })),
    }));
    eraseQrRegions(output.data, output.width, output.height, mapped);
    outputContext.putImageData(output, 0, 0);
    return detected.length;
  } catch {
    return 0;
  } finally {
    if (detectionCanvas !== canvas) releaseDetectionCanvas(detectionCanvas);
  }
}

function releaseDetectionCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 1;
  canvas.height = 1;
}

export async function removeQrCodesFromBlob(blob: Blob): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return blob;
  }
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  try {
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return blob;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);
    const removed = await removeQrCodesFromCanvas(canvas);
    if (!removed) return blob;
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (output) => output ? resolve(output) : reject(new Error("封面图像编码失败")),
        blob.type || "image/jpeg",
        0.9,
      );
    });
  } catch {
    return blob;
  } finally {
    releaseDetectionCanvas(canvas);
    bitmap.close();
  }
}
