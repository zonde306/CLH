// Crops and transforms sprite frames in the browser from the game's raw
// atlases. The backend only decodes textures and exports frame metadata.

export interface SpriteDescriptor {
  file?: string;
  rect?: [number, number, number, number];
  rotation?: string;
  offset?: [number, number];
  canvas?: [number, number];
  target?: [number, number];
  stretchable?: [number, number, number, number];
  tint?: [number, number, number, number];
  width?: number;
  height?: number;
  border?: number[];
  name?: string;
}

const images = new Map<string, Promise<HTMLImageElement>>();
const urls = new Map<string, Promise<string>>();

function loadImage(url: string) {
  let pending = images.get(url);
  if (!pending) {
    pending = new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('图集素材读取失败。'));
      image.src = url;
    });
    images.set(url, pending);
  }
  return pending;
}

function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('浏览器无法创建绘图画布。');
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  return { canvas, context };
}

function rotate(piece: HTMLCanvasElement, rotation: string) {
  if (!rotation || rotation === 'none') return piece;
  const horizontal = rotation === 'rot270';
  const { canvas, context } = surface(horizontal ? piece.height : piece.width, horizontal ? piece.width : piece.height);
  if (rotation === 'flipH') { context.translate(piece.width, 0); context.scale(-1, 1); }
  else if (rotation === 'flipV') { context.translate(0, piece.height); context.scale(1, -1); }
  else if (rotation === 'rot180') { context.translate(piece.width, piece.height); context.rotate(Math.PI); }
  else if (rotation === 'rot270') { context.translate(piece.height, 0); context.rotate(Math.PI / 2); }
  context.drawImage(piece, 0, 0);
  return canvas;
}

function stretchable(input: HTMLCanvasElement, border: [number, number, number, number]) {
  const [top, right, bottom, left] = border.map(Math.round);
  let picture = input;
  if (left + right === picture.width) {
    const at = Math.min(Math.max(1, left), picture.width - 1);
    const { canvas, context } = surface(picture.width + 1, picture.height);
    context.drawImage(picture, 0, 0, at, picture.height, 0, 0, at, picture.height);
    context.drawImage(picture, at - 1, 0, 1, picture.height, at, 0, 1, picture.height);
    context.drawImage(picture, at, 0, picture.width - at, picture.height, at + 1, 0, picture.width - at, picture.height);
    picture = canvas;
  }
  if (top + bottom === picture.height) {
    const at = Math.min(Math.max(1, top), picture.height - 1);
    const { canvas, context } = surface(picture.width, picture.height + 1);
    context.drawImage(picture, 0, 0, picture.width, at, 0, 0, picture.width, at);
    context.drawImage(picture, 0, at - 1, picture.width, 1, 0, at, picture.width, 1);
    context.drawImage(picture, 0, at, picture.width, picture.height - at, 0, at + 1, picture.width, picture.height - at);
    picture = canvas;
  }
  return picture;
}

function tint(input: HTMLCanvasElement, color: number[]) {
  const context = input.getContext('2d');
  if (!context) return input;
  const data = context.getImageData(0, 0, input.width, input.height);
  const channels = [color[0] ?? 255, color[1] ?? 255, color[2] ?? 255, color[3] ?? 255];
  for (let index = 0; index < data.data.length; index += 4) {
    data.data[index] = Math.round(data.data[index] * channels[0] / 255);
    data.data[index + 1] = Math.round(data.data[index + 1] * channels[1] / 255);
    data.data[index + 2] = Math.round(data.data[index + 2] * channels[2] / 255);
    data.data[index + 3] = Math.round(data.data[index + 3] * channels[3] / 255);
  }
  context.putImageData(data, 0, 0);
  return input;
}

export async function renderSprite(descriptor: SpriteDescriptor, asset: (file: string) => string) {
  if (!descriptor?.file || !descriptor.rect) throw new Error('图集帧描述无效。');
  const image = await loadImage(asset(descriptor.file));
  const [left, top, right, bottom] = descriptor.rect;
  const pieceWidth = right - left, pieceHeight = bottom - top;
  if (pieceWidth <= 0 || pieceHeight <= 0) throw new Error('图集帧范围无效。');
  const cropped = surface(pieceWidth, pieceHeight);
  cropped.context.drawImage(image, left, top, pieceWidth, pieceHeight, 0, 0, pieceWidth, pieceHeight);
  const rotated = rotate(cropped.canvas, descriptor.rotation || 'none');
  const [canvasWidth, canvasHeight] = descriptor.canvas || [rotated.width, rotated.height];
  const [offsetX, offsetY] = descriptor.offset || [0, 0];
  const staged = surface(canvasWidth, canvasHeight);
  if (descriptor.offset || descriptor.canvas) staged.context.drawImage(rotated, offsetX, offsetY);
  else staged.context.drawImage(rotated, 0, 0);
  const flipped = surface(canvasWidth, canvasHeight);
  flipped.context.translate(0, canvasHeight);
  flipped.context.scale(1, -1);
  flipped.context.drawImage(staged.canvas, 0, 0);
  const [targetWidth, targetHeight] = descriptor.target || [canvasWidth, canvasHeight];
  let result = surface(targetWidth, targetHeight);
  result.context.drawImage(flipped.canvas, 0, 0, targetWidth, targetHeight);
  let canvas = result.canvas;
  if (descriptor.stretchable) canvas = stretchable(canvas, descriptor.stretchable);
  if (descriptor.tint) canvas = tint(canvas, descriptor.tint);
  return canvas;
}

export async function spriteUrl(descriptor: SpriteDescriptor, asset: (file: string) => string) {
  const key = asset(descriptor.file) + '|' + JSON.stringify(descriptor);
  let pending = urls.get(key);
  if (!pending) {
    pending = renderSprite(descriptor, asset).then(canvas => new Promise<string>((resolve, reject) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(blob => blob ? resolve(URL.createObjectURL(blob)) : reject(new Error('图集帧渲染失败。')), 'image/png');
      } else resolve(canvas.toDataURL('image/png'));
    }));
    urls.set(key, pending);
  }
  try { return await pending; }
  catch (error) { urls.delete(key); throw error; }
}
