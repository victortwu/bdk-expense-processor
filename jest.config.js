module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
  },
  modulePathIgnorePatterns: ['<rootDir>/test/integration/'],
  // Count every Lambda source file (even ones no test imports) so untested handlers show as 0%.
  collectCoverageFrom: ['lambdas/**/*.ts'],
}
