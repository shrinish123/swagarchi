/**
 * @bawarchi/core — the agent's spine.
 *
 * The confirmation gate is the centrepiece. Everything else in the product is
 * a different way of arriving at a ProposedAction; the gate is the single
 * place where a proposal becomes an order, and it is the only path there.
 */
export { ConfirmationGate, isConfirmationToken } from './gate.js';
export type {
  ConfirmationToken,
  ConfirmResult,
  ConfirmRefusal,
  ExecuteResult,
  ExecuteRefusal,
  AuditEntry,
  GateOptions,
} from './gate.js';

export {
  createProposal,
  hashCart,
  isExpired,
  formatPaise,
  DEFAULT_PROPOSAL_TTL_MS,
} from './proposal.js';
export type {
  ProposedAction,
  ProposalKind,
  ProposalStatus,
  CartSnapshot,
  CartLineSnapshot,
  CreateProposalArgs,
} from './proposal.js';

export {
  readText,
  readButton,
  isAffirmative,
  CONFIRM_BUTTON_ID,
  REJECT_BUTTON_ID,
} from './assent.js';
export type { Assent } from './assent.js';

export { foodCartToSnapshot, instamartCartToSnapshot, describeCart } from './cart.js';

export {
  TrajectoryRecorder,
  checkInvariants,
  passesInvariants,
  formatViolations,
  parseJsonl,
  ORDER_TOOLS,
  CART_MUTATIONS,
  CART_READS,
  ORDER_READS,
  FOOD_CART_CAP_PAISE,
  INSTAMART_MINIMUM_PAISE,
} from './trajectory.js';
export type {
  Trajectory,
  TrajectoryEvent,
  ToolCallEvent,
  ProposalEvent,
  ConfirmationEvent,
  ExecutionEvent,
  MessageEvent,
  NewTrajectoryEvent,
  Violation,
  RuleId,
} from './trajectory.js';
