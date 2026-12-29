import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

function chunk(type: string, bytes: Buffer) {
  const name = Buffer.from(type);
  let crc = 0xffffffff;
  for (const value of Buffer.concat([name, bytes])) {
    crc ^= value;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const prefix = Buffer.alloc(4), suffix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  suffix.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([prefix, name, bytes, suffix]);
}

/** 외부 파일을 읽지 않는 순수 합성 PNG. 격리된 이미지 입력과 합성 fixture에 사용한다. */
export function syntheticImage(seed = "input", width = 320, height = 320) {
  const tint = createHash("sha256").update(seed).digest();
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      const u = x / width, v = y / height;
      const shape = Math.abs(u - .5) + Math.abs(v - .5) < .39 || (u - .5) ** 2 + (v - .5) ** 2 < .08;
      const shade = (Math.floor(u * 12) + Math.floor(v * 12)) % 2 ? 18 : 0;
      for (let c = 0; c < 3; c++) row[1 + x * 3 + c] = shape ? 55 + tint[c] % 150 + shade : 232 + shade / 2;
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
