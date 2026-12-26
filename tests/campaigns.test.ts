import {type ChildProcess, spawn} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {canonical, type Json, type Obj} from '../src/contracts.js';
import {type CampaignUi, Campaigns, changedLines} from '../src/interactive-campaigns.js';
import {type CommandReply, type CommandResult, OperatorCommands, remoteCommands, unproven} from '../src/operator-commands.js';
import {hash, loadProfile} from '../src/profile.js';
import {optimizerIdentity} from '../src/versions.js';
import {featureProfile} from './support/features.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true}); });
const temporary = async (): Promise<string> => { const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'millforge-campaigns-'))); roots.push(root); return root; };
const save = async (file: string, value: unknown): Promise<void> => { await fs.mkdir(path.dirname(file), {recursive: true}); await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value) + '\n'); };
const load = async (file: string): Promise<Obj> => JSON.parse(await fs.readFile(file, 'utf8')) as Obj;
const ok = (value: Obj): CommandResult => ({code: 0, stdout: JSON.stringify(value) + '\n', stderr: ''});
const failed = (code: string, message: string, exit = 2): CommandResult => ({code: exit, stdout: '', stderr: JSON.stringify({code, message}) + '\n'});

/** One dialog that the test expects, and the operator's answer. `null` is Escape. */
type Answer = [title: RegExp, answer: string | null];
interface Fixture {status?: string; report?: string | null; codemode?: boolean; instructions?: string; purpose?: string; dispatched?: string; defaultPi?: boolean}

/** A campaign's files as the optimizer leaves them, and an optimizer that only records what it is asked. */
async function fixture({status = 'prepared', report = null, codemode = false, instructions = 'Follow the fixture.\nAnswer in one line.', purpose = 'search', dispatched = status, defaultPi = true}: Fixture = {}) {
  const root = await temporary(), dir = path.join(root, 'campaign'), destination = path.join(root, 'adopted');
  const profile = {...featureProfile('http://127.0.0.1:9'), schema: 'millforge-profile/v2', runtime: {pi_version: '1.4.0', binding_version: 2}} as unknown as Obj & {tools: string[]};
  await save(path.join(dir, 'profiles/baseline/profile.json'), profile);
  await save(path.join(dir, 'candidates/composed/profile.json'), {...profile, instructions});
  const {digest: baseline} = await loadProfile(path.join(dir, 'profiles/baseline')), {digest: candidate} = await loadProfile(path.join(dir, 'candidates/composed'));
  await save(path.join(dir, 'inputs/task.json'), {schema: 'millforge-optimization-task/v1', task: 'Name the torque.', context: []});
  const budget = {max_model_requests: 12, max_tool_calls: 24, max_work_items: 7, elapsed_seconds: 600};
  const campaign = {campaign_id: 'valves', owner_id: 'owner', purpose, baseline: {profile_path: 'profiles/baseline', profile_digest: baseline}, target: {profile_schema: codemode ? 'millforge-profile/v3' : 'millforge-profile/v2'},
    mutable_fields: ['/instructions'], budget, execution: {proposal_execution: {kind: 'podman'}}, adoption_destination: destination}, digest = hash(canonical(campaign as unknown as Json));
  await save(path.join(dir, 'campaign.json'), campaign);
  await save(path.join(dir, 'work-map.json'), {campaign_digest: digest, slots: Array.from({length: 7}, () => ({}))});
  const run = (pass: boolean) => ({status: 'completed', checks: [{check_id: 'a', pass: true}, {check_id: 'b', pass}], metrics: {model_requests: 2, tool_calls: 1, elapsed_ms: 1500}});
  if (report) await save(path.join(dir, 'report.json'), {campaign_digest: digest, baseline_digest: baseline, candidate_digests: {composed: candidate}, recommendation: report, reason: 'Preferred matched checks', protection_scope: 'deployed',
    observations: {runs: {baseline: run(false), general: null, composed: run(true)}}});
  const calls: string[][] = [], replies: Record<string, (args: Record<string, string>) => Promise<CommandResult> | CommandResult> = {
    inspect: () => ok({campaign_id: 'valves', status, dispatch_status: dispatched, recommendation: report}),
    adopt: async args => { const approval = await load(args.approval!); await fs.mkdir(args.destination!); await save(path.join(args.destination!, 'adoption.json'), approval); if (approval.decision === 'adopt') await fs.copyFile(path.join(dir, 'candidates/composed/profile.json'), path.join(args.destination!, 'profile.json')); return ok({decision: approval.decision!}); },
  };
  const cancelled: string[] = [], notes: string[] = [], shown: string[] = [], answers: Answer[] = [], states = new Map<string, string | undefined>();
  const answer = (title: string, options?: string[]): string | undefined => {
    shown.push(title);
    const [expected, value] = answers.shift() ?? [/^no dialog is expected$/, null];
    expect(title).toMatch(expected);
    if (value !== null && options) expect(options).toContain(value);
    return value ?? undefined;
  };
  const ui = {select: async (title: string, options: string[]) => answer(title, options), input: async (title: string) => answer(title), editor: async (title: string, content?: string) => { shown.push(content!); return answer(title); },
    notify: (message: string) => { notes.push(message); }, setStatus: (key: string, value: string | undefined) => { states.set(key, value); }} as unknown as CampaignUi;
  const campaigns = new Campaigns({cwd: root, home: path.join(root, 'home'), profileDir: path.join(dir, 'profiles/baseline'), profileDigest: baseline, defaultPi, commands: {run: args => {
    calls.push(args);
    const command = args[1]!, named = Object.fromEntries(args.slice(2).flatMap((value, index, all) => value.startsWith('--') ? [[value.slice(2), all[index + 1]!]] : []));
    return {done: Promise.resolve(replies[command]!(named)), cancel: () => { cancelled.push(command); }};
  }}});
  campaigns.ui = ui;
  const open = async (...given: Answer[]): Promise<void> => { answers.push(...given); await campaigns.open(dir); expect(answers).toEqual([]); };
  return {root, dir, destination, digest, campaign, profile, candidate, campaigns, decision: async () => path.join(`${dir}-approvals`, `decision-${hash(await fs.readFile(path.join(dir, 'report.json'))).slice(0, 16)}.json`), calls, replies, cancelled, notes, shown, answers, states, open, commands: () => calls.map(args => args[1])};
}
const overview = /^Campaign valves in /;

describe('a campaign in the terminal UI', () => {
  it('starts only after the operator types its name, and can be cancelled', async () => {
    const seen = await fixture();
    let end!: (result: CommandResult) => void, approval: Obj = {};
    seen.replies.run = async args => { approval = await load(args.approval!); return new Promise(resolve => { end = resolve; }); };
    await seen.open([overview, 'Start it…'], [/needs the approval of its owner, owner/, 'Approve it here'], [/12 model requests.*\nType valves/, 'valve'], [overview, null]);
    expect(seen.commands()).toEqual(['inspect', 'inspect']);
    expect(await fs.readdir(seen.root)).not.toContain('campaign-approvals');
    await seen.open([overview, 'Start it…'], [/needs the approval/, 'Approve it here'], [/Type valves/, 'valves']);
    await expect.poll(() => approval).toMatchObject({schema: 'millforge-optimization-authority/v1', owner_id: 'owner', campaign_id: 'valves', campaign_digest: seen.digest, execution_root: seen.dir, budget: seen.campaign.budget});
    expect(Date.parse(String(approval.expires_at)) - Date.now()).toBeGreaterThan(600_000);
    expect(seen.states.get('millforge-campaign')).toMatch(/valves running/);
    // While it runs, its saved state is not asked for, and nothing else can start.
    const before = seen.calls.length;
    await seen.open([/It is running/, 'Cancel the campaign'], [/cannot be started again/, 'Keep it running']);
    expect(seen.cancelled).toEqual([]);
    await seen.open([/It is running/, 'Cancel the campaign'], [/cannot be started again/, 'Cancel the campaign']);
    await seen.open([/It is stopping/, 'Back']);
    expect(seen.cancelled).toEqual(['run']); expect(seen.calls.length).toBe(before);
    end({code: 130, stdout: '{"status":"cancelled"}\n', stderr: ''});
    await expect.poll(() => seen.notes.at(-1)).toMatch(/^Campaign valves ended: cancelled\./);
    expect(seen.states.get('millforge-campaign')).toBeUndefined();
  });

  it('accepts an approval file from its owner, after a confirmation', async () => {
    const seen = await fixture(), file = path.join(seen.root, 'approval.json');
    seen.replies.run = () => ok({status: 'completed'});
    await seen.open([overview, 'Start it…'], [/needs the approval/, 'Use an approval file'], [/Approval file/, 'missing.json'], [overview, 'Back']);
    expect(seen.notes).toEqual([expect.stringMatching(/not a readable approval/)]);
    const budget = {max_model_requests: 9, max_tool_calls: 8, elapsed_seconds: 7}, given = {campaign_digest: seen.digest, budget, expires_at: '2027-01-01T00:00:00Z'};
    await save(file, {...given, campaign_digest: 'd'.repeat(64)});
    await seen.open([overview, 'Start it…'], [/needs the approval/, 'Use an approval file'], [/Approval file/, 'approval.json'], [overview, 'Back']);
    expect(seen.notes.at(-1)).toMatch(/approves another campaign\. valves was not started/); expect(seen.commands()).not.toContain('run');
    await save(file, given);
    let used: Obj = {};
    seen.replies.run = async args => { used = await load(args.approval!); return ok({status: 'completed'}); };
    await seen.open([overview, 'Start it…'], [/needs the approval/, 'Use an approval file'], [/Approval file/, 'approval.json'], [/allows 9 model requests, 8 tool calls and 7 seconds, until 2027/, 'Start valves']);
    await expect.poll(() => used).toEqual(given);
    // It runs with a copy of what was shown.
    expect(seen.calls.at(-1)!.at(-1)).toMatch(/campaign-approvals\/run-\d+\.json$/);
  });

  it('is only shown when it was interrupted, or needs another route', async () => {
    const interrupted = await fixture({status: 'uncertain'});
    await interrupted.open([/no final record.*cannot be started again/, 'Back']);
    const codemode = await fixture({codemode: true});
    await codemode.open([/only from the command line/, 'Back']);
    expect([...interrupted.commands(), ...codemode.commands()]).toEqual(['inspect', 'inspect']);
  });

  it('is compared and adopted once, by the operator', async () => {
    const seen = await fixture({status: 'completed', report: 'composed'});
    await seen.open([/composed: completed, 2 of 2 checks passed, 2 requests, 1 tool calls, 1\.5 s\nRecommendation: composed/, 'Show the changes of composed'], [/Changes of composed/, null],
      [overview, 'Adopt composed…'], [/^Adopt composed\?/, 'Back'], [overview, 'Back']);
    expect(seen.shown[1]).toBe('instructions\n+ Answer in one line.');
    expect(seen.commands()).not.toContain('adopt');
    await seen.open([overview, 'Adopt composed…'], [/Destination: .*adopted\nEvidence: .*evidence\.json.*\nProfile digest: .*\n\ninstructions\n\+ Answer in one line\.$/, 'Adopt composed'], [/Adopted in .*adopted\.$/, 'Back']);
    expect(await load(await seen.decision())).toEqual({schema: 'millforge-optimization-adoption/v1', owner_id: 'owner', campaign_id: 'valves', campaign_digest: seen.digest,
      report_digest: hash(await fs.readFile(path.join(seen.dir, 'report.json'))), candidate_digest: seen.candidate, destination: seen.destination, expected_preimage: 'absent', decision: 'adopt', retention: 'task_specific', library_entry: null});
    // The adopted profile can then be chosen for new sessions.
    const profile = (await load(path.join(seen.dir, 'candidates/composed/profile.json')));
    seen.replies.show = () => ok({profile, digest: seen.candidate}); seen.replies.select = () => ok({path: seen.destination});
    await seen.open([/Adopted in/, 'Use the adopted profile for new sessions'], [/features r1 in .*\n.*\n.*\nThis session keeps its profile/, 'Use it for new sessions']);
    expect(seen.commands().filter(name => name === 'adopt')).toHaveLength(1);
    expect(seen.calls.at(-1)).toEqual(['profile', 'select', seen.destination]);
    expect(seen.notes.at(-1)).toMatch(/^New sessions use .*adopted/);
  });

  it('can be declined, and then offers no other decision', async () => {
    const seen = await fixture({status: 'completed', report: 'composed'});
    await fs.mkdir(seen.destination);
    await seen.open([overview, 'Keep the current profile and decline…'], [/already exists/, 'Another directory'], [/New directory/, 'declined'], [/Destination: .*declined\n/, 'Decline']);
    await seen.open([/Declined\. The decision is recorded in .*declined\.$/, 'Back']);
    expect(seen.commands().filter(name => name === 'adopt')).toHaveLength(1);
  });

  it('finishes an interrupted decision and does not make a second one', async () => {
    const seen = await fixture({status: 'completed', report: 'composed'}), adopt = seen.replies.adopt!, decision = await seen.decision();
    // The session ended after the decision was saved.
    seen.replies.adopt = async () => { await fs.mkdir(seen.destination); return failed('IO_ERROR', 'gone'); };
    await seen.open([overview, 'Adopt composed…'], [/^Adopt/, 'Adopt composed']);
    const saved = await fs.readFile(decision, 'utf8');
    await seen.open([/interrupted while .* was written, or another terminal is recording it\./, 'Back']);
    await fs.rmdir(seen.destination);
    seen.replies.adopt = adopt;
    await seen.open([/was interrupted, or another terminal is recording it\. Nothing is in/, 'Finish the decision to adopt'], [/Adopted in/, 'Back']);
    expect(await fs.readFile(decision, 'utf8')).toBe(saved);
    // The session ended, but the adoption went on and was finished. Reading it once keeps it finished.
    const late = await fixture({status: 'completed', report: 'composed'}), whole = late.replies.adopt!;
    late.replies.adopt = async args => { await whole(args); return {code: null, stdout: '', stderr: ''}; };
    await late.open([overview, 'Adopt composed…'], [/^Adopt/, 'Adopt composed']);
    await late.open([/Adopted in/, 'Back']);
    await fs.rename(late.destination, path.join(late.root, 'moved'));
    await late.open([/is no longer there/, 'Back']);
    // An unknown end keeps the decision, also when nothing was written.
    const lost = await fixture({status: 'completed', report: 'composed'});
    lost.replies.adopt = () => ({code: null, stdout: '', stderr: ''});
    await lost.open([overview, 'Adopt composed…'], [/^Adopt/, 'Adopt composed']);
    lost.replies.adopt = () => failed('IO_ERROR', 'a moment of trouble');
    await lost.open([/Nothing is in/, 'Finish the decision to adopt']);
    await lost.open([/Nothing is in/, 'Back']);
    // A refusal that wrote nothing is no decision.
    const refused = await fixture({status: 'completed', report: 'composed'});
    refused.replies.adopt = () => failed('INVALID_INPUT', 'stale adoption report');
    await refused.open([overview, 'Adopt composed…'], [/^Adopt/, 'Adopt composed']);
    expect(refused.notes).toEqual(['Harness²: stale adoption report (INVALID_INPUT)']);
    await refused.open([overview, 'Back']);
    expect(await fs.readdir(path.join(refused.root, 'campaign-approvals'))).toEqual([]);
  });

  it('keeps a decision when its directory is moved, and forgets it for another campaign in the same place', async () => {
    const seen = await fixture({status: 'completed', report: 'composed'});
    await seen.open([overview, 'Adopt composed…'], [/^Adopt/, 'Adopt composed'], [/Adopted in/, 'Back']);
    // A changed copy is not called the adopted profile.
    await save(path.join(seen.destination, 'profile.json'), {...seen.profile, instructions: 'Changed later.'});
    await seen.open([/Adopted in/, 'Use the adopted profile for new sessions']);
    expect(seen.notes.at(-1)).toMatch(/was changed after it was adopted/);
    await fs.rm(path.join(seen.destination, 'profile.json'));
    await seen.open([/Adopted in/, 'Use the adopted profile for new sessions']);
    expect(seen.notes.at(-1)).toMatch(/was changed after it was adopted/);
    await fs.rename(seen.destination, path.join(seen.root, 'moved'));
    await seen.open([/Adopted\. The record was written to .*adopted and is no longer there\./, 'Back']);
    expect(seen.commands().filter(name => name === 'adopt')).toHaveLength(1);
    const report = await load(path.join(seen.dir, 'report.json'));
    await save(path.join(seen.dir, 'report.json'), {...report, reason: 'Another run'});
    await seen.open([/Another run/, 'Adopt composed…'], [/^Adopt/, 'Back'], [overview, 'Back']);
  });

  it('decides only a completed search', async () => {
    const cancelled = await fixture({status: 'cancelled', report: 'inconclusive'}), uncertain = await fixture({status: 'uncertain', report: 'inconclusive'});
    await cancelled.open([/It ended: cancelled\..*\n[^]*Recommendation: none\nIt cannot be started again\.$/, 'Back']);
    await uncertain.open([/may still run\. Their end was not confirmed\.$/, 'Back']);
    const unclear = await fixture({status: 'failed', dispatched: 'completed', report: 'inconclusive'});
    await unclear.open([/It ended: completed, without a clear result\./, 'Keep the current profile and decline…'], [/^Decline\?/, 'Decline']);
    expect((await load(await unclear.decision())).candidate_digest).toBeNull();
    const validation = await fixture({status: 'completed', report: 'baseline', purpose: 'baseline_validation'});
    await validation.open([/there is nothing to adopt/, 'Back']);
    for (const {campaigns, shown} of [cancelled, uncertain, validation]) { expect(shown).toHaveLength(1); expect(campaigns).toBeDefined(); }
  });

  it('is adopted under the real path of an existing directory', async () => {
    const seen = await fixture({status: 'completed', report: 'composed'});
    await fs.mkdir(path.join(seen.root, 'real')); await fs.symlink('real', path.join(seen.root, 'link'));
    await seen.open([overview, 'Adopt composed…'], [/^Adopt/, 'Another directory'], [/New directory/, 'none/adopted'], [/Destination: .*\/adopted\n/, 'Another directory'], [/New directory/, 'link/adopted'], [/Destination: .*\/real\/adopted\n/, 'Adopt composed'], [/Adopted in .*\/real\/adopted\./, 'Back']);
    expect(seen.notes[0]).toMatch(/none does not exist\. Create it first/);
  });

  it('is approved only as it was shown', async () => {
    const seen = await fixture();
    let approval: Obj = {};
    seen.replies.run = async args => { approval = await load(args.approval!); return failed('INVALID_INPUT', 'approval mismatch'); };
    // Another campaign takes the place while the operator reads the first.
    seen.replies.inspect = async () => { await save(path.join(seen.dir, 'campaign.json'), {...seen.campaign, budget: {...seen.campaign.budget, max_model_requests: 35}}); return ok({status: 'prepared', dispatch_status: 'prepared', recommendation: null}); };
    await seen.open([/at most 12 model requests/, 'Start it…'], [/needs the approval/, 'Approve it here'], [/allows 12 model requests/, 'valves']);
    await expect.poll(() => seen.notes.at(-1)).toMatch(/^Campaign valves was not started from here: approval mismatch/);
    expect(approval).toMatchObject({campaign_digest: seen.digest, budget: {max_model_requests: 12}});
    // An unused approval is not kept. A campaign whose records differ is not shown.
    expect(await fs.readdir(path.join(seen.root, 'campaign-approvals'))).toEqual([]);
    await seen.open();
    expect(seen.notes.at(-1)).toMatch(/its records belong to different campaigns/);
  });

  it('says so when another terminal started it first', async () => {
    const seen = await fixture();
    seen.replies.run = async () => { await save(path.join(seen.dir, 'run.json'), {authority_sha256: 'e'.repeat(64)}); return failed('INVALID_INPUT', 'campaign already started'); };
    await seen.open([overview, 'Start it…'], [/needs the approval/, 'Approve it here'], [/Type valves/, 'valves']);
    await expect.poll(() => seen.notes.at(-1)).toMatch(/was not started from here: campaign already started/);
    expect(await fs.readdir(path.join(seen.root, 'campaign-approvals'))).toEqual([]);
  });

  it('needs the default Pi', async () => {
    const seen = await fixture({defaultPi: false});
    await seen.open(); await seen.campaigns.menu('commands');
    expect(seen.calls).toEqual([]); expect(seen.notes).toEqual([expect.stringMatching(/need the default Pi/), expect.stringMatching(/need the default Pi/)]);
  });

  it('is prepared for another profile that fits its route', async () => {
    const seen = await fixture(), authored = path.join(seen.root, 'authored'), file = path.join(authored, 'campaign.json'), author = async (value: Obj): Promise<void> => save(file, value);
    const skill = 'Check twice.', assets = [{path: 'notes.md', sha256: hash(skill), kind: 'context'}];
    await save(path.join(authored, 'own/profile.json'), {...seen.profile, profile_id: 'own'});
    await save(path.join(seen.root, 'other/profile.json'), {...seen.profile, profile_id: 'other', assets}); await save(path.join(seen.root, 'other/notes.md'), skill);
    await save(path.join(seen.root, 'elsewhere/profile.json'), {...seen.profile, model: {...(seen.profile as unknown as {model: Obj}).model, base_url: 'http://127.0.0.1:10'}});
    const source = {...seen.campaign, baseline: {profile_path: 'own', profile_digest: 'a'.repeat(64)}, proposal_profile: {profile_path: 'proposer', profile_digest: 'b'.repeat(64)}, task: {id: 't', input_dir: 'inputs', evaluator_path: 'evaluator'}, library: null, bindings: {occurrence: 1},
      assets: [{path: 'notes.md', kind: 'context', sha256: 'c'.repeat(64)}, {path: 'gone.md', kind: 'context', sha256: 'c'.repeat(64)}], allowed_tools: [...seen.profile.tools, 'bash']} as unknown as Obj;
    await author(source);
    seen.replies.prepare = () => failed('INVALID_INPUT', 'evaluator changed');
    const ask = async (...given: Answer[]): Promise<void> => { seen.answers.push([/bounded campaign/, 'Prepare a campaign'], [/Campaign file/, 'authored/campaign.json'], ...given); await seen.campaigns.menu(''); expect(seen.answers).toEqual([]); };
    await ask([/Which profile/, 'Another profile directory'], [/Directory of the profile/, 'elsewhere']);
    expect(seen.notes.at(-1)).toMatch(/model, endpoint or sign-in differs/);
    await author({...source, library: {path: 'library', digest: 'd'.repeat(64)}});
    await ask([/Which profile/, 'Another profile directory'], [/Directory of the profile/, 'other']);
    expect(seen.notes.at(-1)).toMatch(/uses a library/);
    await author(source);
    await ask([/Which profile/, 'Another profile directory'], [/Directory of the profile/, 'other'], [/other than valves/, 'valves']);
    expect(seen.calls).toEqual([]);
    let derived: Obj = {};
    seen.replies.prepare = async args => { derived = await load(args.campaign!); return failed('INVALID_INPUT', 'evaluator changed'); };
    await ask([/Which profile/, 'Another profile directory'], [/Directory of the profile/, 'other'], [/other than valves/, 'valves-2'], [/New directory/, 'second']);
    expect(derived).toEqual({...source, campaign_id: 'valves-2', baseline: {profile_path: path.join(seen.root, 'other'), profile_digest: (await loadProfile(path.join(seen.root, 'other'))).digest}, proposal_profile: {profile_path: path.join(authored, 'proposer'), profile_digest: 'b'.repeat(64)},
      task: {id: 't', input_dir: path.join(authored, 'inputs'), evaluator_path: path.join(authored, 'evaluator')}, bindings: null, assets, allowed_tools: seen.profile.tools});
    // The optimizer refused it, so the derived file is not left behind.
    expect(await fs.readdir(seen.root)).not.toContain('second.campaign.json');
    await author({...source, target: {profile_schema: 'millforge-profile/v3'}});
    await ask();
    expect(seen.notes.at(-1)).toMatch(/only from the command line/);
  });

  it('names the extensions of a profile before it is chosen, and a session profile that has changed', async () => {
    const seen = await fixture();
    seen.replies.show = () => ok({profile: {...seen.profile, schema: 'millforge-profile/v8', capabilities: {extensions: ['pi-tool-search/v1'], packages: []}, tool_search: {deferred: ['bash']}}});
    seen.answers.push([/Tools: read\nExtension: pi-tool-search\/v1 \{"deferred":\["bash"\]\}\nThe terminal UI cannot open this profile/, 'Back']);
    await seen.campaigns.select(seen.root);
    // Long settings are shortened, and an older extension has none.
    seen.replies.show = () => ok({profile: {...seen.profile, schema: 'millforge-profile/v8', capabilities: {extensions: ['millforge-reviewer/v1'], packages: []}, reviewer: {instructions: 'x'.repeat(5000)}}});
    seen.answers.push([/Extension: millforge-reviewer\/v1 \{"instructions":"x{100,200}…\nThe terminal/, 'Back']);
    await seen.campaigns.select(seen.root);
    seen.replies.show = () => ok({profile: {...seen.profile, schema: 'millforge-profile/v5', capabilities: {extensions: ['python-exec/v1'], packages: []}}});
    seen.answers.push([/Extension: python-exec\/v1\nThe terminal/, 'Back']);
    await seen.campaigns.select(seen.root);
    await save(path.join(seen.root, 'campaign.json'), {...seen.campaign, library: null, baseline: {profile_path: 'own'}});
    await save(path.join(seen.root, 'own/profile.json'), {...seen.profile, profile_id: 'own'});
    await save(path.join(seen.dir, 'profiles/baseline/profile.json'), {...seen.profile, revision: 2});
    seen.answers.push([/bounded campaign/, 'Prepare a campaign'], [/Campaign file/, 'campaign.json'], [/Which profile/, 'The one of this session: features r2, changed since the session opened'], [/other than valves/, null]);
    await seen.campaigns.menu('');
    expect(seen.answers).toEqual([]);
  });

  it('explains a missing or different optimizer and accepts the path of another one', async () => {
    const seen = await fixture(), inspect = seen.replies.inspect!;
    seen.replies.inspect = args => args['optimizer-bin'] === '/opt/right' ? inspect(args) : args['optimizer-bin'] ? failed('OPTIMIZER_INCOMPATIBLE', 'optional optimizer protocol is incompatible') : failed('OPTIMIZER_UNAVAILABLE', 'missing');
    await seen.open([/not installed here.*\n.*0\.1\.3/, 'Back']);
    await seen.open([/not installed here/, 'Give the path of its executable'], [/Path of millforge-optimize/, '/opt/wrong'], [/cannot be used: optional optimizer protocol is incompatible/, 'Give the path of its executable'], [/Path of/, '/opt/right'], [overview, 'Back']);
    expect(seen.calls.at(-1)).toEqual(['optimize', 'inspect', '--campaign', seen.dir, '--optimizer-bin', '/opt/right']);
  });

  it('is prepared from the menu, and shows no control characters of a candidate', async () => {
    const seen = await fixture({status: 'completed', report: 'composed', instructions: 'Follow \u001b[2Jthis.\u202e'});
    seen.replies.prepare = () => ok({campaign_id: 'valves'});
    await save(path.join(seen.root, 'home/campaign.json'), {...seen.campaign, baseline: {profile_path: '../campaign/profiles/baseline'}});
    seen.answers.push([/bounded campaign/, 'Prepare a campaign'], [/Campaign file/, '~/campaign.json'], [/Which profile/, 'The one of the campaign file: features r1'], [/New directory/, 'campaign'], [overview, 'Show the changes of composed'], [/Changes/, null], [overview, null]);
    await seen.campaigns.menu('commands');
    expect(seen.calls[0]).toEqual(['optimize', 'prepare', '--campaign', path.join(seen.root, 'home/campaign.json'), '--output', seen.dir]);
    expect(seen.shown.find(item => item.startsWith('instructions'))).toBe('instructions\n- Follow the fixture.\n+ Follow \ufffd[2Jthis.\ufffd');
  });

  it('compares texts by their lines', () => {
    expect(changedLines('a\nb\nc\nd', 'a\nx\nc\ny\nd')).toEqual(['- b', '+ x', '  c', '+ y']);
    expect(changedLines('same', 'same')).toEqual([]);
  });
});

describe('the commands that the launcher runs', () => {
  /** An optimizer that writes its process ID and then waits for a signal. */
  async function optimizer(root: string, version: string = optimizerIdentity.version): Promise<string> {
    const file = path.join(root, `optimize-${version}`);
    await save(file, `#!${process.execPath}\nif(process.argv[2]==='protocol')console.log(JSON.stringify(${JSON.stringify({...optimizerIdentity, version})}));\n` +
      `else{require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'pid'))},String(process.pid));process.on('SIGTERM',()=>{console.log('{"status":"cancelled"}');process.exit(130);});setInterval(()=>{},1000);}\n`);
    await fs.chmod(file, 0o755);
    return file;
  }
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const started = async (root: string): Promise<number> => { let pid = 0; await expect.poll(async () => { pid = Number(await fs.readFile(path.join(root, 'pid'), 'utf8').catch(() => 0)); return pid; }, {timeout: 15000}).toBeGreaterThan(0); return pid; };
  // The built module finds the built CLI beside it.
  const built = path.resolve('dist/node/src/operator-commands.js');
  const owner = async (): Promise<{owned: OperatorCommands; commands: ReturnType<typeof remoteCommands>}> => {
    const {OperatorCommands: Owned} = await import(built) as {OperatorCommands: typeof OperatorCommands};
    const owned: OperatorCommands = new Owned((reply: CommandReply) => commands.receive(reply), {PATH: '/nonexistent', HOME: '/nonexistent'}), commands = remoteCommands(message => owned.handle(message));
    return {owned, commands};
  };

  it('refuses everything but the known ones, and reports a missing or different optimizer', async () => {
    const root = await temporary(), {commands} = await owner(), other = await optimizer(root, '9.9.9');
    const outcomes = await Promise.all([['run', '--profile', root], ['optimize', 'assess'], ['optimize', 'inspect', '--campaign', root, '--base-bin', root], ['profile', 'show', '--help'], ['optimize', 'inspect', '--campaign', root], ['optimize', 'inspect', '--campaign', root, '--optimizer-bin', other]].map(args => commands.run(args).done));
    expect(outcomes.map(item => [item.code, (JSON.parse(item.stderr) as Obj).code])).toEqual([[2, 'INVALID_INPUT'], [2, 'INVALID_INPUT'], [2, 'INVALID_INPUT'], [2, 'INVALID_INPUT'], [2, 'OPTIMIZER_UNAVAILABLE'], [2, 'OPTIMIZER_INCOMPATIBLE']]);
  }, 30000);

  it('cancels a campaign, and joins it when the session ends', async () => {
    const root = await temporary(), {owned, commands} = await owner(), args = ['optimize', 'run', '--campaign', root, '--approval', root, '--optimizer-bin', await optimizer(root)];
    const first = commands.run(args), pid = await started(root);
    first.cancel();
    expect(await first.done).toMatchObject({code: 130, stdout: '{"status":"cancelled"}\n'});
    expect(alive(pid)).toBe(false);
    await fs.rm(path.join(root, 'pid'));
    const second = commands.run(args), next = await started(root);
    expect(await owned.close(new Promise(() => {}))).toEqual({left: [], unproven: false});
    expect(await second.done).toMatchObject({code: 130}); expect(alive(next)).toBe(false);
    expect((await commands.run(['profile', 'show', root]).done).code).toBe(2);
  }, 30000);

  it('stops waiting for a campaign that does not end, and says when its end is unproven', async () => {
    const root = await temporary(), {owned, commands} = await owner(), file = await optimizer(root), stubborn = (await fs.readFile(file, 'utf8')).replace(/process\.on\('SIGTERM',.*?\}\);/, "process.on('SIGTERM',()=>{});");
    await fs.writeFile(file, stubborn);
    void commands.run(['optimize', 'run', '--campaign', root, '--approval', root, '--optimizer-bin', file]);
    const pid = await started(root), before = Date.now(), {left} = await owned.close(new Promise(resolve => setTimeout(resolve, 300)));
    expect(Date.now() - before).toBeLessThan(5000); expect(left).toHaveLength(1);
    process.kill(pid, 'SIGKILL');
    await expect.poll(() => alive(left[0]!), {timeout: 8000}).toBe(false);
    const result = (code: number | null, stdout = '', stderr = ''): CommandResult => ({code, stdout, stderr});
    expect([result(null), result(3), result(3, '{"status":"uncertain"}'), result(3, '{"status":"completed"}', '{"code":"OPTIMIZER_CLOSURE_UNCERTAIN"}')].map(unproven)).toEqual([true, true, true, true]);
    expect([result(130, '{"status":"cancelled"}'), result(3, '{"status":"completed"}'), result(2)].map(unproven)).toEqual([false, false, false]);
  }, 30000);

  it('knows that a command which was cancelled at once has started nothing', async () => {
    const root = await temporary(), {commands} = await owner(), command = commands.run(['optimize', 'run', '--campaign', root, '--approval', root, '--optimizer-bin', await optimizer(root)]);
    command.cancel();
    const result = await command.done;
    expect(result.code).toBe(143); expect(unproven(result)).toBe(false);
    expect(await fs.readdir(root)).not.toContain('pid');
  }, 30000);

  it('ends a campaign whose launcher was killed', async () => {
    const root = await temporary(), args = ['optimize', 'run', '--campaign', root, '--approval', root, '--optimizer-bin', await optimizer(root)];
    const launcher: ChildProcess = spawn(process.execPath, ['--input-type=module', '-e', `import {OperatorCommands} from ${JSON.stringify(built)}; new OperatorCommands(() => {}, process.env).handle(${JSON.stringify({command: 1, args})}); setInterval(() => {}, 1000);`], {stdio: 'ignore'});
    const pid = await started(root);
    launcher.kill('SIGKILL');
    await expect.poll(() => alive(pid), {timeout: 8000}).toBe(false);
  }, 30000);
});
