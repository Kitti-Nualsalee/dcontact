/** minimal image headers with a real size, enough for the checks (not decodable pictures) */
export function pngOf(width: number, height: number, padding = 8) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    length,
    Buffer.from('IHDR'),
    ihdr,
    Buffer.alloc(padding, 7),
  ]);
}
export function jpegOf(width: number, height: number) {
  const sof = Buffer.alloc(15);
  sof.writeUInt16BE(17, 0);
  sof[2] = 8;
  sof.writeUInt16BE(height, 3);
  sof.writeUInt16BE(width, 5);
  const app = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x06]), Buffer.alloc(4)]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app,
    Buffer.from([0xff, 0xc0]),
    sof,
    Buffer.alloc(4),
  ]);
}
export function webpOf(kind: 'VP8X' | 'VP8L' | 'VP8 ', width: number, height: number) {
  const body = Buffer.alloc(24);
  if (kind === 'VP8X') {
    body.writeUIntLE(width - 1, 4, 3);
    body.writeUIntLE(height - 1, 7, 3);
  } else if (kind === 'VP8L') {
    body[0] = 0x2f;
    const bits = (width - 1) | ((height - 1) << 14);
    body.writeUInt32LE(bits >>> 0, 1);
  } else {
    body[3] = 0x9d;
    body[4] = 0x01;
    body[5] = 0x2a;
    body.writeUInt16LE(width, 6);
    body.writeUInt16LE(height, 8);
  }
  return Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from(kind),
    Buffer.alloc(4),
    body,
  ]);
}
