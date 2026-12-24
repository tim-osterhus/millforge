// The optional package is independently installable, so it owns its package
// identity and the exact base pair it admits for new campaigns.
export const baseVersion = '0.2.3';
/** The optimizer released with each base that has protected evidence to read. */
export const pairedOptimizers: Readonly<Record<string, string>> = {'0.2.1': '0.1.1', '0.2.2': '0.1.2', '0.2.3': '0.1.3'};
export const piVersion = '1.4.0';
export const protocol = {
  protocol: 'millforge-optimization/v1',
  package: '@millrace-ai/millforge-optimization',
  version: '0.1.3',
} as const;
