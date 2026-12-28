import type { RhoMethod } from './contracts/contract.generated.js';

// Give the service time to return partial coverage or an explicit provider error
// rather than losing it to a simultaneous browser/Agent transport timeout.
export function requestTimeout(method: RhoMethod): number {
  switch (method) {
    case 'zotero.search': return 45_000; // 30 s cold search
    case 'zotero.export': return 90_000; // 30 s MCP + 45 s desktop export
    case 'zotero.analysis.page': return 110_000; // search + up to 8 waves of 4 details
    default: return 30_000;
  }
}
