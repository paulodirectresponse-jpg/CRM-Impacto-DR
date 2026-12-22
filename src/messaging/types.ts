export type MessageChannel = "instagram" | "facebook";

export type InboxAiProvider = "ollama_local" | "openai_api";
export type AiReplyTaskPurpose = "manual_suggestion" | "automatic_reply";
export type AiReplyTaskStatus = "pending" | "claimed" | "completed" | "failed";

export interface AiReplyTask {
  id: string;
  conversationId: string;
  inboundMessageId: string;
  purpose: AiReplyTaskPurpose;
  status: AiReplyTaskStatus;
  systemPrompt: string;
  userPrompt: string;
  suggestion?: InboxAiReplySuggestion;
  workerId?: string;
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  finishedAt?: string;
  errorCode?: string;
  errorMessage?: string;
}

export type ConversationStatus =
  | "open"
  | "waiting_reply"
  | "needs_human"
  | "paused"
  | "closed";

export type MessageDirection = "inbound" | "outbound";

export type MessageStatus =
  | "queued"
  | "sent"
  | "received"
  | "failed"
  | "unknown"
  | "cancelled";

export type OutboundJobKind =
  | "initial"
  | "follow_up_24h"
  | "follow_up_48h"
  | "reply";

export type OutboundJobStatus =
  | "pending"
  | "claimed"
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled";

export type ChannelRuntimeStatus =
  | "connected"
  | "disconnected"
  | "needs_login"
  | "error";

export interface Conversation {
  id: string;
  leadId: string;
  channel: MessageChannel;
  status: ConversationStatus;
  externalThreadId?: string;
  externalParticipantId?: string;
  lastMessageAt?: string;
  lastMessagePreview?: string;
  lastInboundAt?: string;
  lastOutboundAt?: string;
  autoArchiveAt?: string | null;
  aiLastProcessedInboundMessageId?: string;
  aiLastAction?: InboxAiAction;
  aiHandoffReason?: string | null;
  unreadCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  leadId: string;
  channel: MessageChannel;
  direction: MessageDirection;
  kind?: OutboundJobKind;
  status: MessageStatus;
  text: string;
  externalMessageId?: string;
  queuedAt?: string;
  sentAt?: string;
  receivedAt?: string;
  errorCode?: string;
  errorMessage?: string;
  actor?: "paulo" | "ai" | "system" | "lead";
  createdAt: string;
}

export interface OutboundFollowUp {
  kind: "follow_up_24h" | "follow_up_48h";
  text: string;
}

export interface OutboundJob {
  id: string;
  conversationId: string;
  leadId: string;
  channel: MessageChannel;
  kind: OutboundJobKind;
  followUps?: OutboundFollowUp[];
  status: OutboundJobStatus;
  messageId: string;
  text: string;
  scheduledAt: string;
  idempotencyKey: string;
  actor?: "paulo" | "ai" | "system";
  attemptCount: number;
  workerId?: string;
  claimedAt?: string;
  finishedAt?: string;
  externalMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutboundRecipient {
  companyName?: string;
  instagramUrl?: string;
  facebookUrl?: string;
  primaryChannel?: MessageChannel;
}

export type ClaimedOutboundJob = OutboundJob & { recipient: OutboundRecipient | null };

export type InboxAiCategory =
  | "interest"
  | "preview_request"
  | "price"
  | "objection"
  | "meeting"
  | "not_interested"
  | "complaint"
  | "other";

export type InboxAiAction = "auto_reply" | "draft" | "handoff" | "no_reply";

export interface InboxAiReplySuggestion {
  category: InboxAiCategory;
  action: InboxAiAction;
  replyText: string;
  reason: string;
}

export interface UnmatchedInboundMessage {
  id: string;
  channel: MessageChannel;
  profileUsername: string;
  accountId?: string;
  senderUsername?: string;
  senderName?: string;
  externalParticipantId: string;
  externalMessageId: string;
  deliveryId?: string;
  text: string;
  createdAt: string;
  receivedAt: string;
  status: "pending" | "linked";
  linkedLeadId?: string;
}

export interface ChannelConnectionStatus {
  channel: MessageChannel;
  status: ChannelRuntimeStatus;
  lastHeartbeatAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  updatedAt: string;
}
