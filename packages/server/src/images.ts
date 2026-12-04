import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';

let processor: ReturnType<typeof createNodePiImages> | undefined;

export const images: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    processor ??= createNodePiImages({ idleMs: 5_000 });
    return (await processor).prepare(bytes, mimeType, limits);
  }
};
