import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: '@watchman/lan',
    include: ['**/*.test.ts'],
    environment: 'node',
  },
});
