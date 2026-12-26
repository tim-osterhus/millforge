/** Public Pi sessions with a scripted in-process model, for tests of the SDK behavior that Millforge relies on. */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type TranscriptContext} from '@earendil-works/pi-ai';
import * as pi from '@earendil-works/pi-coding-agent';
import type {Obj} from '../../src/contracts.js';

export type Call = [name: string, args: Obj];
export type Turn = string | Call[] | ((context: TranscriptContext) => string | Call[]);
const toolResults = (context: TranscriptContext) => context.messages.filter(message => message.role === 'toolResult');
export const resultText = (context: TranscriptContext): string => toolResults(context).at(-1)!.content.map(part => part.type === 'text' ? part.text : '').join('\n');

/** Runs one prompt. `declared` holds the tools of every request, as the model receives them. */
export async function converse(root: string, turns: Turn[], options: {tools: string[]; active?: string[]; customTools?: pi.ToolDefinition[]; extensions?: pi.ExtensionFactory[]; prompts?: string[]; compaction?: pi.CompactionSettings; contextWindow?: number}) {
  const faux = fauxProvider(options.contextWindow ? {models: [{id: 'faux', contextWindow: options.contextWindow, maxTokens: 1024}]} : {}), declared: {name: string; bytes: number}[][] = [], dir = path.join(root, 'agent');
  await fs.mkdir(dir, {recursive: true});
  faux.setResponses(turns.map((turn, index): FauxResponseStep => context => {
    declared.push(getCurrentTools(context.messages).map(tool => ({name: tool.name, bytes: Buffer.byteLength(JSON.stringify({name: tool.name, description: tool.description, parameters: tool.parameters}))})));
    const reply = typeof turn === 'function' ? turn(context) : turn;
    return typeof reply === 'string' ? fauxAssistantMessage(reply) : fauxAssistantMessage(reply.map(([name, args], at) => fauxToolCall(name, args, {id: `call-${index}-${at}`})), {stopReason: 'toolUse'});
  }));
  const modelRuntime = await pi.ModelRuntime.create({modelsPath: null, refreshOnCreate: false, allowModelNetwork: false}), settingsManager = pi.SettingsManager.inMemory({retry: {enabled: false}, compaction: options.compaction ?? {enabled: false}});
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.getModel().provider, 'none');
  const resourceLoader = new pi.DefaultResourceLoader({cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: (options.extensions ?? []).map((factory, index) => ({name: `fixture-${index}`, factory}))});
  await resourceLoader.reload();
  const {session} = await pi.createAgentSession({cwd: root, agentDir: dir, modelRuntime, model: faux.getModel(), tools: options.tools, customTools: options.customTools ?? [], resourceLoader, settingsManager, sessionManager: pi.SessionManager.inMemory(root)});
  try {
    session.setActiveToolsByName(options.active ?? options.tools);
    for (const prompt of options.prompts ?? ['Answer with the lookup.']) await session.prompt(prompt);
    const last = session.messages.at(-1)!;
    return {declared, names: declared.map(tools => tools.map(tool => tool.name).sort()), requests: faux.state.callCount,
      text: last.role === 'assistant' ? last.content.map(part => part.type === 'text' ? part.text : '').join('') : '',
      results: session.messages.filter(message => message.role === 'toolResult').map(message => ({name: message.toolName, failed: message.isError, text: message.content.map(part => part.type === 'text' ? part.text : '').join('\n')}))};
  } finally { session.dispose(); }
}
