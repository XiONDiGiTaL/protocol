export {
  INTELLIGENCE_MARKER,
  encodeIssueMarker,
  encodeStateMarker,
  parseStateMarker
} from '../../src/reporting.js';
export { INTELLIGENCE_REPORT_TITLE } from '../../src/intelligence.js';

// Kept as an explicit helper name for tests that build review history fixtures.
export function encodeStateMarkerUpdate(state: unknown): string {
  return `<!-- protocol:state:v1:${Buffer.from(JSON.stringify(state), 'utf8').toString('base64url')} -->`;
}
