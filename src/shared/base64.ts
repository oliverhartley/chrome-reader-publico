export function decodeBase64ToBytes(base64: string): Uint8Array {
  const normalized = base64
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  if (!normalized) {
    return new Uint8Array(0);
  }
  const mod = normalized.length % 4;
  const padded = mod === 0 ? normalized : normalized + '='.repeat(4 - mod);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
