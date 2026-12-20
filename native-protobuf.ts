export type WireType = 0 | 1 | 2 | 5;

export interface WireField {
  readonly field: number;
  readonly wireType: WireType;
  readonly value: bigint | Uint8Array;
}

const encoder = new TextEncoder();

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function encodeVarint(value: number | bigint): Uint8Array<ArrayBuffer> {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  do {
    let next = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) next |= 0x80;
    bytes.push(next);
  } while (remaining !== 0n);
  return Uint8Array.from(bytes);
}

export function fieldVarint(field: number, value: number | bigint): Uint8Array<ArrayBuffer> {
  return concatBytes(encodeVarint(field * 8), encodeVarint(value));
}

export function fieldBytes(field: number, value: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(encodeVarint(field * 8 + 2), encodeVarint(value.length), value);
}

export function fieldString(field: number, value: string): Uint8Array<ArrayBuffer> {
  return fieldBytes(field, encoder.encode(value));
}

export function timestamp(ms: number): Uint8Array<ArrayBuffer> {
  const seconds = BigInt(Math.trunc(ms / 1000));
  const nanos = Math.trunc((ms - Number(seconds) * 1000) * 1_000_000);
  const parts = [fieldVarint(1, seconds)];
  if (nanos !== 0) parts.push(fieldVarint(2, nanos));
  return concatBytes(...parts);
}

export function duration(ms: number): Uint8Array<ArrayBuffer> {
  const safe = Math.max(0, Math.trunc(ms));
  const seconds = Math.trunc(safe / 1000);
  const nanos = (safe - seconds * 1000) * 1_000_000;
  const parts: Uint8Array[] = [];
  if (seconds !== 0) parts.push(fieldVarint(1, seconds));
  if (nanos !== 0) parts.push(fieldVarint(2, nanos));
  return concatBytes(...parts);
}

export function readVarint(bytes: Uint8Array, offset: number): { value: bigint; length: number } | undefined {
  let value = 0n;
  for (let index = 0; index < 10; index++) {
    const byte = bytes[offset + index];
    if (byte === undefined) return undefined;
    if (index === 9 && byte > 1) return undefined;
    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) return { value, length: index + 1 };
  }
  return undefined;
}

export function decodeFields(bytes: Uint8Array): WireField[] | undefined {
  const fields: WireField[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return undefined;
    offset += tag.length;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (field < 1 || field > 10_000) return undefined;
    if (wireType === 0) {
      const value = readVarint(bytes, offset);
      if (!value) return undefined;
      offset += value.length;
      fields.push({ field, wireType: 0, value: value.value });
    } else if (wireType === 2) {
      const length = readVarint(bytes, offset);
      if (!length || length.value > BigInt(bytes.length - offset - length.length)) return undefined;
      offset += length.length;
      const end = offset + Number(length.value);
      fields.push({ field, wireType: 2, value: bytes.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1) {
      if (bytes.length - offset < 8) return undefined;
      fields.push({ field, wireType: 1, value: bytes.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 5) {
      if (bytes.length - offset < 4) return undefined;
      fields.push({ field, wireType: 5, value: bytes.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      return undefined;
    }
  }
  return fields;
}

export function encodeFields(fields: readonly WireField[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const field of fields) {
    parts.push(encodeVarint(BigInt(field.field * 8 + field.wireType)));
    if (field.wireType === 0) {
      parts.push(encodeVarint(field.value as bigint));
    } else {
      const bytes = field.value as Uint8Array;
      if (field.wireType === 2) parts.push(encodeVarint(BigInt(bytes.length)));
      parts.push(bytes);
    }
  }
  return concatBytes(...parts);
}

export function stringField(fields: readonly WireField[], fieldNumber: number): string | undefined {
  const found = fields.find((entry) => entry.field === fieldNumber && entry.wireType === 2);
  return found ? Buffer.from(found.value as Uint8Array).toString("utf8") : undefined;
}

export function varintField(fields: readonly WireField[], fieldNumber: number): bigint | undefined {
  const found = fields.find((entry) => entry.field === fieldNumber && entry.wireType === 0);
  return found?.value as bigint | undefined;
}
