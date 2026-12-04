import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const chromePath = '/usr/bin/google-chrome';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  retries: 0,
  use: {
    headless: true,
    ...(fs.existsSync(chromePath) ? { launchOptions: { executablePath: chromePath } } : {})
  }
});
