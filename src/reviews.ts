/** Both ends of a review: the tool in the parent's worker, and the separate invocation that the lifecycle process owns. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {ExtensionFactory, ToolDefinition} from '@earendil-works/pi-coding-agent';
import {type Json, type Limits, MillforgeError, type Obj, type Request, type Result, bytes, canonical, refuse} from './contracts.js';
import {type Charge, type ReviewReply, type ReviewerPolicy, reservation, reviewAnswer, reviewMarginSeconds, reviewTaskBytes, reviewTool, reviewerProfile} from './contracts-review.js';
import {type ProfileV8, portableProfile} from './contracts-v9.js';
import {hash, profileDigest, publicError, writeExclusive} from './profile.js';

/** Profile and request of one review. The parent's saved records give the same bytes again. */
export function reviewInputs(profile: ProfileV8, limits: Limits, parent: Request, review: number, task: string): {raw: Buffer; digest: string; request: Request} {
  const derived = reviewerProfile(portableProfile(profile), profile.reviewer!, limits), raw = Buffer.from(canonical(derived as unknown as Obj) + '\n'), digest = profileDigest(raw, []);
  return {raw, digest, request: {schema: 'millforge-request/v1', request_id: `review-${review}-${hash(parent.request_id).slice(0, 16)}`, profile_id: derived.profile_id, profile_digest: digest,
    expected_mode: 'agent', task, context: [], workspace: parent.workspace, limits: {}, correlation: {parent_request_id: parent.request_id, review: String(review)}}};
}

export interface OwnedReviewsOptions {
  dir: string; profile: ProfileV8; limits: Limits; request: Request;
  run: (options: {profile: string; request: string; outputDir: string; signal: AbortSignal}) => Promise<Result>;
}
/** Runs the reviews of one invocation, one at a time. */
export class OwnedReviews {
  /** Files of the saved reviews, relative to the parent's run. */
  readonly artifacts: string[] = [];
  /** The processes of a review may still be running. */
  uncertain = false;
  /** Such a review also has no complete records, so its directory is kept as it is and the run cannot be published. */
  unrecorded = false;
  /** When the last review ended, on the `performance` clock. */
  endedAt = -Infinity;
  private count = 0;
  private stopped = false;
  private active: {controller: AbortController; done: Promise<ReviewReply>} | undefined;
  constructor(private readonly options: OwnedReviewsOptions) {}
  get running(): boolean { return this.active !== undefined; }

  async start(review: number, task: string): Promise<ReviewReply> {
    if (this.active || review !== this.count + 1 || review > this.options.profile.reviewer!.reviews) refuse('the review was not admitted', 'TOOL_ERROR');
    this.count = review;
    if (this.stopped) return this.lost('CANCELLED');
    const controller = new AbortController(), done = this.execute(review, task, controller.signal);
    this.active = {controller, done};
    try { return await done; } finally { this.active = undefined; this.endedAt = performance.now(); }
  }
  /** Cancel a running review. */
  cancel(): void { this.active?.controller.abort(); }
  /** Also start no other one. */
  stop(): void { this.stopped = true; this.cancel(); }
  /** Resolves when no review is running. */
  async settled(): Promise<void> { await this.active?.done.catch(() => {}); }
  async close(): Promise<void> { this.stop(); await this.settled(); }

  private lost(code: string): ReviewReply {
    return {status: 'lost', code, output: null, result_sha256: null, charged: reservation(this.options.profile.reviewer!)};
  }

  private async execute(review: number, task: string, signal: AbortSignal): Promise<ReviewReply> {
    const {dir, profile, limits, request: parent, run} = this.options, inputs = path.join(dir, 'pi', 'reviews', String(review)), outputDir = path.join(dir, 'reviews', String(review));
    try {
      const {raw, request} = reviewInputs(profile, limits, parent, review, task);
      await fs.mkdir(path.join(inputs, 'profile'), {recursive: true, mode: 0o700});
      await writeExclusive(path.join(inputs, 'profile', 'profile.json'), raw);
      await writeExclusive(path.join(inputs, 'request.json'), JSON.stringify(request) + '\n');
      await fs.mkdir(path.dirname(outputDir), {recursive: true, mode: 0o700});
      const {status, diagnostic, output, counts, artifacts} = await run({profile: path.join(inputs, 'profile'), request: path.join(inputs, 'request.json'), outputDir, signal});
      const result_sha256 = hash(await fs.readFile(path.join(outputDir, 'result.json')));
      this.artifacts.push(...[...artifacts.map(item => item.path), 'result.json'].map(file => `reviews/${review}/${file}`));
      this.uncertain ||= diagnostic?.code === 'CLOSURE_UNCERTAIN';
      return {status, code: diagnostic?.code ?? null, output: output as string | null, result_sha256, charged: {model_requests: Number(counts.model_requests), tool_calls: Number(counts.tool_calls)}};
    } catch (error) {
      const {code} = publicError(error);
      if (code === 'CLOSURE_UNCERTAIN') this.uncertain = this.unrecorded = true;
      else await fs.rm(outputDir, {recursive: true, force: true});
      return this.lost(code);
    }
  }
}

/** Asks the lifecycle process for a review. */
export interface ReviewLauncher { start(review: number, task: string): Promise<ReviewReply>; cancel(): void }
export interface ReviewerOptions {
  profile: ProfileV8; limits: Limits; request: Request; signal: AbortSignal; launcher: ReviewLauncher;
  /** The run's own model requests and tool calls so far, including the call that asks for a review. */
  started: () => Charge;
  /** Milliseconds until the run must stop working. */
  timeLeft: () => number;
  emit: (kind: string, payload: Obj, reserve?: number) => void;
  /** The same redaction as the trace, so that the task is saved nowhere with a credential in it. */
  redact: (value: Json) => Json;
  fail: (error: MillforgeError) => void;
}
const parameters = {type: 'object', properties: {task: {type: 'string', minLength: 1, description: `What to check, and in which files, in at most ${reviewTaskBytes} bytes. The reviewer does not see this conversation.`}}, required: ['task'], additionalProperties: false};

/** The `review` tool. It checks the budget before a launch and returns only after the reviewer's invocation has ended. */
export class Reviewer {
  /** What the ended reviews have used. The run counts it against its own limits. */
  readonly used: Charge = {model_requests: 0, tool_calls: 0};
  private count = 0;
  private active: Promise<ReviewReply> | undefined;
  private lost = false;
  constructor(private readonly options: ReviewerOptions) {
    options.signal.addEventListener('abort', () => { if (this.active) options.launcher.cancel(); }, {once: true});
  }

  readonly factory: ExtensionFactory = pi => pi.registerTool({
    name: reviewTool, label: 'Review', parameters: parameters as unknown as ToolDefinition['parameters'],
    description: 'Ask a separate reviewer to check something in the workspace. It can only read, and it returns one answer. It uses part of the limits of this run.',
    execute: async (callId, args) => ({content: [{type: 'text', text: await this.review(callId, String((args as {task: unknown}).task))}], details: {}}),
  });

  /** Cancel a running review and wait for its end. Resolves to whether that was confirmed. */
  async close(): Promise<boolean> {
    if (!this.active) return !this.lost;
    this.options.launcher.cancel();
    let timer: NodeJS.Timeout | undefined;
    // The lifecycle process ends a cancelled review within this time.
    const late = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 8000); });
    try { return await Promise.race([this.active.then(() => !this.lost, () => false), late]); } finally { clearTimeout(timer); }
  }

  private async review(callId: string, given: string): Promise<string> {
    const task = String(this.options.redact(given));
    const {profile, limits, request, launcher, emit} = this.options, policy = profile.reviewer!, reserved = reservation(policy), started = this.options.started();
    const remaining = {model_requests: limits.model_requests - started.model_requests - this.used.model_requests, tool_calls: limits.tool_calls - started.tool_calls - this.used.tool_calls};
    const deny = (reason: string): never => { throw new Error(`No review was started: ${reason}`); };
    if (this.active) deny('another review is running.');
    if (this.count >= policy.reviews) deny(`this run allows ${policy.reviews}.`);
    if (!task.trim() || bytes(task) > Math.min(reviewTaskBytes, limits.input_bytes)) deny(`the task must have 1 to ${Math.min(reviewTaskBytes, limits.input_bytes)} bytes.`);
    if (remaining.model_requests <= reserved.model_requests) deny(`it needs ${reserved.model_requests} model requests and one more for the answer. ${remaining.model_requests} are left.`);
    if (remaining.tool_calls < reserved.tool_calls) deny(`it needs ${reserved.tool_calls} tool calls. ${remaining.tool_calls} are left.`);
    if (Math.min(this.options.timeLeft(), limits.tool_timeout_seconds * 1000) < (policy.limits.elapsed_seconds + reviewMarginSeconds) * 1000) deny('too little time is left.');
    const review = this.count + 1, {digest} = reviewInputs(profile, limits, request, review, task);
    // Room for the end record is part of the start.
    emit('review_start', {call_id: callId, review, profile_digest: digest, reserved, remaining}, 1024);
    this.count = review;
    this.active = launcher.start(review, task);
    let reply: ReviewReply;
    try { reply = await this.active; } finally { this.active = undefined; }
    const {output: _output, ...end} = reply;
    this.used.model_requests += end.charged.model_requests; this.used.tool_calls += end.charged.tool_calls;
    emit('review_end', {call_id: callId, review, ...end});
    if (end.code === 'CLOSURE_UNCERTAIN') { this.lost = true; this.options.fail(new MillforgeError('CLOSURE_UNCERTAIN', 'a review may still be running')); }
    const {usable, text} = reviewAnswer(reply, policy);
    if (!usable) throw new Error(text);
    return text;
  }
}
