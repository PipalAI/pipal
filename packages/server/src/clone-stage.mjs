// Runs offline in the project container. Only the new staging directory is mounted during git clone.
import { lstat, mkdir, rename, rm } from 'node:fs/promises';

const [action, stage, destination] = process.argv.slice(1);
try {
  if (action === 'discard') {
    await rm(stage, { recursive: true, force: true });
  } else {
    const existing = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) throw new Error('The destination already exists. Choose a new workspace directory.');
    if (action === 'prepare') await mkdir(stage, { mode: 0o700 });
    else if (action === 'publish') await rename(stage, destination);
    else throw new Error('Unknown clone operation.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
