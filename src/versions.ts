export const millforgeVersion = '0.2.2';
/** Millforge versions whose saved records each reader accepts. Adding a version here is a reader decision. */
export const recordProducers = {
  legacy: ['0.2.0', '0.2.1', '0.2.2'],
  ordinary: ['0.2.0', '0.2.1', '0.2.2', '0.2.3'],
  python: ['0.2.1', '0.2.2', '0.2.3'],
  pythonContext: ['0.2.2', '0.2.3'],
  pythonQuery: ['0.2.2', '0.2.3'],
} as const;
export const piVersion = '1.4.0';
export const optimizerIdentity = {
  protocol: 'millforge-optimization/v1',
  package: '@millrace-ai/millforge-optimization',
  version: '0.1.2',
} as const;
