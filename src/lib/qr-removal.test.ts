import assert from "node:assert/strict";
import test from "node:test";
import {
  detectAndEraseQrRegions,
  eraseQrRegions,
  expandQrRegion,
  qrRegionBounds,
} from "./qr-removal";

const QR_MATRIX = [
  "1111111011011111101111111",
  "1000001001010010001000001",
  "1011101001101011001011101",
  "1011101010001011101011101",
  "1011101010111110001011101",
  "1000001010110100001000001",
  "1111111010101010101111111",
  "0000000011111111100000000",
  "1110101010000011011111001",
  "1101000110010101000010010",
  "0110111011001000011011101",
  "0100100000101011011000000",
  "1001111100001010010110100",
  "0000000111111110010010001",
  "0000101000000100110111111",
  "1010110100101111110111000",
  "1111111111000101111111001",
  "0000000010011000100011001",
  "1111111000011011101011011",
  "1000001001101011100011110",
  "1011101011100111111110110",
  "1011101000110011110111011",
  "1011101011010001111000010",
  "1000001010111111100110110",
  "1111111010101111111001111",
];

const QR_MATRIX_2 = [
  "111111101000101111111",
  "100000100010101000001",
  "101110100100101011101",
  "101110101001101011101",
  "101110101001001011101",
  "100000101001101000001",
  "111111101010101111111",
  "000000001010000000000",
  "111010101101011111001",
  "110111001100000010001",
  "101110111001000000111",
  "011010001110101000110",
  "000010100111110001111",
  "000000001101110011101",
  "111111100001110111000",
  "100000100111100000101",
  "101110101101100011101",
  "101110101100101010100",
  "101110101111001111011",
  "100000101001010100111",
  "111111101001010010100",
];

interface QrFixture {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  origins: Array<{ x: number; y: number }>;
  moduleSize: number;
}

function createQrPage(count: 1 | 2): QrFixture {
  const moduleSize = 8;
  const quietZone = 4;
  const qrPixels = (QR_MATRIX.length + quietZone * 2) * moduleSize;
  const margin = 32;
  const gap = 120;
  const width = qrPixels + margin * 2;
  const height = qrPixels * count + gap * (count - 1) + margin * 2;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = 255;
    data[offset + 1] = 255;
    data[offset + 2] = 255;
    data[offset + 3] = 255;
  }
  const origins: QrFixture["origins"] = [];
  const matrices = count === 2 ? [QR_MATRIX, QR_MATRIX_2] : [QR_MATRIX];
  for (let index = 0; index < count; index += 1) {
    const matrix = matrices[index];
    const origin = { x: margin, y: margin + index * (qrPixels + gap) };
    origins.push(origin);
    const matrixOffsetX = (QR_MATRIX.length - matrix.length) * moduleSize / 2;
    const matrixOffsetY = (QR_MATRIX.length - matrix.length) * moduleSize / 2;
    for (let row = 0; row < matrix.length; row += 1) {
      for (let column = 0; column < matrix[row].length; column += 1) {
        if (matrix[row][column] !== "1") continue;
        for (let y = 0; y < moduleSize; y += 1) {
          for (let x = 0; x < moduleSize; x += 1) {
            const offset = ((origin.y + matrixOffsetY + (row + quietZone) * moduleSize + y) * width
              + origin.x + matrixOffsetX + (column + quietZone) * moduleSize + x) * 4;
            data[offset] = 0;
            data[offset + 1] = 0;
            data[offset + 2] = 0;
          }
        }
      }
    }
  }
  return { data, width, height, origins, moduleSize };
}

function pixel(data: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const offset = (y * width + x) * 4;
  return [data[offset], data[offset + 1], data[offset + 2], data[offset + 3]];
}

test("QR detection finds and erases a real QR matrix", () => {
  const fixture = createQrPage(1);
  const regions = detectAndEraseQrRegions(fixture.data, fixture.width, fixture.height);
  assert.equal(regions.length, 1);
  const bounds = qrRegionBounds(regions[0]);
  assert.ok(bounds.left >= 0 && bounds.top >= 0);
  assert.ok(bounds.right <= fixture.width && bounds.bottom <= fixture.height);
  const moduleX = fixture.origins[0].x + 4 * fixture.moduleSize + fixture.moduleSize / 2;
  const moduleY = fixture.origins[0].y + 4 * fixture.moduleSize + fixture.moduleSize / 2;
  assert.deepEqual(pixel(fixture.data, fixture.width, moduleX, moduleY), [255, 255, 255, 255]);
});

test("QR detection removes multiple codes without touching outside content", () => {
  const fixture = createQrPage(2);
  const markerOffset = (5 * fixture.width + 5) * 4;
  fixture.data[markerOffset] = 12;
  fixture.data[markerOffset + 1] = 34;
  fixture.data[markerOffset + 2] = 56;
  const regions = detectAndEraseQrRegions(fixture.data, fixture.width, fixture.height);
  assert.equal(regions.length, 2);
  assert.deepEqual(pixel(fixture.data, fixture.width, 5, 5), [12, 34, 56, 255]);
});

test("pages without QR codes remain unchanged", () => {
  const data = new Uint8ClampedArray(64 * 64 * 4).fill(255);
  const before = data.slice();
  assert.deepEqual(detectAndEraseQrRegions(data, 64, 64), []);
  assert.deepEqual(data, before);
});

test("QR erasure is limited to the expanded detected polygon", () => {
  const data = new Uint8ClampedArray(80 * 80 * 4).fill(255);
  for (let y = 30; y < 50; y += 1) {
    for (let x = 30; x < 50; x += 1) {
      const offset = (y * 80 + x) * 4;
      data[offset] = 0;
      data[offset + 1] = 0;
      data[offset + 2] = 0;
    }
  }
  const outsideOffset = (2 * 80 + 2) * 4;
  data[outsideOffset] = 12;
  data[outsideOffset + 1] = 34;
  data[outsideOffset + 2] = 56;
  const region = expandQrRegion([
    { x: 30, y: 30 },
    { x: 50, y: 30 },
    { x: 50, y: 50 },
    { x: 30, y: 50 },
  ]);
  assert.equal(eraseQrRegions(data, 80, 80, [region]), 1);
  assert.deepEqual(pixel(data, 80, 40, 40), [255, 255, 255, 255]);
  assert.deepEqual(pixel(data, 80, 2, 2), [12, 34, 56, 255]);
});
