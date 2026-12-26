/** Menus over the public `millforge optimize` commands. The optimizer owns a campaign, its records and every check of them. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {ExtensionUIContext} from '@earendil-works/pi-coding-agent';
import {canonical, type Json, type Obj, object, parseJson} from './contracts.js';
import {type ExtensionId, extensions} from './contracts-v9.js';
import {type CommandResult, type Commands, unproven} from './operator-commands.js';
import {hash, loadProfile, type LoadedProfile, regularFile, writeExclusive} from './profile.js';
import {optimizerIdentity} from './versions.js';

export type CampaignUi = Pick<ExtensionUIContext, 'select' | 'input' | 'editor' | 'notify' | 'setStatus'>;
export interface CampaignOptions {commands: Commands; cwd: string; home: string; profileDir: string; profileDigest: string; defaultPi: boolean}
interface Failure {code: string; message: string; exit: number | null}
type Outcome = {value: Obj; failure?: undefined} | {failure: Failure; value?: undefined};
interface Decision {approval: Obj; file: string | null; state: 'done' | 'moved' | 'unfinished' | 'incomplete'}

const back = 'Back';
const maxFile = 32 * 1024 * 1024;
const candidates = ['general', 'domain', 'composed'];
const text = (value: Json | undefined): string => typeof value === 'string' ? value : JSON.stringify(value ?? null);
/** A task or a candidate can hold any text. Its control characters must not reach the terminal. */
const visible = (value: string): string => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
/** A field of one line, so that a value cannot look like another field. */
const one = (value: Json | undefined): string => text(value).replace(/\s+/g, ' ');
const short = (line: string): string => line.length > 200 ? line.slice(0, 200) + '…' : line;
const lines = (...items: (string | false | null | undefined)[]): string => visible(items.filter(item => typeof item === 'string').join('\n'));
const count = (value: Json | undefined, unit: string): string => value === null || value === undefined ? `unknown ${unit}` : `${one(value)} ${unit}`;
async function json(file: string): Promise<Obj> { return object(parseJson(await regularFile(file, maxFile))); }
async function optional(file: string): Promise<Obj | null> {
  try { return await json(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function exists(file: string): Promise<boolean> { return fs.lstat(file).then(() => true, () => false); }
/** The optimizer creates a directory only under the real path of its parent. */
async function fresh(directory: string): Promise<string> { return path.join(await fs.realpath(path.dirname(directory)), path.basename(directory)); }

/** Removed and added lines around their common ones. Long texts keep only what differs between their equal ends. */
export function changedLines(before: string, after: string): string[] {
  const a = before.split('\n'), b = after.split('\n');
  let head = 0, tail = 0;
  while (head < Math.min(a.length, b.length) && a[head] === b[head]) head++;
  while (tail < Math.min(a.length, b.length) - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
  const left = a.slice(head, a.length - tail), right = b.slice(head, b.length - tail);
  if (left.length * right.length > 1_000_000) return [...left.map(line => `- ${line}`), ...right.map(line => `+ ${line}`)];
  const common = Array.from({length: left.length + 1}, () => new Uint32Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--) common[i]![j] = left[i] === right[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  const out: string[] = [];
  for (let i = 0, j = 0; i < left.length || j < right.length;) {
    if (i < left.length && j < right.length && left[i] === right[j]) { out.push(`  ${left[i]}`); i++; j++; }
    else if (j >= right.length || i < left.length && common[i + 1]![j]! >= common[i]![j + 1]!) out.push(`- ${left[i++]}`);
    else out.push(`+ ${right[j++]}`);
  }
  return out;
}

/** Every difference between two profiles, for reading. */
export function profileChanges(before: LoadedProfile, after: LoadedProfile): string {
  const out: string[] = [], a = before.profile as unknown as Obj, b = after.profile as unknown as Obj;
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
    if (key === 'assets' || JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
    if (key === 'instructions') out.push('instructions', ...changedLines(text(a[key]), text(b[key])), '');
    else out.push(key, `- ${text(a[key])}`, `+ ${text(b[key])}`, '');
  }
  for (const name of [...new Set([...before.assets.keys(), ...after.assets.keys()])].sort()) {
    const old = before.assets.get(name)?.toString('utf8'), next = after.assets.get(name)?.toString('utf8');
    if (old === next) continue;
    out.push(`${name}${old === undefined ? ' (new)' : next === undefined ? ' (removed)' : ''}`, ...changedLines(old ?? '', next ?? '').filter(line => line !== (old === undefined ? '- ' : next === undefined ? '+ ' : null)), '');
  }
  return visible(out.join('\n').trimEnd()) || 'No changes.';
}

/** The same task, target, route and budget for another profile. It is no longer the occurrence that the file was bound to. */
function derived(campaign: Obj, root: string, id: string, chosen: LoadedProfile): Obj {
  const at = (value: Json | undefined): string => path.resolve(root, text(value)), task = object(campaign.task), {profile} = chosen;
  return {...campaign, campaign_id: id, baseline: {profile_path: chosen.dir, profile_digest: chosen.digest},
    proposal_profile: campaign.proposal_profile ? {...object(campaign.proposal_profile), profile_path: at(object(campaign.proposal_profile).profile_path)} : null,
    task: {...task, input_dir: at(task.input_dir), evaluator_path: at(task.evaluator_path)},
    bindings: null,
    // What a candidate may change is still limited by the campaign file.
    assets: (campaign.assets as Obj[]).flatMap(({path: name}) => profile.assets.filter(asset => asset.path === name).map(({path: file, kind}) => ({path: file, kind, sha256: hash(chosen.assets.get(file)!)}))),
    allowed_tools: (campaign.allowed_tools as string[]).filter(tool => (profile.tools as string[]).includes(tool))};
}

function failureOf(result: CommandResult): Failure {
  try {
    const value = object(parseJson(result.stderr.trim().split('\n').at(-1)!));
    if (typeof value.code === 'string' && typeof value.message === 'string') return {code: value.code, message: value.message, exit: result.code};
  } catch { /* Not a diagnostic. */ }
  return {code: 'IO_ERROR', message: `the command ended with ${result.code === null ? 'a signal' : `exit code ${result.code}`}`, exit: result.code};
}

export class Campaigns {
  ui!: CampaignUi;
  private optimizer: string | undefined;
  private active: {id: string; dir: string; stopping: boolean; cancel: () => void} | undefined;
  constructor(private readonly options: CampaignOptions) {}

  resolve(given: string): string {
    const value = given.trim();
    return path.resolve(this.options.cwd, value === '~' || value.startsWith('~/') ? path.join(this.options.home, value.slice(1)) : value);
  }

  /** The optimizer works only with the default Pi, whatever this session runs on. */
  private available(): boolean {
    if (!this.options.defaultPi) this.ui.notify('Harness² campaigns need the default Pi installation, outside a trial.', 'warning');
    return this.options.defaultPi;
  }

  async menu(guidance: string): Promise<void> {
    if (!this.available()) return;
    const {ui, active} = this;
    const running = active && `Campaign ${active.id} (${active.stopping ? 'stopping' : 'running'})`, open = 'Open a prepared or finished campaign', prepare = 'Prepare a campaign', show = 'Show the commands';
    const choice = await ui.select('Harness² finds a better version of a profile in one bounded campaign.', [...(running ? [running] : []), open, prepare, show, back]);
    if (choice === undefined || choice === back) return;
    if (choice === show) { ui.notify(guidance, 'info'); return; }
    if (choice === prepare) { await this.prepare(); return; }
    const dir = choice === running ? active!.dir : await this.ask('Directory of the campaign');
    if (dir) await this.open(dir);
  }

  private async ask(title: string): Promise<string | undefined> {
    const given = await this.ui.input(title);
    return given?.trim() ? this.resolve(given) : undefined;
  }
  private async askNew(title: string): Promise<string | undefined> {
    const given = await this.ask(title);
    if (!given) return undefined;
    try { return await fresh(given); } catch { this.ui.notify(`${path.dirname(given)} does not exist. Create it first.`, 'error'); return undefined; }
  }

  /** Report a failure. Resolves to true when the operator has named another optimizer to try. */
  private async explain({code, message}: Failure): Promise<boolean> {
    const missing = code === 'OPTIMIZER_UNAVAILABLE';
    if (!missing && code !== 'OPTIMIZER_INCOMPATIBLE') { this.ui.notify(visible(`Harness²: ${message} (${code})`), 'error'); return false; }
    const {package: name, version} = optimizerIdentity, give = 'Give the path of its executable';
    const choice = await this.ui.select(lines(
      missing ? 'Harness² is not installed here, or its command is not on PATH.' : `This optimizer cannot be used: ${message}.`,
      `This Millforge needs ${name} ${version}. It comes with Millforge as an archive in "bundles".`,
      'The Millforge documentation shows how to install it under "Optional optimizer". Nothing was started.'), [give, back]);
    const file = choice === give ? await this.ask('Path of millforge-optimize') : undefined;
    if (file) this.optimizer = file;
    return file !== undefined;
  }

  private arguments(command: string, options: Record<string, string>): string[] {
    return ['optimize', command, ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value]), ...(this.optimizer ? ['--optimizer-bin', this.optimizer] : [])];
  }
  /** One short command. A missing optimizer can be named and tried again; no other command is repeated. */
  private async optimize(command: string, options: Record<string, string>): Promise<Outcome> {
    for (;;) {
      this.ui.setStatus('millforge-command', `Harness² ${command}…`);
      const result = await this.options.commands.run(this.arguments(command, options)).done;
      this.ui.setStatus('millforge-command', undefined);
      if (result.code === 0) return {value: object(parseJson(result.stdout))};
      const failure = failureOf(result);
      if (!await this.explain(failure)) return {failure};
    }
  }

  private async prepare(): Promise<void> {
    const {ui} = this, file = await this.ask('Campaign file (campaign.json). It names the profile, the task, the target and the budget.');
    if (!file) return;
    let campaign: Obj, own: LoadedProfile;
    try {
      campaign = await json(file);
      if (object(campaign.target).profile_schema !== 'millforge-profile/v2') { ui.notify('Codemode campaigns are available only from the command line.', 'warning'); return; }
      own = await loadProfile(path.resolve(path.dirname(file), text(object(campaign.baseline).profile_path)));
    } catch (error) { ui.notify(visible(`${file} is not a readable campaign file: ${(error as Error).message}`), 'error'); return; }
    const chosen = await this.choose(own, campaign.library !== null);
    if (!chosen) return;
    let id: string | undefined;
    if (chosen.digest !== own.digest) {
      id = (await ui.input(`A campaign with another profile is a new campaign. Its name, other than ${one(campaign.campaign_id)}`))?.trim();
      if (!id) return;
      if (id === campaign.campaign_id) { ui.notify('The new campaign needs a name of its own.', 'warning'); return; }
    }
    const output = await this.askNew('New directory for the prepared campaign');
    if (!output) return;
    let source = file;
    if (id !== undefined) {
      source = `${output}.campaign.json`;
      try { await writeExclusive(source, JSON.stringify(derived(campaign, path.dirname(file), id, chosen), null, 2) + '\n'); }
      catch (error) { ui.notify(visible(`${source} could not be written: ${(error as Error).message}`), 'error'); return; }
    }
    const prepared = await this.optimize('prepare', {campaign: source, output});
    if (prepared.value) await this.open(output);
    else if (source !== file && prepared.failure!.exit === 2) await fs.rm(source);
  }

  /** The profile to improve. It must fit the route that the campaign file was written for. */
  private async choose(own: LoadedProfile, library: boolean): Promise<LoadedProfile | undefined> {
    const {ui} = this, {profileDir} = this.options, label = ({profile}: LoadedProfile): string => `${one(profile.profile_id)} r${profile.revision}`;
    const session = await loadProfile(profileDir).catch(() => null), file = `The one of the campaign file: ${label(own)}`, here = session && session.digest !== own.digest && `The one of this session: ${label(session)}${session.digest === this.options.profileDigest ? '' : ', changed since the session opened'}`, other = 'Another profile directory';
    const choice = await ui.select('Which profile should the campaign improve?', [file, ...(here ? [here] : []), other, back]);
    if (choice === file) return own;
    let chosen = choice === here ? session : null;
    if (choice === other) {
      const dir = await this.ask('Directory of the profile');
      if (!dir) return undefined;
      try { chosen = await loadProfile(dir); } catch (error) { ui.notify(visible(`The profile in ${dir} cannot be used: ${(error as Error).message}`), 'error'); return undefined; }
    }
    if (!chosen) return undefined;
    if (chosen.digest === own.digest) return own;
    const target = ({profile}: LoadedProfile): string => { const {provider, api, id, base_url, auth} = profile.model as unknown as Obj; return canonical([provider ?? null, api!, id!, base_url!, auth ?? null]); };
    const problem = chosen.profile.schema !== 'millforge-profile/v2' || chosen.profile.mode !== 'agent' ? 'Harness² needs an agent profile v2' :
      target(own) !== target(chosen) ? 'its model, endpoint or sign-in differs from the campaign file, whose route does not fit it' :
        library ? 'the campaign file uses a library, which belongs to its own profile' : null;
    if (problem) { ui.notify(visible(`${label(chosen)} cannot be used here: ${problem}.`), 'error'); return undefined; }
    return chosen;
  }

  async open(given: string): Promise<void> {
    if (!this.available()) return;
    let dir: string;
    // The optimizer accepts only the real path.
    try { dir = await fs.realpath(given); } catch { this.ui.notify(`There is no campaign in ${given}.`, 'error'); return; }
    for (let next: true | undefined = true; next;) {
      try { next = await this.show(dir); }
      catch (error) { this.ui.notify(visible(`The campaign in ${dir} could not be read: ${(error as Error).message}`), 'error'); return; }
    }
  }

  /** One view of a campaign. Resolves to true to show it again. */
  private async show(dir: string): Promise<true | undefined> {
    const {ui} = this, campaign = await json(path.join(dir, 'campaign.json')), id = one(campaign.campaign_id), overview = await this.overview(dir, campaign);
    if (this.active?.dir === dir) {
      const cancel = 'Cancel the campaign', choice = await ui.select(lines(overview, '', this.active.stopping ? 'It is stopping.' : 'It is running. You can go on working here.'), this.active.stopping ? [back] : [back, cancel]);
      if (choice === cancel && this.active?.dir === dir && await ui.select(`Cancel ${id}? A cancelled campaign cannot be started again.`, ['Keep it running', cancel]) === cancel) this.cancel();
      return undefined;
    }
    const inspected = await this.optimize('inspect', {campaign: dir});
    if (!inspected.value) return undefined;
    const status = one(inspected.value.status), completed = inspected.value.dispatch_status === 'completed', recommendation = inspected.value.recommendation;
    if (object(campaign.target).profile_schema !== 'millforge-profile/v2') {
      await ui.select(lines(overview, '', `Status: ${status}. Codemode campaigns are available only from the command line.`), [back]);
      return undefined;
    }
    if (status === 'prepared') {
      const start = 'Start it…', choice = await ui.select(lines(overview, '', 'It is prepared and has not been started.'), [start, back]);
      return choice === start ? this.start(dir, campaign) : undefined;
    }
    const report = await optional(path.join(dir, 'report.json'));
    if (!report) {
      await ui.select(lines(overview, '', status === 'uncertain' ? 'It was started and has no final record. It may be running in another terminal, or it was interrupted. It cannot be started again.' :
        `It ended without a report: ${status}. It cannot be started again.`), [back]);
      return undefined;
    }
    const digest = hash(await regularFile(path.join(dir, 'report.json'), maxFile)), decision = await this.decision(dir, campaign, digest), actions = new Map<string, () => Promise<true | undefined>>(), kinds = candidates.filter(kind => Object.hasOwn(object(report.candidate_digests), kind));
    // It may have been finished after its session ended.
    if (decision?.state === 'done' && decision.file) await this.finished(decision.approval, decision.file);
    for (const kind of kinds) if (await exists(path.join(dir, 'candidates', kind))) actions.set(`Show the changes of ${kind}`, () => this.changes(dir, kind));
    if (decision?.state === 'done' && decision.approval.decision === 'adopt') actions.set('Use the adopted profile for new sessions', () => this.useAdopted(decision.approval));
    else if (decision?.state === 'unfinished') actions.set(`Finish the decision to ${one(decision.approval.decision)}`, () => this.record(dir, decision.approval, decision.file!, false));
    else if (!decision && completed && campaign.purpose === 'search') {
      if (typeof recommendation === 'string' && kinds.includes(recommendation)) actions.set(`Adopt ${recommendation}…`, () => this.decide(dir, campaign, report, digest, 'adopt'));
      actions.set('Keep the current profile and decline…', () => this.decide(dir, campaign, report, digest, 'decline'));
    }
    const choice = await ui.select(lines(overview, '', ...this.results(report, completed ? 'completed' : status), campaign.purpose !== 'search' && 'It only checked the current profile, so there is nothing to adopt.',
      !completed && 'It cannot be started again.', status === 'uncertain' && 'Some of its processes may still run. Their end was not confirmed.', '', decision && this.decided(decision)), [...actions.keys(), back]);
    return choice === undefined ? undefined : actions.get(choice)?.();
  }

  private async overview(dir: string, campaign: Obj): Promise<string> {
    const {profile} = await loadProfile(path.join(dir, 'profiles', 'baseline')), budget = object(campaign.budget), map = await json(path.join(dir, 'work-map.json')), slots = map.slots as Json[], task = one((await json(path.join(dir, 'inputs', 'task.json'))).task);
    if (map.campaign_digest !== hash(canonical(campaign))) throw new Error('its records belong to different campaigns');
    const execution = object(campaign.execution), proposal = execution.proposal_execution === undefined || execution.proposal_execution === null ? null : object(execution.proposal_execution);
    return lines(
      `Campaign ${one(campaign.campaign_id)} in ${dir}`,
      `Profile: ${one(profile.profile_id)} r${profile.revision}${object(campaign.baseline).profile_digest === this.options.profileDigest ? ', the one of this session' : ', not the one of this session'}`,
      `Target: ${one(object(profile.model as unknown as Json).id)} at ${one(object(profile.model as unknown as Json).base_url)}`,
      proposal && `Proposals: ${proposal.kind === 'host_generate' ? 'on this computer' : 'in a container'}${proposal.auth_home ? ', with a stored sign-in' : ''}`,
      `Task: ${short(task)}`,
      `May change: ${one((campaign.mutable_fields as string[]).map(field => field.slice(1)).join(', ')) || 'nothing'}`,
      `Budget: at most ${count(budget.max_model_requests, 'model requests')}, ${count(budget.max_tool_calls, 'tool calls')} and ${count(budget.elapsed_seconds, 'seconds')} in ${slots.length} step${slots.length === 1 ? '' : 's'}`,
      `Owner: ${one(campaign.owner_id)}`);
  }

  private results(report: Obj, status: string): string[] {
    const runs = object(object(report.observations).runs);
    return [`It ended: ${status}${status === 'completed' && report.recommendation === 'inconclusive' ? ', without a clear result' : ''}. ${one(report.reason)}.`, ...Object.entries(runs).map(([kind, value]) => {
      if (value === null) return `  ${one(kind)}: no result`;
      const {checks, complete, metrics, status: ended} = object(value), found = checks as Obj[], used = object(metrics!), milliseconds = used.elapsed_ms;
      return `  ${one(kind)}: ${one(ended)}${complete === false ? ' (incomplete record)' : ''}, ${found.filter(item => item.pass === true).length} of ${found.length} checks passed, ${count(used.model_requests, 'requests')}, ${count(used.tool_calls, 'tool calls')}, ${typeof milliseconds === 'number' ? (milliseconds / 1000).toFixed(1) : 'unknown'} s`;
    }), `Recommendation: ${report.recommendation === 'baseline' ? 'keep the current profile' : report.recommendation === 'inconclusive' ? 'none' : one(report.recommendation)}${report.protection_scope === 'test' ? ' (from a test environment)' : ''}`];
  }

  private async changes(dir: string, kind: string): Promise<true> {
    const [before, after] = await Promise.all([loadProfile(path.join(dir, 'profiles', 'baseline')), loadProfile(path.join(dir, 'candidates', kind))]);
    await this.ui.editor(`Changes of ${kind}. This is a copy to read. Edits here are not used.`, profileChanges(before, after));
    return true;
  }

  // Launch

  /** `campaign` is what the operator was shown. An approval names exactly that by its digest, and the optimizer checks it. */
  private async start(dir: string, campaign: Obj): Promise<true | undefined> {
    const {ui} = this, id = one(campaign.campaign_id), owner = one(campaign.owner_id), budget = object(campaign.budget), digest = hash(canonical(campaign));
    if (this.active) { ui.notify(`Campaign ${this.active.id} is still running. Only one can run at a time.`, 'warning'); return undefined; }
    const here = 'Approve it here', file = 'Use an approval file', choice = await ui.select(visible(`Starting ${id} needs the approval of its owner, ${owner}.`), [here, file, back]), now = Date.now();
    let approval: string | Buffer;
    if (choice === here) {
      const typed = await ui.input(lines(`This allows ${count(budget.max_model_requests, 'model requests')}, ${count(budget.max_tool_calls, 'tool calls')} and ${count(budget.elapsed_seconds, 'seconds')}, once, in the name of ${owner}.`, `Type ${id} to approve and start.`));
      if (typed?.trim() !== id) { ui.notify('The campaign was not started.', 'info'); return true; }
      // A minute more than the budget, so that the approval does not shorten the campaign.
      approval = JSON.stringify({schema: 'millforge-optimization-authority/v1', owner_id: campaign.owner_id, campaign_id: campaign.campaign_id, campaign_digest: digest, execution_root: dir, budget, expires_at: new Date(Date.now() + (Number(budget.elapsed_seconds) + 60) * 1000).toISOString()}) + '\n';
    } else if (choice === file) {
      const given = await this.ask('Approval file');
      if (!given) return true;
      const start = `Start ${id}`;
      let read: Obj, allowed: Obj;
      try { approval = await regularFile(given, maxFile); read = object(parseJson(approval)); allowed = object(read.budget); } catch { ui.notify(visible(`${given} is not a readable approval. The campaign was not started.`), 'error'); return true; }
      if (read.campaign_digest !== digest) { ui.notify(visible(`${given} approves another campaign. ${id} was not started.`), 'error'); return true; }
      if (await ui.select(lines(`Start ${id} with ${given}?`, `It allows ${count(allowed.max_model_requests, 'model requests')}, ${count(allowed.max_tool_calls, 'tool calls')} and ${count(allowed.elapsed_seconds, 'seconds')}, until ${one(read.expires_at)}.`), [back, start]) !== start) return true;
    } else return choice === back ? true : undefined;
    // The bytes that were shown, also if the given file changes.
    const saved = path.join(await this.approvals(dir), `run-${now}.json`);
    await writeExclusive(saved, approval);
    if (this.active) { await fs.rm(saved); return undefined; }
    this.launch(dir, id, saved);
    return undefined;
  }

  private launch(dir: string, id: string, approval: string): void {
    const command = this.options.commands.run(this.arguments('run', {campaign: dir, approval})), started = Date.now();
    const active = {id, dir, stopping: false, cancel: command.cancel}, status = (): void => this.ui.setStatus('millforge-campaign', visible(`Harness² ${id} ${active.stopping ? 'stopping' : 'running'} ${Math.round((Date.now() - started) / 1000)} s`));
    this.active = active; status();
    const timer = setInterval(status, 5000);
    this.ui.notify(visible(`Campaign ${id} is running. /millforge harness2 shows and cancels it. Leaving this terminal also cancels it.`), 'info');
    void command.done.then(async result => {
      clearInterval(timer);
      let ended = '';
      try { const value = object(parseJson(result.stdout)); if (typeof value.status === 'string') ended = value.status; } catch { /* The diagnostic says why. */ }
      const failure = failureOf(result), reason = failure.code === 'IO_ERROR' ? failure.message : `${failure.message} (${failure.code})`, unknown = unproven(result);
      // The optimizer records a start, with the approval that allowed it, before it does anything else.
      const run = await optional(path.join(dir, 'run.json')), unused = !unknown && !ended && run?.authority_sha256 !== hash(await regularFile(approval, maxFile));
      if (unused) await fs.rm(approval, {force: true});
      this.active = undefined;
      this.ui.setStatus('millforge-campaign', undefined);
      this.ui.notify(lines(unused ? `Campaign ${id} was not started from here: ${reason}.` : `Campaign ${id} ended: ${ended || reason}.`, unknown && 'Some of its processes may still run. Their end was not confirmed.',
        `Its records are in ${dir}. Open them with /millforge harness2.`), result.code === 0 ? 'info' : 'warning');
    }).catch((error: unknown) => { this.active = undefined; this.ui.setStatus('millforge-campaign', undefined); this.ui.notify(visible(`Campaign ${id} ended, but its records could not be read: ${(error as Error).message}`), 'error'); });
  }

  cancel(): void {
    if (!this.active || this.active.stopping) return;
    this.active.stopping = true;
    this.ui.setStatus('millforge-campaign', visible(`Harness² ${this.active.id} stopping`));
    this.active.cancel();
  }

  // Decision

  /** Approvals given here are kept beside the campaign, because its own directory is a record. */
  private async approvals(dir: string): Promise<string> { const own = `${dir}-approvals`; await fs.mkdir(own, {recursive: true, mode: 0o700}); return own; }

  /** One file for each report, so that nothing carries over to another campaign in the same place. */
  private decisionFile(dir: string, report: string): string { return path.join(`${dir}-approvals`, `decision-${report.slice(0, 16)}.json`); }
  private doneFile(file: string): string { return file.replace(/\.json$/, '.done.json'); }

  /** A decision made here, or one that is recorded in the campaign's own destination. */
  private async decision(dir: string, campaign: Obj, report: string): Promise<Decision | null> {
    const file = this.decisionFile(dir, report), own = await optional(file);
    const approval = own ?? await optional(path.join(text(campaign.adoption_destination), 'adoption.json'));
    if (!approval || approval.report_digest !== report) return null;
    const destination = text(approval.destination), recorded = await optional(path.join(destination, 'adoption.json')), there = recorded !== null && recorded.report_digest === report && recorded.decision === approval.decision;
    // A finished decision stays finished when its directory is moved.
    return {approval, file: own && file, state: there ? 'done' : own && await exists(this.doneFile(file)) ? 'moved' : await exists(destination) ? 'incomplete' : 'unfinished'};
  }

  private decided({approval, state}: Decision): string {
    const adopt = approval.decision === 'adopt', destination = one(approval.destination), decision = one(approval.decision);
    return state === 'done' ? adopt ? `Adopted in ${destination}.` : `Declined. The decision is recorded in ${destination}.` :
      state === 'moved' ? `${adopt ? 'Adopted' : 'Declined'}. The record was written to ${destination} and is no longer there.` :
        state === 'unfinished' ? `The decision to ${decision} was interrupted, or another terminal is recording it. Nothing is in ${destination} now. Finish it only if you have not moved that directory yourself.` :
          `The decision to ${decision} was interrupted while ${destination} was written, or another terminal is recording it. If it was interrupted, look at that directory and move it away to finish.`;
  }

  private async decide(dir: string, campaign: Obj, report: Obj, reportDigest: string, decision: 'adopt' | 'decline'): Promise<true | undefined> {
    const {ui} = this, recommendation = one(report.recommendation), other = 'Another directory', accept = decision === 'adopt' ? `Adopt ${recommendation}` : 'Decline';
    const digest = recommendation === 'baseline' ? report.baseline_digest : object(report.candidate_digests)[recommendation] ?? null;
    let changes = '';
    if (decision === 'adopt') {
      const [before, after] = await Promise.all([loadProfile(path.join(dir, 'profiles', 'baseline')), loadProfile(path.join(dir, 'candidates', recommendation))]);
      if (after.digest !== digest) throw new Error(`the candidate ${recommendation} is not the one in the report`);
      const all = profileChanges(before, after).split('\n');
      changes = [...all.slice(0, 20).map(short), ...(all.length > 20 ? [`… ${all.length - 20} more lines under "Show the changes of ${recommendation}"`] : [])].join('\n');
    }
    const planned = path.resolve(text(campaign.adoption_destination));
    let destination = planned;
    for (;;) {
      const real = await fresh(destination).catch(() => null), taken = real !== null && await exists(real);
      destination = real ?? destination;
      const choice = await ui.select(lines(
        decision === 'adopt' ? `Adopt ${recommendation}? It is copied to a new directory. The current profile and this session stay as they are.` : 'Decline? The current profile stays as it is, and the decision is recorded in a new directory.',
        `Destination: ${one(destination)}${real === null ? ' (its parent directory does not exist)' : taken ? ' (it already exists, so choose another one)' : ''}`, `Evidence: ${path.join(dir, 'evidence.json')} and report.json`, digest !== null && `Profile digest: ${one(digest)}`, changes && `\n${changes}`), [back, ...(real === null || taken ? [] : [accept]), other]);
      if (choice === accept) break;
      if (choice !== other) return true;
      destination = await this.askNew('New directory') ?? destination;
    }
    const approval: Obj = {schema: 'millforge-optimization-adoption/v1', owner_id: campaign.owner_id!, campaign_id: campaign.campaign_id!, campaign_digest: report.campaign_digest!, report_digest: reportDigest,
      candidate_digest: digest!, destination, expected_preimage: 'absent', decision, retention: 'task_specific', library_entry: null};
    await this.approvals(dir);
    const file = this.decisionFile(dir, reportDigest);
    // Exclusive: a second decision, also from another terminal, stops here.
    try { await writeExclusive(file, JSON.stringify(approval) + '\n'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; ui.notify('Another terminal has already decided this campaign.', 'warning'); return true; }
    return this.record(dir, approval, file, true);
  }

  private async finished(approval: Obj, file: string): Promise<void> {
    await fs.writeFile(this.doneFile(file), JSON.stringify({report_digest: approval.report_digest!, decision: approval.decision!, destination: approval.destination!}) + '\n', {mode: 0o600});
  }

  /** `created` is true for a decision that was made just now, and false for one that is finished later. */
  private async record(dir: string, approval: Obj, file: string, created: boolean): Promise<true | undefined> {
    const destination = text(approval.destination), done = await this.optimize('adopt', {campaign: dir, report: path.join(dir, 'report.json'), approval: file, destination});
    if (!done.value) {
      // Only a new decision whose refusal wrote nothing leaves the operator free to decide again. Any other end is unknown.
      if (created && done.failure.exit === 2 && !await exists(destination) && !await exists(this.doneFile(file))) await fs.rm(file, {force: true});
      return undefined;
    }
    await this.finished(approval, file);
    this.ui.notify(visible(approval.decision === 'adopt' ? `Adopted in ${one(destination)}. This session keeps its profile.` : `Declined. The decision is recorded in ${one(destination)}.`), 'info');
    return approval.decision === 'adopt' ? true : undefined;
  }

  // Profiles

  private async useAdopted(approval: Obj): Promise<undefined> {
    const destination = text(approval.destination), adopted = await loadProfile(destination).catch(() => null);
    if (adopted?.digest !== approval.candidate_digest) this.ui.notify(visible(`The profile in ${one(destination)} was changed after it was adopted. Use /millforge select to choose it anyway.`), 'warning');
    else await this.select(destination);
    return undefined;
  }

  /** Choose the profile that `millforge` opens next time. */
  async select(given?: string): Promise<void> {
    const {ui} = this, dir = given ?? await this.ask('Directory of the profile for new sessions');
    if (!dir) return;
    const run = async (command: string): Promise<Obj | undefined> => {
      const result = await this.options.commands.run(['profile', command, dir]).done;
      if (result.code === 0) return object(parseJson(result.stdout));
      ui.notify(visible(`The profile in ${dir} cannot be used: ${failureOf(result).message}`), 'error');
      return undefined;
    };
    const shown = await run('show');
    if (!shown) return;
    const profile = object(shown.profile), model = object(profile.model), accept = 'Use it for new sessions';
    const terminal = ['millforge-profile/v1', 'millforge-profile/v2', 'millforge-profile/v7'].includes(text(profile.schema)) && profile.mode === 'agent' && object(model.auth ?? {}).kind !== 'oauth';
    // An extension can add tools, so each is shown with its settings. Older profiles have extensions without settings.
    const added = (object(profile.capabilities).extensions as string[]).map(id => {
      const settings = profile[extensions[id as ExtensionId]?.field ?? ''];
      return `Extension: ${one(id)}${settings === undefined ? '' : ' ' + short(one(settings))}`;
    });
    if (await ui.select(lines(`${one(profile.profile_id)} r${one(profile.revision)} in ${dir}`, `Model: ${one(model.id)} at ${one(model.base_url)}`, `Tools: ${(profile.tools as string[]).join(', ') || 'none'}`, ...added,
      !terminal && 'The terminal UI cannot open this profile. It works with millforge run.', 'This session keeps its profile.'), [accept, back]) !== accept) return;
    const selected = await run('select');
    if (selected) ui.notify(lines(`New sessions use ${one(selected.path)}.`, 'This session keeps its profile. Leave it and run millforge to change.'), 'info');
  }
}
