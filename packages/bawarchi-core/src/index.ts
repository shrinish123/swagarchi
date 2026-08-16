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

export { BawarchiAgent } from './agent.js';
export type {
  AgentOptions,
  AgentTurn,
  SwiggyCall,
  TurnInput,
  TurnOutcome,
  TurnUsage,
} from './agent.js';

export {
  buildToolSurface,
  assertDispatchable,
  exposedNameFor,
  parseExposedName,
  ForbiddenToolError,
  FORBIDDEN_TOOLS,
  READ_TOOLS,
  CART_TOOLS,
  PROPOSE_TOOL,
  PROPOSE_TOOL_NAME,
} from './tools.js';
export type {
  ToolSurface,
  ToolSurfaceOptions,
  ExposedTool,
  ToolAccess,
  LocalTool,
} from './tools.js';

export { BAWARCHI_SYSTEM_PROMPT, renderContext } from './prompt.js';
export type { TurnContext } from './prompt.js';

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

export { OrderExecutor } from './executor.js';
export type {
  ExecutorOptions,
  ExecutorEvent,
  ExecutionOutcome,
  PaymentChoice,
} from './executor.js';

export { MemoryProposalStore } from './proposal-store.js';
export type { ProposalStore, ProposalPatch } from './proposal-store.js';

export { openDatabase } from './db/client.js';
export type { BawarchiDb, OpenOptions, OpenedDatabase } from './db/client.js';
export { BawarchiStore, SqliteProposalStore, canonicalItemName } from './db/store.js';
export type {
  StoreOptions,
  RecordedOrder,
  RecordedToolCall,
  PantryItemInput,
  NewJob,
} from './db/store.js';
export {
  loadIdentitySecrets,
  ephemeralSecrets,
  normalisePhone,
  userKey,
  logKey,
  sealPhone,
  openPhone,
  sameUserKey,
  PEPPER_ENV,
  KEY_ENV,
} from './db/identity.js';
export type { IdentitySecrets } from './db/identity.js';
export * as dbSchema from './db/schema.js';
export type {
  UserRow,
  ProposalRow,
  OrderRow,
  MessageRow,
  ToolCallRow,
  PantryItemRow,
  JobRow,
  ManagedHouseholdRow,
} from './db/schema.js';

export { InboundRouter, ExecutorEvents, confirmButtonId, rejectButtonId } from './whatsapp/router.js';
export type { RouterOptions, RouterStore } from './whatsapp/router.js';
export { KapsoSender } from './whatsapp/sender.js';
export type { MessageSender, SendReceipt, WhatsAppButton, KapsoSenderOptions } from './whatsapp/sender.js';
export {
  verifySignature,
  parseInbound,
  SIGNATURE_HEADER,
  EVENT_HEADER,
  MESSAGE_RECEIVED_EVENT,
} from './whatsapp/webhook.js';
export type { InboundMessage } from './whatsapp/webhook.js';
export { COPY } from './whatsapp/copy.js';
export { startBawarchi } from './whatsapp/serve.js';
export { KapsoTemplateSender, ServiceWindowSender } from './whatsapp/sender.js';
export type {
  TemplateSender,
  NotifyOutcome,
  ServiceWindowSenderOptions,
} from './whatsapp/sender.js';

export { withActor, currentActor, actorOrSystem, SYSTEM_ACTOR } from './actor-scope.js';

// ── model providers ─────────────────────────────────────────────────────────
export { ProviderError } from './provider/types.js';
export type {
  ModelProvider,
  CompletionRequest,
  ProviderResponse,
  ProviderMessage,
  ProviderUsage,
  StopReason,
  ToolSpec,
  ToolCall,
  ToolResult,
} from './provider/types.js';
export { OpenAiProvider, groqProvider } from './provider/openai.js';
export type { OpenAiProviderOptions } from './provider/openai.js';
export { AnthropicProvider } from './provider/anthropic.js';
export type { AnthropicProviderOptions } from './provider/anthropic.js';
export { providerFromEnv } from './provider/from-env.js';
export type { ProviderName } from './provider/from-env.js';

export { fileSink } from './trajectory-sink.js';
export type { FileSinkOptions } from './trajectory-sink.js';

export {
  nextRunAfter,
  fitsSchedule,
  formatMinute,
  parseMinute,
  localDateKey,
  WEEKDAYS_MASK,
  EVERY_DAY_MASK,
  IST_OFFSET_MINUTES,
} from './schedule.js';
export type { Schedule } from './schedule.js';

export { SURFACES, localToolsFor, surfaceOptions } from './surfaces.js';
export type { SurfaceName, SurfaceDefinition } from './surfaces.js';

export { TriggerEngine } from './triggers/engine.js';
export type { TriggerEngineOptions, TriggerStore, TriggerAgent, RunOutcome } from './triggers/engine.js';
export { jobConfig, formatTenths } from './triggers/plan.js';
export type { TriggerPlan, TriggerContext, TriggerHandler } from './triggers/plan.js';
export { pantryTrigger, summarise, PANTRY_TRIGGER_KIND } from './triggers/pantry.js';
export {
  tiffinTrigger,
  nextCuisine,
  advanceRotation,
  DEFAULT_CUISINES,
  DEFAULT_TIFFIN_CAP_PAISE,
  TIFFIN_TRIGGER_KIND,
} from './triggers/tiffin.js';
export { pantryTools, toTenths } from './triggers/pantry-tools.js';
export type { PantryStore } from './triggers/pantry-tools.js';
export { scheduleTools } from './triggers/schedule-tools.js';
export type { ScheduleStore } from './triggers/schedule-tools.js';
export { runReconcile } from './cli/reconcile.js';

export { planRecipe, describePlan, quantityTenths } from './kitchen/recipe.js';
export type { Ingredient, IngredientNeed, NeedReason, RecipePlan } from './kitchen/recipe.js';
export { compareCookVsOrder, LINE_BALL_PAISE } from './kitchen/arbitrage.js';
export type { CookOption, OrderOption, Comparison, Verdict } from './kitchen/arbitrage.js';
export { fetchPage, isPrivateAddress, stripMarkup } from './kitchen/fetch-page.js';
export type { FetchPageOptions, FetchPageResult } from './kitchen/fetch-page.js';
export { kitchenTools } from './kitchen/tools.js';
export type { KitchenStore, KitchenToolOptions } from './kitchen/tools.js';

export { splitAcrossCap } from './group/split.js';
export type { MemberBasket, SplitOrder, SplitResult } from './group/split.js';
export { settle, allocateProportionally, describeSettlement } from './group/settle.js';
export type { MemberSubtotal, Share, Settlement } from './group/settle.js';

export { careTools } from './care/tools.js';
export type { CareStore } from './care/tools.js';
