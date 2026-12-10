const accepted = new Set(['image/jpeg', 'image/png', 'image/webp']);

export async function logoFile(file: File) {
  if (!accepted.has(file.type) || file.size < 1 || file.size > 8 * 1024 * 1024) {
    throw new Error('unsupported');
  }
  const bitmap = await createImageBitmap(file);
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('unsupported');
  const scale = Math.max(size / bitmap.width, size / bitmap.height);
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;
  context.drawImage(bitmap, (size - width) / 2, (size - height) / 2, width, height);
  bitmap.close();
  let quality = 0.86;
  let blob: Blob | null = null;
  while (quality >= 0.4) {
    blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= 48 * 1024) return blob;
    quality -= 0.18;
  }
  throw new Error('unsupported');
}
