/**
 * A deterministic, read-only lookup shared by the extension, tool-search and MCP tests.
 * The answer to the fixture task is only in this table, so a finished task proves that the lookup ran.
 */
export const table = Object.freeze({
  'valve-17': {bin: 'C4', torque_nm: 42},
  'valve-18': {bin: 'C5', torque_nm: 38},
  'gasket-3': {bin: 'A1', torque_nm: 0},
});
export const description = 'Look up the storage bin and tightening torque of one part.';
export const parameters = {type: 'object', properties: {part: {type: 'string', description: 'Part number, for example valve-17'}}, required: ['part'], additionalProperties: false};
export const task = {question: 'Which bin holds valve-17, and what is its torque?', answer: 'C4, 42 Nm'};
export function lookup(part) {
  if (!Object.hasOwn(table, part)) throw new Error(`unknown part ${part}`);
  return JSON.stringify({part, ...table[part]});
}
/** The same lookup as a native Pi tool. */
export const lookupTool = (calls = []) => ({name: 'lookup_part', label: 'lookup_part', description, parameters,
  execute: async (_id, {part}) => { calls.push(part); return {content: [{type: 'text', text: lookup(part)}], details: {}}; }});
