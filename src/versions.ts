export const millforgeVersion = '0.2.3';
/** Millforge versions whose saved records each reader accepts. Adding a version here is a reader decision. */
export const recordProducers = {
  legacy: ['0.2.0', '0.2.1', '0.2.2'],
  ordinary: ['0.2.0', '0.2.1', '0.2.2', '0.2.3'],
  python: ['0.2.1', '0.2.2', '0.2.3'],
  pythonContext: ['0.2.2', '0.2.3'],
  pythonQuery: ['0.2.2', '0.2.3'],
  portable: ['0.2.3'],
} as const;
export const piVersion = '1.4.0';
/** Digests of the files Node can load from each released Pi 1.4.0 package. */
export const defaultPi = {
  '@earendil-works/pi-agent-core': '46c59bc746714d2c94ef3d7a2a70b9a1c2cd625e786a93d124b0aa814649e3fe',
  '@earendil-works/pi-ai': 'e130d5badf68b78f30ae6917d3058dcb3fb2b62a48766b69513908352b5eb3a0',
  '@earendil-works/pi-codemode': '0ce88f52221b12df9f5a148571719b19347bc8ed851a6dee475fbc95a8ae19ff',
  '@earendil-works/pi-coding-agent': '6ddbe0dbf71360f7ab54c6295e9a37b98ac054aac8becbd9a0bdca1cc6aea7d1',
  '@earendil-works/pi-mcp': '787459fb06d6bf39dd74b5b22451fb6989ca40655fbd5af503a06f0cd8c088bf',
  '@earendil-works/pi-telemetry': '2cd4737a9e703af2c1012eb4ae66b83054aa44a3b7f7fb11a2393b07369151e4',
  '@earendil-works/pi-tui': '4ae9f3b03c597fe0b99b8b40d6e4e69ab43574ba592e1084f4ec7cc6b5f0e374',
} as const;
/** The offline checks another Pi version must pass. No Pi version is named here. */
const ordinaryChecks = [
  'install.identity', 'generate.one-request', 'agent.repair', 'agent.tool-results', 'agent.arguments', 'agent.no-tools',
  'terminal.outcomes', 'request.controls', 'provider.failures', 'request.limit', 'invocation.cancel',
] as const;
export const conformanceSuite = {
  id: 'millforge-pi-conformance/v1',
  sha256: 'ffb3e00f8f40e175b8bc0d30460a1dbb58f478d94d400bf3422a9cd3ecdc507e',
  checks: {
    generate: ordinaryChecks,
    agent: ordinaryChecks,
    'openai-completions': ordinaryChecks,
    'anthropic-messages': [...ordinaryChecks, 'anthropic.generate', 'anthropic.agent'],
    'pinned-catalog': [...ordinaryChecks, 'catalog.binding'],
    tui: [...ordinaryChecks, 'tui.session'],
  },
} as const;
export const optimizerIdentity = {
  protocol: 'millforge-optimization/v1',
  package: '@millrace-ai/millforge-optimization',
  version: '0.1.3',
} as const;
