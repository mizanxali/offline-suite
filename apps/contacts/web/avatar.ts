import { AVATAR_EDGE, AVATAR_MAX } from '../shared/schema';

// Browser-only: crops an image file to a centred square and re-encodes it as
// a small JPEG, so every avatar fits well inside the 1 MiB group transfer cap.
export async function prepareAvatar(file: File) {
  if (!file.type.startsWith('image/')) throw Error('Choose an image file.');
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const edge = Math.min(AVATAR_EDGE, side);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = edge;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('Could not read the image.');
    ctx.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      edge,
      edge,
    );
    for (const quality of [0.85, 0.7, 0.5]) {
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality));
      if (blob && blob.size <= AVATAR_MAX)
        return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg' };
    }
    throw Error('The image is too large.');
  } finally {
    bitmap.close();
  }
}

