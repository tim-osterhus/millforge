/** Contract of `millforge-reviewer/v1`: each review is a separate read-only invocation with its own session and records. */
import {type Json, type Limits, type Obj, type Trace, bytes, canonical, choice, digest, exact, integer, object, refuse, text, uniqueStrings} from './contracts.js';
import {type ProfileV7, requiredCapabilities} from './contracts-v8.js';

export const reviewTool = 'review';
/** Tools that cannot change the workspace. A reviewer gets some of those that its parent also has. */
export const readOnlyTools = ['read', 'grep', 'find', 'ls'] as const;
/** Below the general limit for the arguments of a tool call, which ends a run. */
export const reviewTaskBytes = 8000;
/** Kept between the end of a review and the deadline of its call, and of the run. */
export const reviewMarginSeconds = 5;

export type Charge = {model_requests: number; tool_calls: number};
export interface ReviewerPolicy {
  /** The reviewer's own instructions. It sees these and the task, and nothing else of the run. */
  instructions: string;
  tools: string[];
  /** Most reviews in one run. */
  reviews: number;
  /** `model_requests` and `tool_calls` are reserved from the parent's limits before each review. */
  limits: Charge & {elapsed_seconds: number; result_bytes: number};
}
export type ReviewStatus = 'completed' | 'failed' | 'cancelled' | 'timeout' | 'lost';
/** How a review ended. A `lost` review saved no records, so it is charged its whole reservation. */
export type ReviewReply = {status: ReviewStatus; code: string | null; output: string | null; result_sha256: string | null; charged: Charge};

const same = (a: unknown, b: unknown): boolean => canonical(a as Json) === canonical(b as Json);
export const reservation = ({limits}: ReviewerPolicy): Charge => ({model_requests: limits.model_requests, tool_calls: limits.tool_calls});

export function validateReviewer(value: unknown, tools: readonly string[], limits: Limits): ReviewerPolicy {
  const policy = exact(value, ['instructions', 'tools', 'reviews', 'limits']);
  if (!text(policy.instructions, 262144, 'reviewer instructions').trim()) refuse('the reviewer needs instructions');
  const selected = uniqueStrings(policy.tools, readOnlyTools.length, item => choice(item, readOnlyTools));
  if (!selected.length || selected.some(name => !tools.includes(name))) refuse('reviewer.tools must name read-only tools that are also in tools');
  integer(policy.reviews, 1, 4);
  const own = exact(policy.limits, ['model_requests', 'tool_calls', 'elapsed_seconds', 'result_bytes']);
  // The parent needs one request to ask for the review and one to use it.
  integer(own.model_requests, 1, limits.model_requests - 2);
  integer(own.tool_calls, 1, limits.tool_calls - 1);
  integer(own.elapsed_seconds, 6, limits.tool_timeout_seconds - reviewMarginSeconds);
  integer(own.result_bytes, 1, Math.min(limits.output_bytes, limits.tool_output_bytes, 65536));
  return policy as unknown as ReviewerPolicy;
}

/** The reviewer's whole profile. It follows from the parent's, so a saved run can be checked against it. */
export function reviewerProfile(parent: ProfileV7, policy: ReviewerPolicy, limits: Limits): ProfileV7 {
  const {description: _description, ...common} = parent, {model_requests, tool_calls, elapsed_seconds} = policy.limits, call = elapsed_seconds - 5;
  return {...common, profile_id: 'millforge-reviewer', instructions: policy.instructions, tools: policy.tools as ProfileV7['tools'], assets: [],
    runtime: {...parent.runtime, requires: requiredCapabilities(parent)}, capabilities: {extensions: [], packages: []},
    terminal: {format: 'text', required_keys: [], outcome_key: null, outcomes: []},
    limits: {...limits, model_requests, tool_calls, elapsed_seconds, model_timeout_seconds: Math.min(limits.model_timeout_seconds, call), tool_timeout_seconds: Math.min(limits.tool_timeout_seconds, call)}};
}

/** Check one `review_start` or `review_end` payload. */
export function validateReviewEvent(kind: string, payload: Obj, policy: ReviewerPolicy | undefined): void {
  if (!policy) refuse('a review without a reviewer');
  const charge = (value: unknown): Charge => { const item = exact(value, ['model_requests', 'tool_calls']); integer(item.model_requests); integer(item.tool_calls); return item as unknown as Charge; };
  if (kind === 'review_start') {
    const start = exact(payload, ['call_id', 'review', 'profile_digest', 'reserved', 'remaining']);
    text(start.call_id, 256); integer(start.review, 1, policy.reviews); digest(start.profile_digest); charge(start.remaining);
    if (!same(charge(start.reserved), reservation(policy))) refuse('a review reserved another amount than the profile');
    return;
  }
  const end = exact(payload, ['call_id', 'review', 'status', 'code', 'result_sha256', 'charged']), status = choice(end.status, ['completed', 'failed', 'cancelled', 'timeout', 'lost']), charged = charge(end.charged);
  text(end.call_id, 256); integer(end.review, 1, policy.reviews);
  if ((status === 'completed') !== (end.code === null) || end.code !== null && !/^[A-Z_]{1,64}$/.test(text(end.code, 64))) refuse('invalid review outcome');
  if (status === 'lost' ? end.result_sha256 !== null || !same(charged, reservation(policy)) : !digest(end.result_sha256)) refuse('a review without records is charged its reservation');
  if (charged.model_requests > policy.limits.model_requests || charged.tool_calls > policy.limits.tool_calls) refuse('a review used more than its reservation');
}

export interface SavedReview extends Omit<ReviewReply, 'output'> {
  review: number;
  profile_digest: string;
  task: string;
  /** The end of the parent's call. It is missing when the parent was stopped. */
  answer?: {status: string; text: string};
}
/** Repeat the budget from a saved trace. The parent's own work and all reviews share the limits of the run. */
export function reconcileReviews(trace: readonly Trace[], policy: ReviewerPolicy | undefined, limits: Limits): SavedReview[] {
  if (!policy) return [];
  const found: SavedReview[] = [], used: Charge = {model_requests: 0, tool_calls: 0};
  let call: Obj | undefined, open = false, reviewed = false;
  const spend = (key: keyof Charge, amount: number): void => { used[key] += amount; if (used[key] > limits[key]) refuse(`the run and its reviews exceeded ${key}`); };
  for (const {kind, payload} of trace) {
    if (kind === 'model_start') spend('model_requests', 1);
    else if (kind === 'tool_start') { spend('tool_calls', 1); call = payload.name === reviewTool ? payload : undefined; reviewed = false; }
    else if (kind === 'review_start') {
      const remaining = {model_requests: limits.model_requests - used.model_requests, tool_calls: limits.tool_calls - used.tool_calls};
      if (!call || call.call_id !== payload.call_id || open || reviewed || payload.review !== found.length + 1) refuse('a review is out of order');
      if (!same(payload.remaining, remaining) || remaining.model_requests <= policy.limits.model_requests || remaining.tool_calls < policy.limits.tool_calls) refuse('a review started without its budget');
      open = true;
      found.push({review: found.length + 1, profile_digest: String(payload.profile_digest), task: String(object(call.arguments).task), status: 'lost', code: null, result_sha256: null, charged: reservation(policy)});
    } else if (kind === 'review_end') {
      const last = found.at(-1);
      if (!open || !last || payload.review !== last.review || payload.call_id !== call?.call_id) refuse('orphan review end');
      const {status, code, result_sha256, charged} = payload as unknown as SavedReview;
      Object.assign(last, {status, code, result_sha256, charged});
      spend('model_requests', charged.model_requests); spend('tool_calls', charged.tool_calls);
      open = false; reviewed = true;
    } else if (kind === 'tool_end' && call && payload.call_id === call.call_id) {
      if (open || !reviewed && payload.status === 'completed') refuse('a review call ended without its review');
      if (reviewed) found.at(-1)!.answer = {status: String(payload.status), text: String(payload.text)};
      call = undefined;
    }
  }
  if (open) refuse('a review did not end');
  return found;
}
/** What the parent's model gets from an ended review: the whole answer, or the reason why there is none. */
export function reviewAnswer({status, code, output}: Pick<ReviewReply, 'status' | 'code' | 'output'>, policy: ReviewerPolicy): {usable: boolean; text: string} {
  if (status !== 'completed' || output === null) return {usable: false, text: `The review ended without an answer: ${code}.`};
  const size = bytes(output), limit = policy.limits.result_bytes;
  return size > limit ? {usable: false, text: `The review's answer was refused because it has ${size} bytes. The limit is ${limit}.`} : {usable: true, text: output};
}
/** Whether the parent received exactly that, and did not hide a review that may still be running. */
export function checkAnswer(saved: SavedReview, output: string | null, policy: ReviewerPolicy, parent: {status: string; code: string | null}): void {
  if (saved.code === 'CLOSURE_UNCERTAIN' && parent.code !== saved.code) refuse('the run hides that a review may still be running');
  const {usable, text} = reviewAnswer({...saved, output}, policy), {answer} = saved;
  // A run that was stopped can have another end of the call. It never counts as completed.
  if (answer?.status !== 'completed' && parent.status !== 'completed') return;
  if (!answer || (answer.status === 'completed') !== usable || answer.text !== text) refuse('the parent received another answer than the review gave');
}
