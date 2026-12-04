import type { ClassifierSignals, RequestFacts } from "./classifier-signals.js";
import type { BillableModelUsage } from "./model-cost.js";
import type { MerchantPreferenceSummary } from "./merchant-preferences.js";
import type { ToolResult } from "./tools/result.js";
import type { RawToolCall } from "./types.js";
import type {
  AddInternalNoteInput,
  AwaitCustomerPhotoInput,
  AwaitOrderVerificationInput,
  SendReplyInput,
  SendEmailInput,
  UpdateThreadStatusInput,
  UpdateThreadTagInput,
} from "./tools/registry/index.js";

// Module-supplied I/O sink for the thread-coupled tools. Support wires this to
// the dashboard messaging stack (Postmark/IG/email); a thread-less module leaves
// it absent and these tools are filtered out of its tool set. Keeping it injected
// is what lets the executor live in a shared package that cannot import a message
// provider.
export interface AgentIO {
  addInternalNote(input: AddInternalNoteInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
  sendReply(input: SendReplyInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
  sendEmail(input: SendEmailInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
  updateThreadStatus(input: UpdateThreadStatusInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
  updateThreadTag(input: UpdateThreadTagInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
  /** Optional so a host that never plans support threads need not supply it. */
  awaitCustomerPhoto?(input: AwaitCustomerPhotoInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
  awaitOrderVerification?(input: AwaitOrderVerificationInput, execution?: AgentExecutionIdentity): Promise<ToolResult>;
}

export interface AgentExecutionIdentity {
  operationId: string;
  executionId: string;
  /** Durable request being answered, when this execution belongs to one. */
  agentRequestId?: string;
  /** Durable task whose customer-facing response this execution delivers. */
  agentTaskId?: string;
}

export interface ShopifyOrderSummary {
  id: string;
  name: string;
  created_at: string;
  financial_status: string | null;
  fulfillment_status: string | null;
  total_price: string;
  currency?: string | null;
  items: {
    line_item_id: string | null;
    title: string;
    variant_title?: string;
    quantity: number;
    variant_id: string | null;
    fulfillable_quantity: number | null;
    current_quantity: number | null;
    fulfillment_status: string | null;
  }[];
  shipping_address: {
    address1: string | null;
    address2: string | null;
    city: string | null;
    province: string | null;
    zip: string | null;
    country: string | null;
  } | null;
}

export type AgentImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export type AgentMessageAttachment =
  | {
      type: "image";
      reference: string;
      status: "available";
      mediaType: AgentImageMediaType;
      data: string;
    }
  | {
      type: "image";
      reference: string;
      status: "unavailable";
    };

export interface AgentRecentMessage {
  /** Stored message identity, used to separate the current request from history. */
  id?: string;
  senderType: string;
  contentText: string | null;
  /** The runtime's line sent after contentText, which the agent did not write. */
  runtimeFooter?: string;
  attachments?: AgentMessageAttachment[];
  /** Runtime-owned state of the task this historical message belongs to. */
  task?: { id: string; status: import("@prisma/client").AgentTaskStatus };
}

// Who the agent is talking to, when that is not simply "the merchant's known
// customer". `guest` is an anonymous storefront shopper: no verified identity,
// and nothing they say — an order number, an email, a Shopify ID — makes them
// one. It lives on the base context because enforcement happens in the shared
// executor, which is module-agnostic. Absent means the channel carries its own
// identity (email address, IG sender, operator binding) as it always has.
//
// `verified` is that same anonymous shopper after they proved control of the
// address on a specific order, by entering a code mailed to it. The proving
// happens entirely outside the agent — the host runs the challenge and the
// model only ever observes the result — so nothing the shopper says to the
// agent can produce this state either. It is scoped to the orders in
// `verifiedOrders` and never to a person: verification says "you can see this
// order", not "you are this customer".
export type AgentAuthState = "guest" | "verified";

// An order this session has proven control of. Both forms are carried because
// the tools take different keys — `get_order_by_name` a name, `get_order_tracking`
// a numeric id — and re-resolving one from the other at policy time would mean a
// Shopify round trip inside a permission check.
export interface VerifiedOrderRef {
  orderName: string;
  orderId: string;
}

// Why the rest of this turn may not run action-category tools. Set by a module
// control tool when the thing the merchant was adjudicating is not there: their
// message authorized *that* item, so it authorizes nothing the model picks
// instead. `code` is what control flow reads; `message` is for the merchant.
export interface ActionAuthorityBlock {
  code: "adjudicated_item_missing";
  message: string;
}

// The turn's standing to run action-category tools, as an object rather than a
// field: every tool call runs on a shallow copy of the turn's context, and a
// field written on a copy is gone when the call returns. Every copy shares this
// one by reference, so a withdrawal reaches the rest of the turn.
export interface TurnActionAuthority {
  block: ActionAuthorityBlock | null;
}

// Turn-scoped and one-way: the first withdrawal stands, and nothing clears it,
// because nothing later in a turn can retroactively authorize what the merchant
// never saw. executeAgentToolCall creates the holder on the turn's context
// before any tool runs; creating it here covers a context no turn owns.
export function withdrawActionAuthority(ctx: BaseAgentContext, block: ActionAuthorityBlock): void {
  ctx.actionAuthority ??= { block: null };
  ctx.actionAuthority.block ??= block;
}

// Module-agnostic agent context: the org identity and the conversation any
// module's agent loop operates on. Future modules compose their own context on
// top of this base.
// Durable per-task model budget, supplied by hosts that own a persisted task.
// The reservation is taken before the provider is contacted so a crashed
// attempt cannot hand a new process a fresh allowance.
export interface TaskModelBudget {
  reserveModelCall: () => Promise<void>;
  recordModelUsage: (usage: BillableModelUsage, model: string) => Promise<void>;
}

export interface BaseAgentContext {
  // Checked at model/tool boundaries; hosts use this to fence a lost lease.
  assertExecutionAllowed?: () => void;
  // Absent for hosts with no durable task; their budgets stay turn-scoped.
  taskBudget?: TaskModelBudget;
  // Once its block is set, no action-category tool runs again in this turn
  // (withdrawActionAuthority).
  actionAuthority?: TurnActionAuthority;
  /** Runtime-owned identity for the current non-read operation, including non-provider writes. */
  execution?: AgentExecutionIdentity;
  /** Runtime-owned durable identities; never accepted from model input. */
  agentRequestId?: string;
  agentTaskId?: string;
  orgId: string;
  orgName: string;
  authState?: AgentAuthState;
  // Empty unless `authState` is "verified". Order-scoped rather than
  // customer-scoped, so verifying one order never widens to the rest of that
  // customer's history.
  verifiedOrders?: VerifiedOrderRef[];
  recentMessages: AgentRecentMessage[];
  shopify: {
    shop: string;
    accessToken: string;
    /** See `ShopifyContext.renewAccessToken`. */
    renewAccessToken?: (refused: string) => Promise<string | null>;
    // Host-generated identity for one tool call. Mutations that support
    // provider idempotency derive their stable provider key from this value.
    operationId?: string;
    // Durable execution enclosing the operation. Kept distinct from the
    // per-call operation id in typed receipts.
    executionId?: string;
    // The OAuth grant this token was issued with. A token keeps its grant, so an
    // install that predates a capability expansion is short of the scopes that
    // expansion added; tools declaring those scopes are withheld rather than
    // failing at the provider. Empty when no grant was ever recorded.
    grantedScopes: readonly string[];
  } | null;
  // Module-supplied escalation/flag sink. Support routes a thread to a human;
  // a thread-less module records a finding. Every module must declare its path.
  escalate: (reason: string) => Promise<void>;
  // Module-supplied "ask the merchant a clarifying question" sink — the soft
  // sibling of escalate. Thread-coupled (it needs a surface to show the question
  // and collect the answer), so optional: thread-less modules omit it and the
  // ask_operator tool is filtered out of their tool set.
  askOperator?: (question: string) => Promise<void>;
  // Module-supplied I/O sink for the thread-coupled tools. Absent for thread-less
  // modules, whose tool sets exclude these tools.
  io?: AgentIO;
}

// What the customer has supplied toward the current request, counted from the
// stored attachments rather than the hydrated images, which are channel-limited
// and capped.
export interface RequestEvidence {
  /**
   * Stored references (URLs or `blob:` refs) of the image attachments on customer
   * messages, oldest first: only those since the photo request while one is pending.
   */
  customerImages: string[];
  /** When the agent asked for a photo of the damage (ISO 8601); null when it has not. */
  photoRequestedAt: string | null;
}

/**
 * One order an Instagram sender was asked to confirm, and
 * what came of it. Gateway code compares their own message with the order's email
 * or shipping zip on Shopify; nothing here is ever the model's judgement.
 */
export interface OrderVerificationRecord {
  /** Normalized with order-reference's `normalizeOrderName`; null while the agent asks which order. */
  orderName: string | null;
  /** Shopify's numeric id once verified, else null. */
  orderId: string | null;
  method: "email" | "zip" | null;
  /** The thread whose agent asked last. */
  threadId: string | null;
  requestedAt: Date;
  /** Times the agent has asked about this order. */
  asks: number;
  /** Values compared for this order: one per email or zip a message carried. */
  attempts: number;
  /** The newest customer message that carried an email or zip and was compared. */
  answeredMessageId: string | null;
  verifiedAt: Date | null;
  /** The request the agent asked about, for the turn the answer lands on. */
  requestFacts: RequestFacts | null;
  /** That request asked for compensation. */
  compensationRequested: boolean;
}

// Support module context: the base plus the ticket, customer, Shopify linkage,
// recent orders, and KB articles the support agent needs.
export interface SupportContext extends BaseAgentContext {
  /** Runtime-selected unanswered customer messages; earlier turns are context only. */
  currentCustomerMessageIds?: readonly string[];
  thread: {
    id: string;
    status: string;
    channelType: string;
    tag: string | null;
    aiSummary: string | null;
    shopifyCustomerId: string | null;
    /** Message the persisted classifier evidence describes. */
    requestSourceMessageId?: string | null;
    /** Current newest customer message, used to reject stale classifier evidence. */
    latestCustomerMessageId?: string | null;
  };
  customer: {
    id: string;
    name: string | null;
    platformId: string;
  };
  openThreadCount: number;
  recentOrders: ShopifyOrderSummary[];
  recentOrdersFetchFailed?: boolean;
  /**
   * The knowledge-base pre-fetch failed, as distinct from the store having no
   * matching article. Operation evidence: the turn continues, and the plan
   * carries `kb_fetch_failed` so a reply written without documented policy is
   * not shown to the merchant as though the policy had been consulted.
   */
  kbFetchFailed?: boolean;
  linkedShopifyCustomerName: string | null;
  kbArticles: { title: string; body: string }[];
  merchantPreferences: MerchantPreferenceSummary[];
  // Operator channel only: a host-rendered, opaque snapshot of what is awaiting the
  // merchant's decision (pending plan incl. draft bodies, pending question, digest
  // age). The core treats it as a string and drops it into the operator prompt's
  // `## Pending state` section; no gateway concept leaks into the package.
  operatorLedger?: string;
  // Dashboard Concierge only: the merchant is at the desk, so navigation tools apply.
  operatorDeskMode?: boolean;
  // Structured classifier signals persisted on the thread (Phase 1). Optional:
  // present only for classified inbound threads. Routing (Phase 2) reads it;
  // absent/null means fall back to the regex path.
  classifierSignals?: ClassifierSignals | null;
  // Absent on hosts that do not load it, which reads as no photo and no request.
  requestEvidence?: RequestEvidence;
  /**
   * This sender's order confirmations, on Instagram threads only.
   * Separate from `authState`/`verifiedOrders`, which switch on the storefront
   * policy. Read through `orderVerificationState`.
   */
  orderVerifications?: OrderVerificationRecord[];
}

export type AgentContext = SupportContext;

export type AgentActionStatus = "success" | "error" | "policy_block" | "escalated" | "unknown";
export type AgentActionMode = "human_approved" | "auto_executed" | "read_only";

export interface ActionEntry {
  tool: string;
  result: string;
  input?: unknown;
  /** Stable model/plan call id; joins runtime evidence to the approved step. */
  toolCallId?: string;
  providerOperationKey?: string;
  durationMs?: number;
  status: AgentActionStatus;
  mode?: AgentActionMode;
  errorDetail?: string;
  category?: string;
  /** Validated provider/runtime observation. New writes never derive it from result text. */
  receipt?: import("./tools/result.js").ReceiptV1;
  /** Set when the executor held back an approved message that would not be true. */
  withheld?: ApprovedMessageWithheld;
}

/**
 * Why an approved customer message was not sent: an approved write did not
 * succeed, or a placeholder had no successful receipt to fill it. A provider
 * that failed to deliver a true message is a delivery failure, not this.
 */
export type ApprovedMessageWithheld = "approved_action_failed" | "placeholder_unfilled";

export interface AgentResult {
  summary: string;
  actionsPerformed: ActionEntry[];
  /** Writes the turn held for the merchant's yes, bound as they will run. */
  heldForYes?: RawToolCall[];
  /** The runtime's line sent after `summary`: each held change and how to approve it. */
  runtimeFooter?: string;
}
