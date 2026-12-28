// A picture someone chose, made ready to send: read, turned the way its camera held it, scaled and
// center-cropped to a size, and encoded again as PNG. Drawing it again leaves out everything else the
// file says, such as where it was taken. Shared by image.js and video.js; no listeners here.

const MAX_BYTES = 25_000_000;
const TYPES = ["image/png", "image/jpeg", "image/webp"];

export const pictureTypes = TYPES.join(",");

/** Reads a picture; what can't be used throws an error that says why. */
export async function openPicture(file) {
  if (!TYPES.includes(file.type)) throw new Error("Choose a PNG, JPEG or WebP picture.");
  if (file.size > MAX_BYTES) throw new Error("Choose a picture smaller than 25 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } catch {
    throw new Error("This picture could not be read. Try another.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Draws a picture to fill a frame, and encodes it. */
export async function coverPicture(image, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser can’t prepare pictures.");
  const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
  const w = width / scale;
  const h = height / scale;
  context.fillStyle = "#fff"; // behind a transparent picture, which would come out black
  context.fillRect(0, 0, width, height);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, (image.naturalWidth - w) / 2, (image.naturalHeight - h) / 2, w, h, 0, 0, width, height);
  const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("This browser can’t prepare pictures.");
  return png;
}

const STEP = 64; // picture models work in steps of this many pixels
const LONGEST = 1536;

/** The size to edit a picture at: close to its own shape, and between 512×512 and 1024×1024 in all. */
export function editSize(width, height) {
  const area = Math.min(Math.max(width * height, 512 * 512), 1024 * 1024);
  const scale = Math.sqrt(area / (width * height));
  const side = (n) => Math.min(LONGEST, Math.max(STEP * 4, Math.floor((n * scale) / STEP + 0.01) * STEP));
  return [side(width), side(height)];
}
