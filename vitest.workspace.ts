/**
 * Two suites:
 *
 *   unit    — pure logic in plain node. Fast, no bindings. Most tests live here.
 *   workers — runs inside workerd with a real D1, for anything that touches
 *             storage, bindings, or the HTTP surface.
 */
export default ["./vitest.unit.config.ts", "./vitest.workers.config.ts"];
