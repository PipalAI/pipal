import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { expect, it, vi } from 'vitest';
import { photonImages } from '../src/uploads.ts';

vi.mock('@earendil-works/pi-durable/images/node', { spy: true });

it('creates a single Photon processor on demand with a five-second worker idle time', async () => {
  expect(createNodePhotonImages).not.toHaveBeenCalled();
  const images = photonImages();
  expect(photonImages()).toBe(images);
  await images;
  expect(createNodePhotonImages).toHaveBeenCalledExactlyOnceWith({ idleMs: 5_000 });
});
