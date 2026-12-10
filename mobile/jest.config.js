const NODE_TEST_MATCH = [
  '<rootDir>/src/domain/__tests__/**/*.test.[jt]s?(x)',
  '<rootDir>/src/db/__tests__/**/*.test.[jt]s?(x)',
  '<rootDir>/scripts/__tests__/**/*.test.[jt]s?(x)',
  '<rootDir>/src/sync/__tests__/**/*.test.[jt]s?(x)',
];

const NODE_TEST_IGNORE_IN_NODE = [
  '/node_modules/',
  '<rootDir>/src/db/__tests__/demo\\.test\\.ts$',
];

const NODE_TEST_IGNORE = [
  '/node_modules/',
  '<rootDir>/src/domain/__tests__/',
  '<rootDir>/src/db/__tests__/(?!demo\\.test\\.ts$)',
  '<rootDir>/scripts/__tests__/',
  '<rootDir>/src/sync/__tests__/',
];

const sharedMapper = {
  '^@/(.*)$': '<rootDir>/src/$1',
};

module.exports = {
  testTimeout: 30000,
  projects: [
    {
      displayName: 'node',
      testEnvironment: 'node',
      testMatch: NODE_TEST_MATCH,
      testPathIgnorePatterns: NODE_TEST_IGNORE_IN_NODE,
      moduleNameMapper: sharedMapper,
      transform: {
        '^.+\\.[jt]sx?$': ['babel-jest', { presets: ['babel-preset-expo'] }],
      },
    },
    {
      displayName: 'expo',
      preset: 'jest-expo',
      testPathIgnorePatterns: NODE_TEST_IGNORE,
      moduleNameMapper: sharedMapper,
      setupFiles: ['<rootDir>/jest.setup.js'],
    },
  ],
};
