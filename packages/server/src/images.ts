import type { ImageProcessor } from '@earendil-works/pi-durable/tools';

let processor: Promise<ImageProcessor> | undefined;

export const images: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    processor ??= import('@earendil-works/pi-durable/images/pi-images/node')
      .then(({ createNodePiImages }) => createNodePiImages({ idleMs: 5_000 }));
    return (await processor).prepare(bytes, mimeType, limits);
  }
};
