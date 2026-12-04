declare const brand: unique symbol;

/** Branded string ID — prevents mixing entity ID types at compile time. */
export type Brand<T extends string, B extends string> = T & {
  readonly [brand]: B;
};

export type SongId = Brand<string, "SongId">;
export type SongSectionId = Brand<string, "SongSectionId">;
export type ArrangementId = Brand<string, "ArrangementId">;
export type ArrangementSectionId = Brand<string, "ArrangementSectionId">;
export type ServiceId = Brand<string, "ServiceId">;
export type ServiceItemId = Brand<string, "ServiceItemId">;
export type SessionId = Brand<string, "SessionId">;
export type OutputId = Brand<string, "OutputId">;
export type DeviceId = Brand<string, "DeviceId">;
export type MediaAssetId = Brand<string, "MediaAssetId">;
export type BibleId = Brand<string, "BibleId">;
export type UserId = Brand<string, "UserId">;
export type OrganizationId = Brand<string, "OrganizationId">;
export type RevisionId = Brand<string, "RevisionId">;

/**
 * RFC 9562 UUIDv7 — 48-bit ms timestamp + version/variant + 74 random bits.
 * Isomorphic: uses the Web Crypto `crypto` global (Node ≥19, browsers,
 * WebViews) with a Math.random fallback for exotic runtimes.
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  const c = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => void } }).crypto;
  if (c?.getRandomValues !== undefined) {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const n = Math.floor(now);
  bytes[0] = Math.floor(n / 0x10000000000) & 0xff;
  bytes[1] = Math.floor(n / 0x100000000) & 0xff;
  bytes[2] = Math.floor(n / 0x1000000) & 0xff;
  bytes[3] = Math.floor(n / 0x10000) & 0xff;
  bytes[4] = Math.floor(n / 0x100) & 0xff;
  bytes[5] = n & 0xff;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
