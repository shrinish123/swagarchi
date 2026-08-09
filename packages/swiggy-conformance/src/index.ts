/**
 * Public surface, for downstream test suites.
 *
 * `swiggy-kit` depends on this as a devDependency purely to load the golden
 * fixtures — real production responses, sanitized — so its normalizer is tested
 * against measurement rather than against our mock.
 */
export { loadFixture, loadFixtures, FIXTURE_DIR } from './record.js';
export type { Fixture } from './record.js';
export { READ_ONLY_TOOLS, FORBIDDEN_TOOLS, assertReadOnly } from './safety.js';
export { shapeOf, diffShapes, describeShape } from './shape.js';
export type { Shape, Finding } from './shape.js';
