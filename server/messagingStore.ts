import { createHash, randomUUID } from "node:crypto";
import { adminDb } from "./firebaseAdmin";
import type {
  ChannelConnectionStatus,
  Conversation,
  ConversationMessage,
  AiReplyTask,
  InboxAiAction,
  InboxAiReplySuggestion,
  MessageChannel,
  MessageDirection,
  MessageStatus,
  OutboundFollowUp,
  OutboundJob,
  OutboundJobKind,
  OutboundJobStatus,
  UnmatchedInboundMessage,
} from "../src/messaging/types";

const conversations = adminDb.collection("conversations");
const channelConnections = adminDb.collection("channelConnections");
const outboundJobs = adminDb.collection("outboundJobs");
const unmatchedInbound = adminDb.collection("unmatchedInbound");
const aiReplyTasks = adminDb.collection("aiReplyTasks");

function stripUndefinedDeep<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((item) => stripUndefinedDeep(item)) as T;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) result[key] = stripUndefinedDeep(item);
  }
  return result as T;
}

function nowIso(): string {
  return new Date().toISOString();
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 40);
}

function stableId(prefix: string, value: string): string {
  return prefix + "_" + digest(value);
}

function conversationIdFor(leadId: string, channel: MessageChannel): string {
  return stableId("conv", leadId + ":" + channel);
}

function asConversation(id: string, data: Record<string, any>): Conversation {
  return { ...data, id } as Conversation;
}

function asMessage(id: string, data: Record<string, any>): ConversationMessage {
  return { ...data, id } as ConversationMessage;
}

function asJob(id: string, data: Record<string, any>): OutboundJob {
  return { ...data, id } as OutboundJob;
}

function asAiReplyTask(id: string, data: Record<string, any>): AiReplyTask {
  return { ...data, id } as AiReplyTask;
}

export async function ensureConversation(input: {
  leadId: string;
  channel: MessageChannel;
  externalThreadId?: string;
  externalParticipantId?: string;
}): Promise<Conversation> {
  const id = conversationIdFor(input.leadId, input.channel);
  const ref = conversations.doc(id);
  const now = nowIso();

  return adminDb.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (snapshot.exists) {
      const current = asConversation(snapshot.id, snapshot.data() || {});
      const patch: Partial<Conversation> = { updatedAt: now };
      if (input.externalThreadId) patch.externalThreadId = input.externalThreadId;
      if (input.externalParticipantId) patch.externalParticipantId = input.externalParticipantId;
      transaction.set(ref, stripUndefinedDeep(patch), { merge: true });
      return { ...current, ...patch };
    }

    const conversation: Conversation = {
      id,
      leadId: input.leadId,
      channel: input.channel,
      status: "open",
      externalThreadId: input.externalThreadId,
      externalParticipantId: input.externalParticipantId,
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    transaction.set(ref, stripUndefinedDeep(conversation));
    return conversation;
  });
}

export async function setConversationAiOutcome(input: {
  conversationId: string;
  inboundMessageId: string;
  action: InboxAiAction;
  reason?: string;
}): Promise<boolean> {
  const ref = conversations.doc(input.conversationId);
  const now = nowIso();
  return adminDb.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new Error("Conversation not found.");
    const current = asConversation(snapshot.id, snapshot.data() || {});
    if (current.aiLastProcessedInboundMessageId === input.inboundMessageId) return false;

    const needsHuman = input.action === "draft" || input.action === "handoff";
    const patch: Partial<Conversation> = {
      aiLastProcessedInboundMessageId: input.inboundMessageId,
      aiLastAction: input.action,
      aiHandoffReason: needsHuman ? (input.reason || "Revise a resposta antes de enviar.") : null,
      updatedAt: now,
    };
    if (needsHuman) patch.status = "needs_human";
    transaction.set(ref, stripUndefinedDeep(patch), { merge: true });
    return true;
  });
}

export async function enqueueAiReplyTask(input: {
  conversationId: string;
  inboundMessageId: string;
  purpose: AiReplyTask["purpose"];
  systemPrompt: string;
  userPrompt: string;
  idempotencyKey: string;
}): Promise<{ task: AiReplyTask; duplicate: boolean }> {
  if (!input.systemPrompt.trim() || !input.userPrompt.trim()) throw new Error("AI task prompts are required.");
  if (!input.idempotencyKey.trim()) throw new Error("AI task idempotency key is required.");
  const id = stableId("ai", input.idempotencyKey);
  const ref = aiReplyTasks.doc(id);
  const conversationRef = conversations.doc(input.conversationId);
  const now = nowIso();

  return adminDb.runTransaction(async (transaction) => {
    const [conversationSnapshot, taskSnapshot] = await Promise.all([
      transaction.get(conversationRef),
      transaction.get(ref),
    ]);
    if (!conversationSnapshot.exists) throw new Error("Conversation not found.");
    if (taskSnapshot.exists) {
      const existing = asAiReplyTask(taskSnapshot.id, taskSnapshot.data() || {});
      if (input.purpose === "manual_suggestion" && existing.status === "failed") {
        const retried: AiReplyTask = {
          ...existing,
          status: "pending",
          suggestion: undefined,
          workerId: undefined,
          claimedAt: undefined,
          finishedAt: undefined,
          errorCode: undefined,
          errorMessage: undefined,
          updatedAt: now,
        };
        transaction.set(ref, stripUndefinedDeep(retried));
        return { task: retried, duplicate: false };
      }
      return { task: existing, duplicate: true };
    }

    const task: AiReplyTask = {
      id,
      conversationId: input.conversationId,
      inboundMessageId: input.inboundMessageId,
      purpose: input.purpose,
      status: "pending",
      systemPrompt: input.systemPrompt.slice(0, 12000),
      userPrompt: input.userPrompt.slice(0, 40000),
      createdAt: now,
      updatedAt: now,
    };
    transaction.set(ref, stripUndefinedDeep(task));
    return { task, duplicate: false };
  });
}

export async function getAiReplyTask(id: string): Promise<AiReplyTask | null> {
  const snapshot = await aiReplyTasks.doc(id).get();
  return snapshot.exists ? asAiReplyTask(snapshot.id, snapshot.data() || {}) : null;
}

export async function claimPendingAiReplyTasks(input: {
  workerId: string;
  limit?: number;
  now?: string;
}): Promise<AiReplyTask[]> {
  const now = input.now || nowIso();
  const staleBefore = new Date(new Date(now).getTime() - 15 * 60 * 1000).toISOString();
  const staleSnapshot = await aiReplyTasks.where("status", "==", "claimed").limit(100).get();
  for (const doc of staleSnapshot.docs) {
    await adminDb.runTransaction(async (transaction) => {
      const currentSnapshot = await transaction.get(doc.ref);
      if (!currentSnapshot.exists) return;
      const current = asAiReplyTask(currentSnapshot.id, currentSnapshot.data() || {});
      if (current.status === "claimed" && current.claimedAt && current.claimedAt < staleBefore) {
        transaction.set(doc.ref, { status: "pending", workerId: null, claimedAt: null, updatedAt: now }, { merge: true });
      }
    });
  }

  const limit = Math.max(1, Math.min(input.limit || 1, 5));
  const snapshot = await aiReplyTasks.where("status", "==", "pending").limit(100).get();
  const due = snapshot.docs
    .map((doc) => asAiReplyTask(doc.id, doc.data()))
    .filter((task) => task.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, limit);
  const claimed: AiReplyTask[] = [];

  for (const candidate of due) {
    const ref = aiReplyTasks.doc(candidate.id);
    const task = await adminDb.runTransaction(async (transaction) => {
      const currentSnapshot = await transaction.get(ref);
      if (!currentSnapshot.exists) return null;
      const current = asAiReplyTask(currentSnapshot.id, currentSnapshot.data() || {});
      if (current.status !== "pending") return null;
      const updated: AiReplyTask = {
        ...current,
        status: "claimed",
        workerId: input.workerId,
        claimedAt: now,
        updatedAt: now,
      };
      transaction.set(ref, stripUndefinedDeep(updated));
      return updated;
    });
    if (task) claimed.push(task);
  }
  return claimed;
}

export async function finishAiReplyTask(input: {
  taskId: string;
  workerId: string;
  suggestion?: InboxAiReplySuggestion;
  errorCode?: string;
  errorMessage?: string;
}): Promise<AiReplyTask> {
  const ref = aiReplyTasks.doc(input.taskId);
  const now = nowIso();
  return adminDb.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new Error("AI reply task not found.");
    const current = asAiReplyTask(snapshot.id, snapshot.data() || {});
    if (current.status === "completed" || current.status === "failed") return current;
    if (current.status !== "claimed" || current.workerId !== input.workerId) {
      throw new Error("AI reply task is not claimed by this worker.");
    }
    const completed = Boolean(input.suggestion);
    const updated: AiReplyTask = {
      ...current,
      status: completed ? "completed" : "failed",
      suggestion: input.suggestion,
      errorCode: completed ? undefined : (input.errorCode || "LOCAL_AI_FAILED"),
      errorMessage: completed ? undefined : (input.errorMessage || "Ollama local não conseguiu gerar uma resposta.").slice(0, 500),
      finishedAt: now,
      updatedAt: now,
    };
    transaction.set(ref, stripUndefinedDeep(updated));
    return updated;
  });
}

export async function getConversation(id: string): Promise<Conversation | null> {
  const snapshot = await conversations.doc(id).get();
  return snapshot.exists ? asConversation(snapshot.id, snapshot.data() || {}) : null;
}

export async function listConversations(input: {
  limit?: number;
  channel?: MessageChannel;
  status?: Conversation["status"];
} = {}): Promise<Conversation[]> {
  const limit = Math.max(1, Math.min(input.limit || 50, 100));
  const snapshot = await conversations.orderBy("updatedAt", "desc").limit(Math.min(300, limit * 4)).get();
  return snapshot.docs
    .map((doc) => asConversation(doc.id, doc.data()))
    .filter((item) => !input.channel || item.channel === input.channel)
    .filter((item) => !input.status || item.status === input.status)
    .slice(0, limit);
}

export async function listMessages(conversationId: string, limit = 100): Promise<ConversationMessage[]> {
  const safeLimit = Math.max(1, Math.min(limit, 200));
  const snapshot = await conversations
    .doc(conversationId)
    .collection("messages")
    .orderBy("createdAt", "desc")
    .limit(safeLimit)
    .get();
  return snapshot.docs.map((doc) => asMessage(doc.id, doc.data())).reverse();
}

export async function appendMessage(input: {
  conversationId: string;
  direction: MessageDirection;
  status: MessageStatus;
  text: string;
  externalMessageId?: string;
  actor?: ConversationMessage["actor"];
  createdAt?: string;
  errorCode?: string;
  errorMessage?: string;
}): Promise<{ message: ConversationMessage; duplicate: boolean }> {
  const conversationRef = conversations.doc(input.conversationId);
  const now = nowIso();
  const messageKey = input.externalMessageId
    ? "external:" + input.externalMessageId
    : "local:" + randomUUID();
  const messageId = stableId("msg", messageKey);
  const messageRef = conversationRef.collection("messages").doc(messageId);

  return adminDb.runTransaction(async (transaction) => {
    const [conversationSnapshot, messageSnapshot] = await Promise.all([
      transaction.get(conversationRef),
      transaction.get(messageRef),
    ]);
    if (!conversationSnapshot.exists) throw new Error("Conversation not found.");
    if (messageSnapshot.exists) {
      return { message: asMessage(messageSnapshot.id, messageSnapshot.data() || {}), duplicate: true };
    }

    const conversation = asConversation(conversationSnapshot.id, conversationSnapshot.data() || {});
    const createdAt = input.createdAt || now;
    const message: ConversationMessage = {
      id: messageId,
      conversationId: input.conversationId,
      leadId: conversation.leadId,
      channel: conversation.channel,
      direction: input.direction,
      status: input.status,
      text: input.text,
      externalMessageId: input.externalMessageId,
      actor: input.actor,
      createdAt,
      receivedAt: input.direction === "inbound" ? createdAt : undefined,
      sentAt: input.direction === "outbound" && input.status === "sent" ? createdAt : undefined,
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
    };

    const patch: Partial<Conversation> = {
      lastMessageAt: createdAt,
      lastMessagePreview: input.text.trim().slice(0, 180),
      updatedAt: now,
      status: input.direction === "inbound" ? "open" : conversation.status,
      autoArchiveAt: input.direction === "inbound" ? null : conversation.autoArchiveAt,
      unreadCount: input.direction === "inbound" ? (conversation.unreadCount || 0) + 1 : conversation.unreadCount || 0,
    };
    if (input.direction === "inbound") patch.lastInboundAt = createdAt;
    if (input.direction === "outbound" && input.status === "sent") {
      patch.lastOutboundAt = createdAt;
      patch.status = "waiting_reply";
    }

    transaction.set(messageRef, stripUndefinedDeep(message));
    transaction.set(conversationRef, patch, { merge: true });
    return { message, duplicate: false };
  });
}

export async function markConversationRead(conversationId: string): Promise<void> {
  const ref = conversations.doc(conversationId);
  const snapshot = await ref.get();
  if (!snapshot.exists || Number(snapshot.data()?.unreadCount || 0) === 0) return;
  await ref.set({ unreadCount: 0, updatedAt: nowIso() }, { merge: true });
}

export async function enqueueOutbound(input: {
  conversationId: string;
  kind: OutboundJobKind;
  text: string;
  followUps?: OutboundFollowUp[];
  scheduledAt?: string;
  idempotencyKey: string;
  actor?: "paulo" | "ai" | "system";
}): Promise<{ job: OutboundJob; duplicate: boolean }> {
  if (!input.text.trim()) throw new Error("Outbound message text is required.");
  if (!input.idempotencyKey.trim()) throw new Error("Idempotency key is required.");
  if (input.followUps?.length && input.kind !== "initial") {
    throw new Error("Follow-ups can only be attached to an initial message.");
  }
  if (input.followUps && (
    input.followUps.length > 2 ||
    input.followUps.some((item) => !item.text.trim() || !["follow_up_24h", "follow_up_48h"].includes(item.kind)) ||
    new Set(input.followUps.map((item) => item.kind)).size !== input.followUps.length
  )) {
    throw new Error("The follow-up sequence must contain unique, non-empty messages.");
  }
  const conversationRef = conversations.doc(input.conversationId);
  const jobId = stableId("job", input.idempotencyKey);
  const messageId = stableId("msg", "queued:" + input.idempotencyKey);
  const jobRef = outboundJobs.doc(jobId);
  const messageRef = conversationRef.collection("messages").doc(messageId);
  const now = nowIso();

  return adminDb.runTransaction(async (transaction) => {
    const [conversationSnapshot, jobSnapshot] = await Promise.all([
      transaction.get(conversationRef),
      transaction.get(jobRef),
    ]);
    if (!conversationSnapshot.exists) throw new Error("Conversation not found.");
    if (jobSnapshot.exists) {
      return { job: asJob(jobSnapshot.id, jobSnapshot.data() || {}), duplicate: true };
    }

    const conversation = asConversation(conversationSnapshot.id, conversationSnapshot.data() || {});
    if (conversation.status === "paused" || conversation.status === "closed") {
      throw new Error("Conversation is paused or closed.");
    }

    const job: OutboundJob = {
      id: jobId,
      conversationId: input.conversationId,
      leadId: conversation.leadId,
      channel: conversation.channel,
      kind: input.kind,
      followUps: input.kind === "initial" ? input.followUps?.filter((item) => item.text.trim()) : undefined,
      status: "pending",
      messageId,
      text: input.text.trim(),
      scheduledAt: input.scheduledAt || now,
      idempotencyKey: digest(input.idempotencyKey),
      actor: input.actor || "system",
      attemptCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const message: ConversationMessage = {
      id: messageId,
      conversationId: input.conversationId,
      leadId: conversation.leadId,
      channel: conversation.channel,
      direction: "outbound",
      kind: input.kind,
      status: "queued",
      text: input.text.trim(),
      actor: input.actor || "system",
      queuedAt: now,
      createdAt: now,
    };

    transaction.set(jobRef, stripUndefinedDeep(job));
    transaction.set(messageRef, stripUndefinedDeep(message));
    transaction.set(conversationRef, { updatedAt: now, lastMessagePreview: input.text.trim().slice(0, 180) }, { merge: true });
    return { job, duplicate: false };
  });
}

async function markStaleClaimsUnknown(now: string): Promise<void> {
  const staleBefore = new Date(new Date(now).getTime() - 15 * 60 * 1000).toISOString();
  const snapshot = await outboundJobs.where("status", "==", "claimed").limit(100).get();
  const stale = snapshot.docs
    .map((doc) => asJob(doc.id, doc.data()))
    .filter((job) => !!job.claimedAt && job.claimedAt < staleBefore);

  for (const candidate of stale) {
    await adminDb.runTransaction(async (transaction) => {
      const jobRef = outboundJobs.doc(candidate.id);
      const jobSnapshot = await transaction.get(jobRef);
      if (!jobSnapshot.exists) return;
      const current = asJob(jobSnapshot.id, jobSnapshot.data() || {});
      if (current.status !== "claimed" || !current.claimedAt || current.claimedAt >= staleBefore) return;

      const conversationRef = conversations.doc(current.conversationId);
      const messageRef = conversationRef.collection("messages").doc(current.messageId);
      const [conversationSnapshot, messageSnapshot] = await Promise.all([
        transaction.get(conversationRef),
        transaction.get(messageRef),
      ]);
      transaction.set(jobRef, {
        status: "unknown",
        errorCode: "WORKER_LOST",
        errorMessage: "O worker parou após reivindicar o job. Verifique a conversa antes de reenviar.",
        finishedAt: now,
        updatedAt: now,
      }, { merge: true });
      if (messageSnapshot.exists) {
        transaction.set(messageRef, {
          status: "unknown",
          errorCode: "WORKER_LOST",
          errorMessage: "O envio pode ou não ter ocorrido. Não haverá reenvio automático.",
        }, { merge: true });
      }
      if (conversationSnapshot.exists) {
        transaction.set(conversationRef, { status: "needs_human", updatedAt: now }, { merge: true });
      }
    });
  }
}

export async function claimDueOutboundJobs(input: {
  workerId: string;
  channel?: MessageChannel;
  limit?: number;
  now?: string;
}): Promise<OutboundJob[]> {
  const now = input.now || nowIso();
  const limit = Math.max(1, Math.min(input.limit || 10, 25));
  await markStaleClaimsUnknown(now);
  const snapshot = await outboundJobs.where("status", "==", "pending").orderBy("scheduledAt", "asc").limit(500).get();
  const due = snapshot.docs
    .map((doc) => asJob(doc.id, doc.data()))
    .filter((job) => job.status === "pending" && job.scheduledAt <= now && (!input.channel || job.channel === input.channel))
    .slice(0, limit);

  const claimed: OutboundJob[] = [];
  for (const candidate of due) {
    const ref = outboundJobs.doc(candidate.id);
    const next = await adminDb.runTransaction(async (transaction) => {
      const currentSnapshot = await transaction.get(ref);
      if (!currentSnapshot.exists) return null;
      const current = asJob(currentSnapshot.id, currentSnapshot.data() || {});
      if (current.status !== "pending" || current.scheduledAt > now) return null;
      const updated: OutboundJob = {
        ...current,
        status: "claimed",
        workerId: input.workerId,
        claimedAt: now,
        attemptCount: current.attemptCount + 1,
        updatedAt: now,
      };
      transaction.set(ref, stripUndefinedDeep(updated));
      return updated;
    });
    if (next) claimed.push(next);
  }
  return claimed;
}

export async function finishOutboundJob(input: {
  jobId: string;
  workerId: string;
  outcome: "sent" | "failed" | "unknown";
  externalMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
}): Promise<OutboundJob> {
  const jobRef = outboundJobs.doc(input.jobId);
  const now = nowIso();

  return adminDb.runTransaction(async (transaction) => {
    const jobSnapshot = await transaction.get(jobRef);
    if (!jobSnapshot.exists) throw new Error("Outbound job not found.");
    const current = asJob(jobSnapshot.id, jobSnapshot.data() || {});
    if (current.status !== "claimed" || current.workerId !== input.workerId) {
      throw new Error("Outbound job is not claimed by this worker.");
    }

    const conversationRef = conversations.doc(current.conversationId);
    const messageRef = conversationRef.collection("messages").doc(current.messageId);
    const conversationSnapshot = await transaction.get(conversationRef);
    const messageSnapshot = await transaction.get(messageRef);
    const status: OutboundJobStatus = input.outcome;
    const updated: OutboundJob = {
      ...current,
      status,
      externalMessageId: input.externalMessageId,
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
      finishedAt: input.outcome === "unknown" ? undefined : now,
      updatedAt: now,
    };

    transaction.set(jobRef, stripUndefinedDeep(updated));
    if (messageSnapshot.exists) {
      transaction.set(messageRef, stripUndefinedDeep({
        status: input.outcome,
        externalMessageId: input.externalMessageId,
        sentAt: input.outcome === "sent" ? now : undefined,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
      }), { merge: true });
    }
    if (conversationSnapshot.exists) {
      const patch: Partial<Conversation> = { updatedAt: now };
      if (input.outcome === "sent") {
        patch.lastMessageAt = now;
        patch.lastOutboundAt = now;
        patch.status = "waiting_reply";
        if (current.kind === "initial") {
          patch.autoArchiveAt = new Date(new Date(now).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
        }
      }
      if (input.outcome === "unknown") patch.status = "needs_human";
      transaction.set(conversationRef, patch, { merge: true });
    }
    if (input.outcome === "sent" && current.kind === "initial" && current.followUps?.length) {
      for (const followUp of current.followUps) {
        const delayHours = followUp.kind === "follow_up_24h" ? 24 : 72;
        const scheduledAt = new Date(new Date(now).getTime() + delayHours * 60 * 60 * 1000).toISOString();
        const idempotencyKey = digest(current.idempotencyKey + ":" + followUp.kind);
        const followJobId = stableId("job", "sequence:" + current.id + ":" + followUp.kind);
        const followMessageId = stableId("msg", "queued:" + idempotencyKey);
        const followJob: OutboundJob = {
          id: followJobId,
          conversationId: current.conversationId,
          leadId: current.leadId,
          channel: current.channel,
          kind: followUp.kind,
          status: "pending",
          messageId: followMessageId,
          text: followUp.text.trim(),
          scheduledAt,
          idempotencyKey,
          attemptCount: 0,
          createdAt: now,
          updatedAt: now,
        };
        const followMessage: ConversationMessage = {
          id: followMessageId,
          conversationId: current.conversationId,
          leadId: current.leadId,
          channel: current.channel,
          direction: "outbound",
          kind: followUp.kind,
          status: "queued",
          text: followUp.text.trim(),
          actor: "system",
          queuedAt: now,
          createdAt: now,
        };
        transaction.set(outboundJobs.doc(followJobId), stripUndefinedDeep(followJob));
        transaction.set(conversationRef.collection("messages").doc(followMessageId), stripUndefinedDeep(followMessage));
      }
    }
    return updated;
  });
}

export async function cancelPendingAiReplies(conversationId: string): Promise<number> {
  const snapshot = await outboundJobs.where("conversationId", "==", conversationId).get();
  const pending = snapshot.docs.filter((doc) => {
    const job = doc.data() as OutboundJob;
    return job.status === "pending" && job.kind === "reply" && job.actor === "ai";
  });
  if (pending.length === 0) return 0;

  const now = nowIso();
  const batch = adminDb.batch();
  for (const doc of pending) {
    const job = doc.data() as OutboundJob;
    batch.set(doc.ref, {
      status: "cancelled",
      updatedAt: now,
      finishedAt: now,
      errorCode: "AI_REPLY_SUPERSEDED",
      errorMessage: "Uma nova mensagem chegou antes do envio desta resposta automática.",
    }, { merge: true });
    batch.set(
      conversations.doc(conversationId).collection("messages").doc(job.messageId),
      {
        status: "cancelled",
        errorCode: "AI_REPLY_SUPERSEDED",
        errorMessage: "Uma nova mensagem chegou antes do envio desta resposta automática.",
      },
      { merge: true },
    );
  }
  await batch.commit();
  return pending.length;
}

export async function cancelPendingFollowUps(conversationId: string): Promise<number> {
  const snapshot = await outboundJobs.where("conversationId", "==", conversationId).get();
  const pending = snapshot.docs.filter((doc) => {
    const job = doc.data() as OutboundJob;
    return job.status === "pending" && job.kind.startsWith("follow_up_");
  });
  if (pending.length === 0) return 0;

  const now = nowIso();
  const batch = adminDb.batch();
  for (const doc of pending) {
    const job = doc.data() as OutboundJob;
    batch.set(doc.ref, { status: "cancelled", updatedAt: now, finishedAt: now }, { merge: true });
    batch.set(
      conversations.doc(conversationId).collection("messages").doc(job.messageId),
      { status: "cancelled", errorCode: "FOLLOW_UP_CANCELLED", errorMessage: "Lead respondeu antes do follow-up." },
      { merge: true },
    );
  }
  await batch.commit();
  return pending.length;
}

export async function listDueConversations(now = nowIso()): Promise<Conversation[]> {
  const snapshot = await conversations.where("status", "==", "waiting_reply").limit(500).get();
  return snapshot.docs
    .map((doc) => asConversation(doc.id, doc.data()))
    .filter((item) => !!item.autoArchiveAt && item.autoArchiveAt <= now);
}

export async function closeConversationIfDue(conversationId: string, now = nowIso()): Promise<boolean> {
  const ref = conversations.doc(conversationId);
  return adminDb.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return false;
    const current = asConversation(snapshot.id, snapshot.data() || {});
    if (current.status !== "waiting_reply" || !current.autoArchiveAt || current.autoArchiveAt > now) return false;
    transaction.set(ref, { status: "closed", autoArchiveAt: null, updatedAt: now }, { merge: true });
    return true;
  });
}

export async function updateChannelConnection(input: {
  channel: MessageChannel;
  status: ChannelConnectionStatus["status"];
  lastErrorCode?: string;
  lastErrorMessage?: string;
  lastHeartbeatAt?: string;
}): Promise<ChannelConnectionStatus> {
  const now = nowIso();
  const value: ChannelConnectionStatus = {
    channel: input.channel,
    status: input.status,
    lastHeartbeatAt: input.lastHeartbeatAt,
    lastErrorCode: input.lastErrorCode,
    lastErrorMessage: input.lastErrorMessage,
    updatedAt: now,
  };
  await channelConnections.doc(input.channel).set(stripUndefinedDeep(value), { merge: true });
  return value;
}

export async function getChannelConnectionStatuses(): Promise<ChannelConnectionStatus[]> {
  const snapshot = await channelConnections.get();
  return snapshot.docs.map((doc) => ({ ...doc.data(), channel: doc.id } as ChannelConnectionStatus));
}

export async function findConversationByExternalParticipantId(
  channel: MessageChannel,
  externalParticipantId: string,
): Promise<Conversation | null> {
  const snapshot = await conversations
    .where("channel", "==", channel)
    .where("externalParticipantId", "==", externalParticipantId)
    .limit(1)
    .get();
  const doc = snapshot.docs[0];
  return doc ? asConversation(doc.id, doc.data()) : null;
}

export async function recordUnmatchedInbound(input: {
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
}): Promise<{ message: UnmatchedInboundMessage; duplicate: boolean }> {
  const id = stableId("unmatched", input.channel + ":" + input.profileUsername + ":" + input.externalMessageId);
  const ref = unmatchedInbound.doc(id);
  const receivedAt = nowIso();
  const message: UnmatchedInboundMessage = {
    id,
    channel: input.channel,
    profileUsername: input.profileUsername,
    accountId: input.accountId,
    senderUsername: input.senderUsername,
    senderName: input.senderName,
    externalParticipantId: input.externalParticipantId,
    externalMessageId: input.externalMessageId,
    deliveryId: input.deliveryId,
    text: input.text,
    createdAt: input.createdAt,
    receivedAt,
    status: "pending",
  };

  return adminDb.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (snapshot.exists) {
      return { message: { ...snapshot.data(), id: snapshot.id } as UnmatchedInboundMessage, duplicate: true };
    }
    transaction.set(ref, stripUndefinedDeep(message));
    return { message, duplicate: false };
  });
}

export async function listUnmatchedInbound(limit = 50): Promise<UnmatchedInboundMessage[]> {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const snapshot = await unmatchedInbound.where("status", "==", "pending").limit(200).get();
  return snapshot.docs
    .map((doc) => ({ ...doc.data(), id: doc.id } as UnmatchedInboundMessage))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    .slice(0, safeLimit);
}

export async function getUnmatchedInbound(id: string): Promise<UnmatchedInboundMessage | null> {
  const snapshot = await unmatchedInbound.doc(id).get();
  return snapshot.exists ? ({ ...snapshot.data(), id: snapshot.id } as UnmatchedInboundMessage) : null;
}

export async function markUnmatchedInboundLinked(
  id: string,
  leadId: string,
): Promise<UnmatchedInboundMessage | null> {
  const ref = unmatchedInbound.doc(id);
  const now = nowIso();
  return adminDb.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;
    const current = { ...snapshot.data(), id: snapshot.id } as UnmatchedInboundMessage;
    if (current.status === "linked" && current.linkedLeadId && current.linkedLeadId !== leadId) {
      throw new Error("Inbound message is already linked to another lead.");
    }
    const updated = { ...current, status: "linked" as const, linkedLeadId: leadId, receivedAt: current.receivedAt || now };
    transaction.set(ref, stripUndefinedDeep(updated), { merge: true });
    return updated;
  });
}
