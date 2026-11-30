import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/browser', timeout: 45_000,
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], colorScheme: 'light' } },
    { name: 'mobile', use: { ...devices['Pixel 7'], colorScheme: 'dark' } }
  ]
});
