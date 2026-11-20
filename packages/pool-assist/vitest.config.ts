import * as path from 'path';
import { defineConfig } from 'vitest/config';

// The tests use njsPC's real shared functions (test/helpers/setup.ts); njsPC's modules read their config from the working folder at load, so the
// tests run from the repo root as njsPC's own do.
process.chdir(path.resolve(__dirname, '../..'));

// The bench's local-time checks (10:00 and 22:00) and the sun tests use New York, as njsPC's own tests do.
process.env.TZ = 'America/New_York';

export default defineConfig({
    test: {
        root: __dirname,
        include: ['test/**/*.test.ts'],
        setupFiles: ['test/helpers/setup.ts'],
        environment: 'node',
        fileParallelism: false,
        testTimeout: 5000,
    },
});
