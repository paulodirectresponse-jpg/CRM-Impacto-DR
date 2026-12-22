import express, { Request, Response, NextFunction } from "express";
import path from "path";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  appendMessage,
  cancelPendingFollowUps,
  claimPendingAiReplyTasks,
  enqueueAiReplyTask,
  finishAiReplyTask,
  getAiReplyTask,
  cancelPendingAiReplies,
  claimDueOutboundJobs,
  closeConversationIfDue,
  enqueueOutbound,
  ensureConversation,
  finishOutboundJob,
  findConversationByExternalParticipantId,
  getChannelConnectionStatuses,
  getConversation,
  getUnmatchedInbound,
  listConversations,
  listMessages,
  listDueConversations,
  listUnmatchedInbound,
  markConversationRead,
  markUnmatchedInboundLinked,
  recordUnmatchedInbound,
  setConversationAiOutcome,
  updateChannelConnection,
} from "./server/messagingStore";
import type { ClaimedOutboundJob, Conversation, ConversationMessage, ConversationStatus, InboxAiAction, InboxAiReplySuggestion, MessageChannel, OutboundJobKind, UnmatchedInboundMessage } from "./src/messaging/types";
import { resolveUploadPostParticipant } from "./server/uploadPostMessaging";
import { createServer as createViteServer } from "vite";
import { store } from "./server/store";
import { adminAuth } from "./server/firebaseAdmin";
import {
  analyzeProfilePrint,
  analyzeFunnelBottlenecks,
  analyzeScriptPerformance,
  generateExecutiveSummary,
  generateAudienceWithAi,
  generateScriptWithAi,
  generateImportStrategyWithAi,
  buildInboxAiReplyRequest,
  generateInboxReplySuggestion,
  parseInboxAiReplySuggestion,
} from "./server/ai";

export interface AuthenticatedRequest extends Request {
  requestId?: string;
  user?: {
    uid: string;
    email: string;
    name: string;
    isAuthorized: boolean;
  };
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;

  // Initialize Firestore store
  await store.init();

  // JSON Body Parser with 15mb limit for transient print processing
  app.use(express.json({
    limit: "15mb",
    verify: (req, _res, buffer) => {
      if (req.url?.startsWith("/api/webhooks/upload-post/")) {
        (req as any).rawBody = Buffer.from(buffer);
      }
    },
  }));
  app.use(express.urlencoded({ extended: true, limit: "15mb" }));

  // Request ID and Logger Middleware
  app.use((req: AuthenticatedRequest, res, next) => {
    const reqId = (req.headers["x-request-id"] as string) || `req_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    req.requestId = reqId;
    res.setHeader("X-Request-Id", reqId);

    if (req.path.startsWith("/api/")) {
      console.log(`[API ${reqId}] ${req.method} ${req.path}`);
    }
    next();
  });

  // Health check endpoint with real Firestore status
  app.get("/api/health", (_req, res) => {
    const health = store.getHealth();
    res.json(health);
  });

  // --- AUTHENTICATION MIDDLEWARE ---
  const requireAuth = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Acesso não autorizado: token de autenticação ausente.",
        code: "UNAUTHORIZED",
        requestId: req.requestId,
      });
    }

    const token = authHeader.split("Bearer ")[1];
    try {
      const decodedToken = await adminAuth.verifyIdToken(token);
      const userEmail = (decodedToken.email || "").toLowerCase().trim();

      const authorizedList = store.getAuthorizedEmails();
      const isAuthorized = authorizedList.includes(userEmail);

      if (!isAuthorized) {
        return res.status(403).json({
          error: `Acesso negado: o e-mail ${userEmail} não possui autorização de acesso ao CRM.`,
          code: "FORBIDDEN",
          email: userEmail,
          isAuthorized: false,
          requestId: req.requestId,
        });
      }

      req.user = {
        uid: decodedToken.uid,
        email: userEmail,
        name: decodedToken.name || userEmail.split("@")[0].toUpperCase(),
        isAuthorized: true,
      };
      next();
    } catch (err: any) {
      return res.status(401).json({
        error: `Sessão inválida ou expirada: ${err.message}`,
        code: "INVALID_SESSION",
        requestId: req.requestId,
      });
    }
  };

  const requireMessagingWorker = (req: Request, res: Response, next: NextFunction) => {
    const expected = process.env.MESSAGING_WORKER_TOKEN || "";
    const authorization = req.headers.authorization || "";
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!expected) {
      return res.status(503).json({ error: "Worker de mensageria não configurado.", code: "WORKER_NOT_CONFIGURED" });
    }
    const expectedBytes = Buffer.from(expected);
    const suppliedBytes = Buffer.from(supplied);
    if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
      return res.status(401).json({ error: "Credencial do worker inválida.", code: "WORKER_UNAUTHORIZED" });
    }
    next();
  };

  const isMessageChannel = (value: unknown): value is MessageChannel =>
    value === "instagram" || value === "facebook";

  const isOutboundJobKind = (value: unknown): value is OutboundJobKind =>
    value === "initial" || value === "follow_up_24h" || value === "follow_up_48h" || value === "reply";

  async function applyAiSuggestionToInbound(
    conversation: Conversation,
    inboundMessage: ConversationMessage,
    suggestion: InboxAiReplySuggestion,
  ): Promise<{ action: InboxAiAction; queued: boolean } | null> {
    const messages = await listMessages(conversation.id, 60);
    const latest = messages[messages.length - 1];
    if (!latest || latest.id !== inboundMessage.id || latest.direction !== "inbound") return null;

    const requiresHumanPattern = /(price|pricing|cost|budget|quote|pre[cç]o|valor|quanto|or[cç]amento|pagamento|payment|pix|contract|contrato|scope|escopo|deadline|prazo|delivery|entrega|revision|revis[aã]o|meeting|reuni[aã]o|call|calendar|preview|pr[eé]via|link|file|arquivo|demo|sample|amostra|show|mostrar|send|enviar|mandar|discount|desconto|refund|reembolso|complaint|reclama|stop|parar|unsubscribe|cancel|not interested|n[aã]o quero|no thanks)/i
      .test(inboundMessage.text);
    const canAutoReply = suggestion.action === "auto_reply" &&
      suggestion.category === "interest" &&
      !requiresHumanPattern;
    let action: InboxAiAction = suggestion.action;
    let reason = suggestion.reason;

    if (suggestion.action === "auto_reply" && !canAutoReply) {
      action = "handoff";
      reason = "A mensagem precisa de uma revisão comercial antes de qualquer resposta automática.";
    }

    if (canAutoReply) {
      const queued = await enqueueOutbound({
        conversationId: conversation.id,
        kind: "reply",
        text: suggestion.replyText,
        idempotencyKey: "ai-inbound-reply:" + inboundMessage.id,
        actor: "ai",
      });
      const firstHandling = await setConversationAiOutcome({
        conversationId: conversation.id,
        inboundMessageId: inboundMessage.id,
        action: "auto_reply",
        reason: suggestion.reason,
      });
      if (firstHandling && !queued.duplicate) {
        await store.logActivity({
          leadId: conversation.leadId,
          type: "note_added",
          title: "Resposta simples da IA colocada na fila",
          description: "A IA classificou a resposta como interesse simples e colocou um texto curto na fila de envio. Texto: " + suggestion.replyText,
          performedBy: "IA de Atendimento",
        });
      }
      return { action: "auto_reply", queued: !queued.duplicate };
    }

    const firstHandling = await setConversationAiOutcome({
      conversationId: conversation.id,
      inboundMessageId: inboundMessage.id,
      action,
      reason,
    });
    if (firstHandling && action !== "no_reply") {
      await store.logActivity({
        leadId: conversation.leadId,
        type: "note_added",
        title: "Resposta encaminhada para revisão humana",
        description: reason,
        performedBy: "IA de Atendimento",
      });
    }
    return { action, queued: false };
  }

  async function processAiReplyForInbound(
    conversation: Conversation,
    inboundMessage: ConversationMessage,
  ): Promise<{ action: InboxAiAction; queued: boolean } | null> {
    const settings = store.getSettings();
    if (!settings.aiEnabled || !settings.aiAutoReplyEnabled) return null;

    const currentConversation = await getConversation(conversation.id);
    if (currentConversation?.aiLastProcessedInboundMessageId === inboundMessage.id) {
      return { action: currentConversation.aiLastAction || "no_reply", queued: false };
    }

    const messages = await listMessages(conversation.id, 60);
    const latest = messages[messages.length - 1];
    if (!latest || latest.id !== inboundMessage.id || latest.direction !== "inbound") return null;
    const lead = store.getLeadById(conversation.leadId);
    if (!lead) return null;
    const aiInput = {
      lead: {
        companyName: lead.companyName || lead.temporaryLabel || undefined,
        websiteUrl: lead.websiteUrl,
        instagramUsernameNormalized: lead.instagramUsernameNormalized,
      },
      messages: messages.slice(-12).map((message) => ({
        direction: message.direction,
        text: message.text.slice(0, 2000),
      })),
    };

    if ((settings.aiReplyProvider || "ollama_local") === "ollama_local") {
      const prompt = buildInboxAiReplyRequest(aiInput);
      await enqueueAiReplyTask({
        conversationId: conversation.id,
        inboundMessageId: inboundMessage.id,
        purpose: "automatic_reply",
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        idempotencyKey: "automatic-inbound-reply:" + inboundMessage.id,
      });
      return null;
    }

    const generated = await generateInboxReplySuggestion(aiInput, process.env.OPENAI_MODEL || "gpt-5.6-luna");
    if (!generated.success || !generated.suggestion) return null;
    return applyAiSuggestionToInbound(conversation, inboundMessage, generated.suggestion);
  }

  async function processInboundMessage(input: {
    leadId: string;
    channel: MessageChannel;
    externalThreadId?: string;
    externalParticipantId?: string;
    externalMessageId: string;
    text: string;
    createdAt?: string;
    performedBy?: string;
  }) {
    const lead = store.getLeadById(input.leadId);
    if (!lead) throw new Error("Lead não encontrado.");
    if (input.externalParticipantId) {
      const existingLink = await findConversationByExternalParticipantId(input.channel, input.externalParticipantId);
      if (existingLink && existingLink.leadId !== lead.id) {
        throw new Error("Este remetente já está vinculado a outro lead do CRM.");
      }
    }
    const conversation = await ensureConversation({
      leadId: lead.id,
      channel: input.channel,
      externalThreadId: input.externalThreadId,
      externalParticipantId: input.externalParticipantId,
    });
    const result = await appendMessage({
      conversationId: conversation.id,
      direction: "inbound",
      status: "received",
      text: input.text,
      externalMessageId: input.externalMessageId,
      actor: "lead",
      createdAt: input.createdAt,
    });
    const cancelledFollowUps = result.duplicate ? 0 : await cancelPendingFollowUps(conversation.id);
    const cancelledAiReplies = result.duplicate ? 0 : await cancelPendingAiReplies(conversation.id);
    const performedBy = input.performedBy || "Worker de Mensageria";

    if (!result.duplicate) {
      let currentLead = store.getLeadById(lead.id);
      if (currentLead?.isArchived) {
        await store.archiveLead(currentLead.id, false, performedBy);
        currentLead = store.getLeadById(lead.id) || currentLead;
      }
      if (currentLead && ["novo", "analisado", "contatado"].includes(currentLead.status)) {
        await store.updateLead(
          currentLead.id,
          { status: "respondeu", expectedVersion: currentLead.version },
          performedBy,
        );
      }
      await store.logActivity({
        leadId: lead.id,
        type: "note_added",
        title: "Mensagem recebida pelo CRM",
        description: input.text,
        performedBy,
      });
    }

    let aiHandling: { action: InboxAiAction; queued: boolean } | null = null;
    if (!result.duplicate) {
      try {
        aiHandling = await processAiReplyForInbound(conversation, result.message);
      } catch (aiError: any) {
        console.error("[Inbox AI] Falha ao tratar mensagem recebida:", aiError?.message || aiError);
      }
    }

    return { ...result, cancelledFollowUps, cancelledAiReplies, conversationId: conversation.id, aiHandling };
  }

  function normalizeIdentity(value?: string): string {
    return (value || "")
      .trim()
      .replace(/^@/, "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("en-US")
      .replace(/[^a-z0-9]/g, "");
  }

  function instagramHandleForLead(lead: ReturnType<typeof store.getLeadById>): string {
    if (!lead) return "";
    if (lead.instagramUsernameNormalized) return normalizeIdentity(lead.instagramUsernameNormalized);
    try {
      const url = new URL(lead.instagramUrl || "");
      return normalizeIdentity(url.pathname.split("/").filter(Boolean)[0]);
    } catch {
      return normalizeIdentity(lead.instagramUrl);
    }
  }

  function findLeadForWebhookIdentity(
    channel: MessageChannel,
    identity: { username?: string; name?: string } | null,
  ) {
    if (!identity || channel !== "instagram") return null;
    const leads = store.getLeads({ isArchived: false });
    const key = normalizeIdentity(identity.username);
    if (!key) return null;

    const matches = leads.filter((lead) => instagramHandleForLead(lead) === key);
    return matches.length === 1 ? matches[0] : null;
  }

  function verifyUploadPostWebhook(req: Request): boolean {
    const secret = process.env.UPLOAD_POST_WEBHOOK_SIGNING_SECRET || "";
    const timestamp = req.header("X-Upload-Post-Timestamp") || "";
    const signature = (req.header("X-Upload-Post-Signature") || "").replace(/^sha256=/, "");
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const timestampSeconds = Number(timestamp);
    if (!secret || !rawBody || !Number.isFinite(timestampSeconds) || Math.abs(Date.now() / 1000 - timestampSeconds) > 300) {
      return false;
    }
    if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
    const expected = createHmac("sha256", secret).update(timestamp + ".").update(rawBody).digest("hex");
    const receivedBytes = Buffer.from(signature, "hex");
    const expectedBytes = Buffer.from(expected, "hex");
    return receivedBytes.length === expectedBytes.length && timingSafeEqual(receivedBytes, expectedBytes);
  }

  let lastMessagingMaintenanceAt = 0;
  let messagingMaintenanceInFlight: Promise<number> | null = null;

  async function runMessagingMaintenance(): Promise<number> {
    if (Date.now() - lastMessagingMaintenanceAt < 60_000) return 0;
    if (messagingMaintenanceInFlight) return messagingMaintenanceInFlight;

    const maintenance = (async () => {
      const dueConversations = await listDueConversations();
      let closedCount = 0;

      for (const conversation of dueConversations) {
        const closed = await closeConversationIfDue(conversation.id);
        if (!closed) continue;
        closedCount += 1;
        await cancelPendingFollowUps(conversation.id);

        const lead = store.getLeadById(conversation.leadId);
        if (!lead) continue;
        if (!lead.isArchived) {
          await store.archiveLead(lead.id, true, "Worker de Mensageria");
        }
        await store.logActivity({
          leadId: lead.id,
          type: "note_added",
          title: "Lead encerrado sem resposta",
          description: "Conversa encerrada automaticamente após 7 dias sem resposta. O lead foi arquivado e permanece no histórico.",
          performedBy: "Worker de Mensageria",
        });
      }

      lastMessagingMaintenanceAt = Date.now();
      return closedCount;
    })();

    messagingMaintenanceInFlight = maintenance;
    try {
      return await maintenance;
    } finally {
      if (messagingMaintenanceInFlight === maintenance) messagingMaintenanceInFlight = null;
    }
  }

  // --- INBOX & OUTBOUND QUEUE ---
  app.get("/api/inbox", requireAuth, async (req, res) => {
    try {
      const channel = req.query.channel;
      if (channel !== undefined && !isMessageChannel(channel)) {
        return res.status(400).json({ error: "Canal inválido.", code: "VALIDATION_ERROR" });
      }
      const status = req.query.status as ConversationStatus | undefined;
      try {
        await runMessagingMaintenance();
      } catch (maintenanceError: any) {
        console.error("[Messaging] Falha na manutenção de conversas:", maintenanceError?.message || maintenanceError);
      }
      const conversations = await listConversations({
        limit: Number(req.query.limit) || 50,
        channel: channel as MessageChannel | undefined,
        status,
      });
      res.json(conversations.map((conversation) => ({
        ...conversation,
        lead: store.getLeadById(conversation.leadId) || null,
      })));
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "INBOX_READ_FAILED", requestId: req.requestId });
    }
  });

  app.post("/api/leads/:id/conversations/:channel", requireAuth, async (req, res) => {
    try {
      if (!isMessageChannel(req.params.channel)) {
        return res.status(400).json({ error: "Canal inválido.", code: "VALIDATION_ERROR" });
      }
      const lead = store.getLeadById(req.params.id);
      if (!lead) return res.status(404).json({ error: "Lead não encontrado.", code: "NOT_FOUND" });
      const conversation = await ensureConversation({
        leadId: lead.id,
        channel: req.params.channel,
        externalThreadId: typeof req.body?.externalThreadId === "string" ? req.body.externalThreadId : undefined,
      });
      res.status(201).json(conversation);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "CONVERSATION_CREATE_FAILED", requestId: req.requestId });
    }
  });

  app.get("/api/inbox/unmatched", requireAuth, async (_req, res) => {
    try {
      res.json(await listUnmatchedInbound());
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "UNMATCHED_INBOUND_READ_FAILED" });
    }
  });

  app.post("/api/inbox/unmatched/:messageId/link", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const message = await getUnmatchedInbound(req.params.messageId);
      if (!message) return res.status(404).json({ error: "Mensagem recebida não encontrada.", code: "NOT_FOUND" });
      const leadId = typeof req.body?.leadId === "string" ? req.body.leadId.trim() : "";
      if (!leadId) return res.status(400).json({ error: "Selecione um lead.", code: "VALIDATION_ERROR" });
      if (message.status === "linked" && message.linkedLeadId !== leadId) {
        return res.status(409).json({ error: "Esta mensagem já está vinculada a outro lead.", code: "MESSAGE_ALREADY_LINKED" });
      }
      const result = await processInboundMessage({
        leadId,
        channel: message.channel,
        externalParticipantId: message.externalParticipantId,
        externalMessageId: message.externalMessageId,
        text: message.text,
        createdAt: message.createdAt,
        performedBy: req.user?.email || "Paulo via Inbox",
      });
      const linked = await markUnmatchedInboundLinked(message.id, leadId);
      res.json({ ...result, unmatched: linked });
    } catch (err: any) {
      res.status(400).json({ error: err.message, code: "INBOUND_LINK_FAILED", requestId: req.requestId });
    }
  });

  app.post("/api/inbox/:conversationId/ai-reply-suggestion", requireAuth, async (req, res) => {
    try {
      const settings = store.getSettings();
      if (!settings.aiEnabled) {
        return res.status(400).json({ error: "Recursos de IA estão desativados nas configurações.", code: "AI_DISABLED" });
      }
      const conversation = await getConversation(req.params.conversationId);
      if (!conversation) return res.status(404).json({ error: "Conversa não encontrada.", code: "NOT_FOUND" });
      if (conversation.status === "closed" || conversation.status === "paused") {
        return res.status(409).json({ error: "Esta conversa está pausada ou encerrada.", code: "CONVERSATION_NOT_ACTIVE" });
      }
      const messages = await listMessages(conversation.id, 60);
      const latest = messages[messages.length - 1];
      if (!latest || latest.direction !== "inbound") {
        return res.status(409).json({ error: "A última mensagem da conversa não é uma mensagem recebida.", code: "NO_LATEST_INBOUND" });
      }
      const lead = store.getLeadById(conversation.leadId);
      if (!lead) return res.status(404).json({ error: "Lead desta conversa não foi encontrado.", code: "LEAD_NOT_FOUND" });
      const aiInput = {
        lead: {
          companyName: lead.companyName || lead.temporaryLabel || undefined,
          websiteUrl: lead.websiteUrl,
          instagramUsernameNormalized: lead.instagramUsernameNormalized,
        },
        messages: messages.slice(-12).map((message) => ({
          direction: message.direction,
          text: message.text.slice(0, 2000),
        })),
      };

      if ((settings.aiReplyProvider || "ollama_local") === "ollama_local") {
        const prompt = buildInboxAiReplyRequest(aiInput);
        const queued = await enqueueAiReplyTask({
          conversationId: conversation.id,
          inboundMessageId: latest.id,
          purpose: "manual_suggestion",
          systemPrompt: prompt.systemPrompt,
          userPrompt: prompt.userPrompt,
          idempotencyKey: "manual-inbox-suggestion:" + conversation.id + ":" + latest.id + ":" + Date.now() + ":" + Math.random().toString(36).slice(2),
        });
        return res.status(202).json({ taskId: queued.task.id, status: queued.task.status });
      }

      const result = await generateInboxReplySuggestion(aiInput, process.env.OPENAI_MODEL || "gpt-5.6-luna");
      if (!result.success || !result.suggestion) {
        return res.status(503).json({ error: result.error || "Não foi possível sugerir uma resposta.", code: "AI_UNAVAILABLE" });
      }
      return res.json(result.suggestion);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Falha ao gerar sugestão de resposta.", code: "AI_REPLY_SUGGESTION_FAILED", requestId: req.requestId });
    }
  });

  app.get("/api/inbox/:conversationId/ai-reply-tasks/:taskId", requireAuth, async (req, res) => {
    try {
      const task = await getAiReplyTask(req.params.taskId);
      if (!task || task.conversationId !== req.params.conversationId || task.purpose !== "manual_suggestion") {
        return res.status(404).json({ error: "Tarefa de resposta não encontrada.", code: "AI_TASK_NOT_FOUND" });
      }
      return res.json({
        taskId: task.id,
        status: task.status,
        suggestion: task.status === "completed" ? task.suggestion : undefined,
        error: task.status === "failed" ? (task.errorMessage || "A IA local não conseguiu gerar uma resposta.") : undefined,
        errorCode: task.status === "failed" ? task.errorCode : undefined,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Falha ao consultar a tarefa de IA.", code: "AI_TASK_READ_FAILED", requestId: req.requestId });
    }
  });

  app.get("/api/inbox/:conversationId/messages", requireAuth, async (req, res) => {
    try {
      const conversation = await getConversation(req.params.conversationId);
      if (!conversation) return res.status(404).json({ error: "Conversa não encontrada.", code: "NOT_FOUND" });
      const messages = await listMessages(conversation.id, Number(req.query.limit) || 100);
      res.json(messages);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "MESSAGE_READ_FAILED", requestId: req.requestId });
    }
  });

  app.patch("/api/inbox/:conversationId/read", requireAuth, async (req, res) => {
    try {
      const conversation = await getConversation(req.params.conversationId);
      if (!conversation) return res.status(404).json({ error: "Conversa não encontrada.", code: "NOT_FOUND" });
      await markConversationRead(conversation.id);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "CONVERSATION_UPDATE_FAILED", requestId: req.requestId });
    }
  });

  app.post("/api/inbox/:conversationId/messages", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const conversation = await getConversation(req.params.conversationId);
      if (!conversation) return res.status(404).json({ error: "Conversa não encontrada.", code: "NOT_FOUND" });
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      const idempotencyKey = typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey.trim() : "";
      const kind = req.body?.kind;
      if (!text || !idempotencyKey || !isOutboundJobKind(kind)) {
        return res.status(400).json({ error: "Texto, tipo e chave idempotente são obrigatórios.", code: "VALIDATION_ERROR" });
      }
      const followUps = req.body?.followUps;
      if (followUps !== undefined && (
        kind !== "initial" ||
        !Array.isArray(followUps) ||
        followUps.length > 2 ||
        followUps.some((item: any) =>
          !item || !["follow_up_24h", "follow_up_48h"].includes(item.kind) ||
          typeof item.text !== "string" || !item.text.trim()
        ) ||
        new Set(followUps.map((item: any) => item.kind)).size !== followUps.length
      )) {
        return res.status(400).json({ error: "A sequência de follow-up é inválida.", code: "VALIDATION_ERROR" });
      }
      const scheduledAt = req.body?.scheduledAt;
      if (scheduledAt && (typeof scheduledAt !== "string" || Number.isNaN(Date.parse(scheduledAt)))) {
        return res.status(400).json({ error: "Data de envio inválida.", code: "VALIDATION_ERROR" });
      }
      const queued = await enqueueOutbound({
        conversationId: conversation.id,
        kind,
        text,
        followUps,
        idempotencyKey,
        scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        actor: req.body?.actor === "ai" ? "ai" : req.user?.uid ? "paulo" : "system",
      });
      res.status(202).json(queued);
    } catch (err: any) {
      res.status(400).json({ error: err.message, code: "OUTBOUND_QUEUE_FAILED", requestId: req.requestId });
    }
  });

  app.get("/api/integrations/messaging/status", requireAuth, async (_req, res) => {
    try {
      res.json(await getChannelConnectionStatuses());
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "CHANNEL_STATUS_FAILED" });
    }
  });

  app.post("/api/webhooks/upload-post/:webhookToken", async (req, res) => {
    const expectedToken = process.env.UPLOAD_POST_WEBHOOK_PATH_TOKEN || "";
    const suppliedToken = req.params.webhookToken || "";
    const expectedTokenBytes = Buffer.from(expectedToken);
    const suppliedTokenBytes = Buffer.from(suppliedToken);
    if (!expectedToken || expectedTokenBytes.length !== suppliedTokenBytes.length || !timingSafeEqual(expectedTokenBytes, suppliedTokenBytes)) {
      return res.sendStatus(404);
    }
    if (!verifyUploadPostWebhook(req)) {
      return res.status(401).json({ error: "Assinatura do webhook inválida ou expirada." });
    }

    try {
      const payload = req.body || {};
      if (payload.test === true) return res.status(200).json({ received: true, test: true });
      if (payload.event !== "dm_received") return res.status(200).json({ received: true, ignored: true });

      const expectedProfile = process.env.UPLOAD_POST_PROFILE_USERNAME?.trim();
      const profileUsername = typeof payload.profile_username === "string" ? payload.profile_username : "";
      if (expectedProfile && profileUsername !== expectedProfile) {
        return res.status(200).json({ received: true, ignored: true });
      }

      const channel = payload.platform === "instagram" || payload.platform === "facebook" ? payload.platform : null;
      const externalParticipantId = typeof payload.sender?.id === "string" ? payload.sender.id : "";
      const externalMessageId = typeof payload.message?.id === "string" ? payload.message.id : "";
      if (!channel || !externalParticipantId || !externalMessageId) {
        return res.status(400).json({ error: "Evento de DM incompleto." });
      }

      const rawText = typeof payload.message?.text === "string" ? payload.message.text.trim() : "";
      const attachmentTypes = Array.isArray(payload.message?.attachments)
        ? payload.message.attachments.map((item: any) => typeof item?.type === "string" ? item.type : "anexo").filter(Boolean)
        : [];
      const text = (rawText || (attachmentTypes.length ? "[Anexo recebido: " + attachmentTypes.join(", ") + "]" : "[Mensagem recebida sem texto]")).slice(0, 5000);
      const timestamp = Number(payload.timestamp);
      const createdAt = Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e15
        ? new Date(timestamp).toISOString()
        : typeof payload.created_at === "string" && !Number.isNaN(Date.parse(payload.created_at))
          ? new Date(payload.created_at).toISOString()
          : new Date().toISOString();
      const deliveryId = req.header("X-Upload-Post-Delivery") || undefined;

      let conversation = null;
      try {
        conversation = await findConversationByExternalParticipantId(channel, externalParticipantId);
      } catch (lookupError: any) {
        console.error("[Upload-Post] Falha ao consultar o vínculo do participante:", lookupError?.message || lookupError);
      }
      if (conversation) {
        const result = await processInboundMessage({
          leadId: conversation.leadId,
          channel,
          externalParticipantId,
          externalMessageId,
          text,
          createdAt,
          performedBy: "Webhook Upload-Post",
        });
        return res.status(200).json({ received: true, matched: true, duplicate: result.duplicate });
      }

      let participantIdentity: { username?: string; name?: string } | null = null;
      let matchedLead = null;
      try {
        participantIdentity = await resolveUploadPostParticipant({ channel, participantId: externalParticipantId });
        matchedLead = findLeadForWebhookIdentity(channel, participantIdentity);
      } catch (lookupError: any) {
        console.error("[Upload-Post] Falha ao resolver o perfil do remetente:", lookupError?.message || lookupError);
      }
      if (matchedLead) {
        const result = await processInboundMessage({
          leadId: matchedLead.id,
          channel,
          externalParticipantId,
          externalMessageId,
          text,
          createdAt,
          performedBy: "Webhook Upload-Post",
        });
        return res.status(200).json({ received: true, matched: true, duplicate: result.duplicate });
      }

      const unmatched: UnmatchedInboundMessage = {
        id: "",
        channel,
        profileUsername,
        accountId: typeof payload.account_id === "string" ? payload.account_id : undefined,
        senderUsername: participantIdentity?.username || (typeof payload.sender?.username === "string" ? payload.sender.username : undefined),
        senderName: participantIdentity?.name || (typeof payload.sender?.name === "string" ? payload.sender.name : undefined),
        externalParticipantId,
        externalMessageId,
        deliveryId,
        text,
        createdAt,
        receivedAt: new Date().toISOString(),
        status: "pending",
      };
      const recorded = await recordUnmatchedInbound(unmatched);
      return res.status(202).json({ received: true, matched: false, duplicate: recorded.duplicate });
    } catch (err: any) {
      console.error("[Upload-Post] Falha ao processar DM recebida:", err?.message || err);
      return res.status(500).json({ error: "Não foi possível registrar a mensagem recebida." });
    }
  });

  // Local AI jobs are claimed by the desktop worker; model calls stay on that computer.
  app.post("/api/internal/ai/reply-tasks/claim", requireMessagingWorker, async (req, res) => {
    try {
      const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
      if (!workerId) return res.status(400).json({ error: "Identificador do worker obrigatório.", code: "VALIDATION_ERROR" });
      const jobs = await claimPendingAiReplyTasks({ workerId, limit: Number(req.body?.limit) || 1 });
      return res.json({ jobs });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Falha ao buscar tarefas locais de IA.", code: "AI_TASK_CLAIM_FAILED" });
    }
  });

  app.post("/api/internal/ai/reply-tasks/:taskId/finish", requireMessagingWorker, async (req, res) => {
    try {
      const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
      if (!workerId) return res.status(400).json({ error: "Identificador do worker obrigatório.", code: "VALIDATION_ERROR" });

      let task;
      if (typeof req.body?.rawOutput === "string" && req.body.rawOutput.trim()) {
        try {
          const suggestion = parseInboxAiReplySuggestion(req.body.rawOutput.slice(0, 10000));
          task = await finishAiReplyTask({ taskId: req.params.taskId, workerId, suggestion });
        } catch {
          task = await finishAiReplyTask({
            taskId: req.params.taskId,
            workerId,
            errorCode: "AI_OUTPUT_INVALID",
            errorMessage: "O modelo local devolveu uma resposta fora do formato esperado.",
          });
        }
      } else {
        task = await finishAiReplyTask({
          taskId: req.params.taskId,
          workerId,
          errorCode: typeof req.body?.errorCode === "string" ? req.body.errorCode.slice(0, 100) : "LOCAL_AI_FAILED",
          errorMessage: typeof req.body?.errorMessage === "string" ? req.body.errorMessage.slice(0, 500) : "O processamento local falhou.",
        });
      }

      let handled = false;
      if (task.purpose === "automatic_reply") {
        const conversation = await getConversation(task.conversationId);
        const messages = conversation ? await listMessages(conversation.id, 60) : [];
        const inbound = messages.find((message) => message.id === task.inboundMessageId && message.direction === "inbound");
        if (conversation && inbound && task.status === "completed" && task.suggestion) {
          handled = Boolean(await applyAiSuggestionToInbound(conversation, inbound, task.suggestion));
        } else if (conversation && inbound && task.status === "failed") {
          const firstHandling = await setConversationAiOutcome({
            conversationId: conversation.id,
            inboundMessageId: inbound.id,
            action: "handoff",
            reason: "A IA local falhou; revise e responda manualmente.",
          });
          if (firstHandling) {
            await store.logActivity({
              leadId: conversation.leadId,
              type: "note_added",
              title: "Resposta da IA local precisa de revisão",
              description: task.errorMessage || "A IA local não conseguiu processar a resposta.",
              performedBy: "IA de Atendimento",
            });
          }
          handled = firstHandling;
        }
      }

      return res.json({ taskId: task.id, status: task.status, handled });
    } catch (err: any) {
      return res.status(400).json({ error: err.message || "Falha ao concluir tarefa local de IA.", code: "AI_TASK_FINISH_FAILED" });
    }
  });

  // Worker-only endpoints. MESSAGING_WORKER_TOKEN belongs in the runtime secret store.
  app.post("/api/internal/messaging/maintenance", requireMessagingWorker, async (_req, res) => {
    try {
      const closed = await runMessagingMaintenance();
      res.json({ closed });
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "MESSAGING_MAINTENANCE_FAILED" });
    }
  });

  app.post("/api/internal/messaging/status", requireMessagingWorker, async (req, res) => {
    try {
      const { channel, status, lastErrorCode, lastErrorMessage } = req.body || {};
      if (!isMessageChannel(channel) || !["connected", "disconnected", "needs_login", "error"].includes(status)) {
        return res.status(400).json({ error: "Estado do canal inválido.", code: "VALIDATION_ERROR" });
      }
      const connection = await updateChannelConnection({
        channel,
        status,
        lastErrorCode: typeof lastErrorCode === "string" ? lastErrorCode.slice(0, 100) : undefined,
        lastErrorMessage: typeof lastErrorMessage === "string" ? lastErrorMessage.slice(0, 500) : undefined,
        lastHeartbeatAt: new Date().toISOString(),
      });
      res.json(connection);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "CHANNEL_HEARTBEAT_FAILED", requestId: req.requestId });
    }
  });

  app.post("/api/internal/messaging/inbound", requireMessagingWorker, async (req, res) => {
    try {
      const { leadId, channel, externalThreadId, externalMessageId, text, createdAt } = req.body || {};
      if (!leadId || !isMessageChannel(channel) || !externalThreadId || !externalMessageId || typeof text !== "string") {
        return res.status(400).json({ error: "Evento de mensagem incompleto.", code: "VALIDATION_ERROR" });
      }
      const safeText = text.trim().slice(0, 5000);
      if (!safeText) return res.status(400).json({ error: "Mensagem vazia.", code: "VALIDATION_ERROR" });
      const result = await processInboundMessage({
        leadId: String(leadId),
        channel,
        externalThreadId: String(externalThreadId),
        externalParticipantId: typeof req.body?.externalParticipantId === "string" ? req.body.externalParticipantId : undefined,
        externalMessageId: String(externalMessageId),
        text: safeText,
        createdAt: typeof createdAt === "string" && !Number.isNaN(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : undefined,
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "INBOUND_MESSAGE_FAILED", requestId: req.requestId });
    }
  });

  app.post("/api/internal/messaging/claim", requireMessagingWorker, async (req, res) => {
    try {
      const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
      if (!workerId) return res.status(400).json({ error: "Identificador do worker obrigatório.", code: "VALIDATION_ERROR" });
      const channel = req.body?.channel;
      if (channel !== undefined && !isMessageChannel(channel)) {
        return res.status(400).json({ error: "Canal inválido.", code: "VALIDATION_ERROR" });
      }
      const jobs = await claimDueOutboundJobs({
        workerId,
        channel: channel as MessageChannel | undefined,
        limit: Number(req.body?.limit) || 10,
      });
      const claimedJobs: ClaimedOutboundJob[] = jobs.map((job) => {
        const lead = store.getLeadById(job.leadId);
        return {
          ...job,
          recipient: lead ? {
            companyName: lead.companyName || lead.temporaryLabel,
            instagramUrl: lead.instagramUrl,
            facebookUrl: lead.facebookUrl,
            primaryChannel: lead.primaryChannel,
          } : null,
        };
      });
      res.json({ jobs: claimedJobs });
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "OUTBOUND_CLAIM_FAILED", requestId: req.requestId });
    }
  });

  app.post("/api/internal/messaging/jobs/:jobId/finish", requireMessagingWorker, async (req, res) => {
    try {
      const { workerId, outcome, externalMessageId, errorCode, errorMessage } = req.body || {};
      if (!workerId || !["sent", "failed", "unknown"].includes(outcome)) {
        return res.status(400).json({ error: "Resultado do worker inválido.", code: "VALIDATION_ERROR" });
      }
      const job = await finishOutboundJob({
        jobId: req.params.jobId,
        workerId: String(workerId),
        outcome,
        externalMessageId: typeof externalMessageId === "string" ? externalMessageId : undefined,
        errorCode: typeof errorCode === "string" ? errorCode : undefined,
        errorMessage: typeof errorMessage === "string" ? errorMessage : undefined,
      });
      if (outcome === "sent" && job.kind === "initial") {
        const lead = store.getLeadById(job.leadId);
        if (lead && (lead.status === "novo" || lead.status === "analisado")) {
          await store.updateLead(
            lead.id,
            { status: "contatado", expectedVersion: lead.version, firstContactMessage: job.text },
            "Worker de Mensageria",
          );
        }
      }
      res.json(job);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "OUTBOUND_FINISH_FAILED", requestId: req.requestId });
    }
  });

  // --- AUTH & SESSION ---
  app.get("/api/auth/session", async (req: AuthenticatedRequest, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.json({
        email: "",
        name: "",
        isAuthorized: false,
        authorizedEmails: store.getAuthorizedEmails(),
      });
    }

    const token = authHeader.split("Bearer ")[1];
    try {
      const decodedToken = await adminAuth.verifyIdToken(token);
      const userEmail = (decodedToken.email || "").toLowerCase().trim();
      const authorizedList = store.getAuthorizedEmails();
      const isAuthorized = authorizedList.includes(userEmail);

      return res.json({
        email: userEmail,
        name: decodedToken.name || userEmail.split("@")[0].toUpperCase(),
        isAuthorized,
        authorizedEmails: authorizedList,
      });
    } catch (err) {
      return res.json({
        email: "",
        name: "",
        isAuthorized: false,
        authorizedEmails: store.getAuthorizedEmails(),
      });
    }
  });

  // --- LEADS ---
  app.get("/api/leads/prospect-next", requireAuth, (req, res) => {
    const { audienceId, classes, discoverySource, importBatchId, excludeIds } = req.query;
    let parsedClasses: any = undefined;
    if (typeof classes === "string" && classes.trim().length > 0) {
      parsedClasses = classes.split(",").map((c) => c.trim());
    } else if (Array.isArray(classes)) {
      parsedClasses = classes;
    }

    let parsedExcludeIds: string[] = [];
    if (typeof excludeIds === "string" && excludeIds.trim().length > 0) {
      parsedExcludeIds = excludeIds.split(",").map((id) => id.trim());
    } else if (Array.isArray(excludeIds)) {
      parsedExcludeIds = excludeIds as string[];
    }

    const result = store.getNextProspectLead({
      audienceId: audienceId as string,
      classes: parsedClasses,
      discoverySource: discoverySource as any,
      importBatchId: importBatchId as string,
      excludeIds: parsedExcludeIds,
    });
    res.json(result);
  });

  app.post("/api/leads/prospect-next", requireAuth, (req, res) => {
    const { audienceId, classes, discoverySource, importBatchId, excludeIds } = req.body || {};
    const result = store.getNextProspectLead({
      audienceId,
      classes,
      discoverySource,
      importBatchId,
      excludeIds,
    });
    res.json(result);
  });

  app.get("/api/leads", requireAuth, (req, res) => {
    const { status, manualClass, audienceId, source, scriptVersionId, isArchived, search } = req.query;
    const leads = store.getLeads({
      status: status as any,
      manualClass: manualClass as any,
      audienceId: audienceId as string,
      source: source as any,
      scriptVersionId: scriptVersionId as string,
      isArchived: isArchived === "true" ? true : isArchived === "false" ? false : false,
      search: search as string,
    });
    res.json(leads);
  });

  app.get("/api/leads/:id", requireAuth, (req, res) => {
    const lead = store.getLeadById(req.params.id);
    if (!lead) {
      return res.status(404).json({ error: "Lead não encontrado.", code: "NOT_FOUND" });
    }
    res.json(lead);
  });

  app.post("/api/leads", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.createLead(req.body, performedBy);
      if (result.conflict) {
        return res.status(409).json({
          error: result.error,
          code: result.code || "DUPLICATE_LEAD",
          conflict: true,
          duplicateLead: result.duplicateLead,
          requestId: req.requestId,
        });
      }
      if (result.error) {
        return res.status(400).json({
          error: result.error,
          code: result.code || "VALIDATION_ERROR",
          requestId: req.requestId,
        });
      }
      res.status(201).json(result.lead);
    } catch (err: any) {
      console.error(`[API Lead Create Error ${req.requestId}]`, err);
      res.status(500).json({
        error: `Falha ao persistir lead no banco de dados: ${err.message || String(err)}`,
        code: "DATABASE_WRITE_ERROR",
        requestId: req.requestId,
      });
    }
  });

  app.patch("/api/leads/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.updateLead(req.params.id, req.body, performedBy);
      if (result.conflict) {
        return res.status(409).json({
          error: result.error,
          code: result.code || "LEAD_VERSION_CONFLICT",
          conflict: true,
          currentLead: result.currentLead,
          requestId: req.requestId,
        });
      }
      if (result.error) {
        const statusCode = result.code === "NOT_FOUND" ? 404 : 400;
        return res.status(statusCode).json({
          error: result.error,
          code: result.code || "VALIDATION_ERROR",
          requestId: req.requestId,
        });
      }
      res.json(result.lead);
    } catch (err: any) {
      console.error(`[API Lead Update Error ${req.requestId}]`, err);
      res.status(500).json({
        error: `Falha ao atualizar lead no banco de dados: ${err.message || String(err)}`,
        code: "DATABASE_WRITE_ERROR",
        requestId: req.requestId,
      });
    }
  });

  app.post("/api/leads/:id/archive", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const { isArchived } = req.body;
      const targetArchive = isArchived !== undefined ? !!isArchived : true;
      const result = await store.archiveLead(req.params.id, targetArchive, performedBy);
      if (!result.success) {
        return res.status(404).json({ error: "Lead não encontrado.", code: "NOT_FOUND", requestId: req.requestId });
      }
      res.json({ success: true, lead: result.lead });
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/leads/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.deleteLead(req.params.id, performedBy);
      if (!result.success) {
        return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/leads/:id/restore", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.restoreLead(req.params.id, performedBy);
      if (!result.success) {
        return res.status(404).json({ error: "Lead não encontrado para restauração.", code: "NOT_FOUND", requestId: req.requestId });
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.get("/api/leads/:id/activities", requireAuth, (req, res) => {
    const activities = store.getActivitiesForLead(req.params.id);
    res.json(activities);
  });

  app.post("/api/leads/:id/activities", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const lead = store.getLeadById(req.params.id);
      if (!lead) return res.status(404).json({ error: "Lead não encontrado.", code: "NOT_FOUND" });

      const act = await store.logActivity({
        leadId: req.params.id,
        type: req.body.type || "note_added",
        title: req.body.title || "Nota adicionada",
        description: req.body.description || req.body.notes || "",
        performedBy,
      });
      res.status(201).json(act);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/leads/batch-import", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const leads = req.body.leads || [];
      if (!Array.isArray(leads) || leads.length === 0) {
        return res.status(400).json({ error: "Lista de leads vazia ou inválida.", code: "VALIDATION_ERROR" });
      }
      const result = await store.batchImportLeads(leads, performedBy);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- AUDIENCES ---
  app.get("/api/audiences", requireAuth, (req, res) => {
    const includeArchived = req.query.includeArchived === "true";
    res.json(store.getAudiences(includeArchived));
  });

  app.post("/api/audiences", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { name, description, criteriaA, criteriaB, criteriaC, aiInstructions } = req.body;
      if (!name || !name.trim()) return res.status(400).json({ error: "Nome do público é obrigatório." });
      const aud = await store.createAudience({
        name,
        description: description || "",
        criteriaA: criteriaA || "",
        criteriaB: criteriaB || "",
        criteriaC: criteriaC || "",
        aiInstructions: aiInstructions || "",
      });
      res.status(201).json(aud);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.patch("/api/audiences/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const aud = await store.updateAudience(req.params.id, req.body);
      if (!aud) return res.status(404).json({ error: "Público não encontrado." });
      res.json(aud);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/audiences/:id/archive", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.archiveAudience(req.params.id);
      if (!result.success) return res.status(404).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/audiences/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.deleteAudience(req.params.id, performedBy);
      if (!result.success) return res.status(404).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/audiences/:id/restore", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.restoreAudience(req.params.id, performedBy);
      if (!result.success) return res.status(404).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- SCRIPTS ---
  app.get("/api/scripts", requireAuth, (req, res) => {
    const includeArchived = req.query.includeArchived === "true";
    const audienceId = req.query.audienceId as string;
    res.json(store.getScripts(includeArchived, audienceId));
  });

  app.post("/api/scripts", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { baseName, audienceId, content, creationMode, promptUsed } = req.body;
      if (!baseName || !audienceId || !content) {
        return res.status(400).json({ error: "Nome, Público e Conteúdo são obrigatórios." });
      }
      const scr = await store.createScript({ baseName, audienceId, content, creationMode, promptUsed });
      res.status(201).json(scr);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.patch("/api/scripts/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.updateScript(req.params.id, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete("/api/scripts/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.deleteScript(req.params.id, performedBy);
      if (!result.success) return res.status(404).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/scripts/:id/restore", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.restoreScript(req.params.id, performedBy);
      if (!result.success) return res.status(404).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- GOALS (Legacy endpoint compat) & SETTINGS ---
  app.get("/api/goals", requireAuth, (_req, res) => {
    res.json(store.getDailyGoals());
  });

  app.post("/api/goals", requireAuth, async (req, res) => {
    const goal = await store.setDailyGoal(req.body);
    res.json(goal);
  });

  app.get("/api/settings", requireAuth, (_req, res) => {
    res.json(store.getSettings());
  });

  app.patch("/api/settings", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await store.updateSettings(req.body);
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- LOSS REASONS ---
  app.get("/api/loss-reasons", requireAuth, (req, res) => {
    const includeArchived = req.query.includeArchived === "true";
    res.json(store.getLossReasons(includeArchived));
  });

  app.post("/api/loss-reasons", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { name, isOther } = req.body;
      if (!name) return res.status(400).json({ error: "Nome do motivo é obrigatório." });
      const reason = await store.createLossReason(name, !!isOther);
      res.status(201).json(reason);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/loss-reasons/:id/archive", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const ok = await store.archiveLossReason(req.params.id);
      if (!ok) return res.status(404).json({ error: "Motivo não encontrado." });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/loss-reasons/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.deleteLossReason(req.params.id);
      if (!result.success) return res.status(404).json(result);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- AGENDA & PROSPECTING SCHEDULE ---
  app.get("/api/schedule", requireAuth, (_req, res) => {
    res.json(store.getScheduleItems());
  });

  app.post("/api/schedule", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const item = await store.createScheduleItem(req.body);
      res.status(201).json(item);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.patch("/api/schedule/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const updated = await store.updateScheduleItem(req.params.id, req.body);
      if (!updated) return res.status(404).json({ error: "Item de agendamento não encontrado." });
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/schedule/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const ok = await store.deleteScheduleItem(req.params.id);
      if (!ok) return res.status(404).json({ error: "Item não encontrado." });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.get("/api/prospecting-plan", requireAuth, (req, res) => {
    const month = req.query.month as string | undefined;
    res.json(store.getMonthlyPlan(month));
  });

  app.post("/api/prospecting-plan", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const saved = await store.saveMonthlyPlan(req.body);
      res.json(saved);
    } catch (err: any) {
      console.error(`[API Save Monthly Plan Error ${req.requestId}]`, err);
      res.status(500).json({
        error: `Falha ao persistir plano mensal no banco de dados: ${err.message || String(err)}`,
        code: "DATABASE_WRITE_ERROR",
        requestId: req.requestId,
      });
    }
  });

  // --- DASHBOARD METRICS ---
  const handleMetricsRequest = (req: AuthenticatedRequest, res: express.Response) => {
    const { periodType = "thisMonth", startDate, endDate, sourceFilter = "all" } = req.query;
    const metrics = store.calculateDashboardMetrics({
      periodType: periodType as any,
      startDate: startDate as string,
      endDate: endDate as string,
      sourceFilter: sourceFilter as any,
    });
    res.json(metrics);
  };

  app.get("/api/metrics/dashboard", requireAuth, handleMetricsRequest);
  app.get("/api/metrics", requireAuth, handleMetricsRequest);

  // --- OPENAI AI ENDPOINTS ---
  app.post("/api/ai/score-print", requireAuth, async (req, res) => {
    const settings = store.getSettings();
    if (!settings.aiEnabled) {
      return res.status(400).json({
        error: "Recursos de IA estão temporariamente desativados nas configurações.",
      });
    }

    const { imageBase64, mimeType, audienceId, notes } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ error: "Print da imagem não fornecido." });
    }
    if (!audienceId) {
      return res.status(400).json({ error: "Selecione um público para calibrar a análise de perfil da IA." });
    }

    const audience = store.getAudiences().find((a) => a.id === audienceId);
    if (!audience) {
      return res.status(404).json({ error: "Público não encontrado." });
    }

    const result = await analyzeProfilePrint(
      imageBase64,
      mimeType || "image/jpeg",
      audience,
      notes,
      process.env.OPENAI_MODEL || "gpt-5.6-luna"
    );

    if (!result.success) {
      return res.status(500).json({ error: result.error });
    }

    res.json(result.data);
  });

  app.post("/api/ai/funnel-analysis", requireAuth, async (req, res) => {
    const settings = store.getSettings();
    if (!settings.aiEnabled) {
      return res.status(400).json({ error: "Recursos de IA desativados." });
    }

    const metrics = store.calculateDashboardMetrics({
      periodType: (req.body.periodType as any) || "thisMonth",
      sourceFilter: (req.body.sourceFilter as any) || "all",
    });

    const result = await analyzeFunnelBottlenecks(metrics, process.env.OPENAI_MODEL || "gpt-5.6-luna");
    if (!result.success) return res.status(500).json({ error: result.error });
    res.json({ analysis: result.analysis });
  });

  app.post("/api/ai/script-analysis", requireAuth, async (req, res) => {
    const settings = store.getSettings();
    if (!settings.aiEnabled) {
      return res.status(400).json({ error: "Recursos de IA desativados." });
    }

    const metrics = store.calculateDashboardMetrics({
      periodType: "thisMonth",
      sourceFilter: "active",
    });
    const scripts = store.getScripts(true);

    const result = await analyzeScriptPerformance(
      scripts,
      metrics,
      settings.minSampleForAiAnalysis,
      process.env.OPENAI_MODEL || "gpt-5.6-luna"
    );
    if (!result.success) return res.status(500).json({ error: result.error });
    res.json({ analysis: result.analysis });
  });

  app.post("/api/ai/executive-summary", requireAuth, async (req, res) => {
    const settings = store.getSettings();
    if (!settings.aiEnabled) {
      return res.status(400).json({ error: "Recursos de IA desativados." });
    }

    const metrics = store.calculateDashboardMetrics({
      periodType: (req.body.periodType as any) || "thisMonth",
      sourceFilter: (req.body.sourceFilter as any) || "all",
    });

    const result = await generateExecutiveSummary(metrics, process.env.OPENAI_MODEL || "gpt-5.6-luna");
    if (!result.success) return res.status(500).json({ error: result.error });
    res.json({ summary: result.summary });
  });

  app.post("/api/ai/generate-audience", requireAuth, async (req, res) => {
    const settings = store.getSettings();
    if (!settings.aiEnabled) {
      return res.status(400).json({ error: "Recursos de IA desativados nas configurações." });
    }

    const { prompt } = req.body;
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({ error: "Informe um prompt descrevendo o público ou nicho desejado." });
    }

    const result = await generateAudienceWithAi(prompt.trim(), process.env.OPENAI_MODEL || "gpt-5.6-luna");
    if (!result.success || !result.audience) {
      return res.status(500).json({ error: result.error || "Falha ao gerar público com IA." });
    }

    res.json(result.audience);
  });

  app.post("/api/ai/generate-script", requireAuth, async (req, res) => {
    const settings = store.getSettings();
    if (!settings.aiEnabled) {
      return res.status(400).json({ error: "Recursos de IA desativados nas configurações." });
    }

    const { prompt, audienceName } = req.body;
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({ error: "Informe as diretrizes ou contexto para o script." });
    }

    const result = await generateScriptWithAi(prompt.trim(), audienceName, process.env.OPENAI_MODEL || "gpt-5.6-luna");
    if (!result.success || !result.script) {
      return res.status(500).json({ error: result.error || "Falha ao gerar script com IA." });
    }

    res.json(result.script);
  });

  // --- EXPORT & BACKUP ---
  app.get("/api/export/csv", requireAuth, (_req, res) => {
    const csv = store.exportLeadsCsv();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=crm_prospeccao_leads.csv");
    res.send(csv);
  });

  app.get("/api/export/json", requireAuth, (_req, res) => {
    const json = store.exportFullJson();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=crm_prospeccao_backup.json");
    res.send(json);
  });

  // --- APIFY INTEGRATION ENDPOINTS (V2.1) ---
  app.get("/api/integrations/apify/status", requireAuth, (_req, res) => {
    const status = store.getApifyIntegrationStatus();
    res.json(status);
  });

  app.post("/api/integrations/apify/token", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { token } = req.body;
      if (!token || typeof token !== "string" || !token.trim()) {
        return res.status(400).json({ error: "Token da Apify é obrigatório.", code: "APIFY_INVALID_TOKEN", requestId: req.requestId });
      }
      const updatedStatus = await store.saveApifyToken(token.trim());
      res.json(updatedStatus);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({
        error: err.message || "Erro ao salvar e validar token da Apify.",
        code: err.code || "APIFY_ERROR",
        requestId: req.requestId,
      });
    }
  });

  app.post("/api/integrations/apify/test", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.testApifyConnection();
      if (!result.success) {
        return res.status(400).json({ error: result.error, code: "APIFY_AUTH_FAILED", requestId: req.requestId });
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "APIFY_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/integrations/apify/token", requireAuth, async (_req, res) => {
    await store.removeApifyToken();
    res.json({ success: true, message: "Token da Apify removido com sucesso." });
  });

  // --- IMPORT CONFIGS (V2.1) ---
  app.get("/api/import-configs", requireAuth, (req, res) => {
    const includeArchived = req.query.includeArchived === "true";
    const configs = store.getImportConfigs(includeArchived);
    res.json(configs);
  });

  app.get("/api/import-configs/:id", requireAuth, (req, res) => {
    const config = store.getImportConfigById(req.params.id);
    if (!config) {
      return res.status(404).json({ error: "Configuração não encontrada.", code: "NOT_FOUND" });
    }
    res.json(config);
  });

  app.post("/api/import-configs", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const createdBy = req.user?.email || "Operador";
      const config = await store.createImportConfig(req.body, createdBy);
      res.status(201).json(config);
    } catch (err: any) {
      res.status(400).json({ error: err.message, code: "VALIDATION_ERROR", requestId: req.requestId });
    }
  });

  app.put("/api/import-configs/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const config = await store.updateImportConfig(req.params.id, req.body);
      res.json(config);
    } catch (err: any) {
      res.status(400).json({ error: err.message, code: "VALIDATION_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/import-configs/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.deleteImportConfig(req.params.id, performedBy);
      if (!result.success) {
        return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/import-configs/:id/restore", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const performedBy = req.user?.email || "Operador";
      const result = await store.restoreImportConfig(req.params.id, performedBy);
      if (!result.success) {
        return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- TRASH & DATA MANAGEMENT (V2.1.1) ---
  app.get("/api/trash", requireAuth, (_req, res) => {
    const trash = store.getTrashItems();
    res.json(trash);
  });

  app.delete("/api/trash/leads/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.permanentlyDeleteLead(req.params.id);
      if (!result.success) return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/trash/scripts/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.permanentlyDeleteScript(req.params.id);
      if (!result.success) return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/trash/audiences/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.permanentlyDeleteAudience(req.params.id);
      if (!result.success) return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.delete("/api/trash/import-configs/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const result = await store.permanentlyDeleteImportConfig(req.params.id);
      if (!result.success) return res.status(404).json({ error: result.message, code: "NOT_FOUND", requestId: req.requestId });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  app.post("/api/trash/empty", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const category = req.body.category as "all" | "leads" | "scripts" | "audiences" | "configs" | undefined;
      const result = await store.emptyTrash(category);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message, code: "DATABASE_WRITE_ERROR", requestId: req.requestId });
    }
  });

  // --- AI IMPORT STRATEGY (V2.1.1) ---
  app.post("/api/imports/ai-strategy", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { audienceId, location, mode = "balanced" } = req.body;
      if (!audienceId) {
        return res.status(400).json({
          error: "Público-alvo é obrigatório para gerar a estratégia com IA.",
          code: "VALIDATION_ERROR",
          requestId: req.requestId,
        });
      }

      const audience = store.getAudienceById(audienceId);
      if (!audience) {
        return res.status(404).json({
          error: "Público-alvo não encontrado.",
          code: "NOT_FOUND",
          requestId: req.requestId,
        });
      }

      const result = await generateImportStrategyWithAi(
        {
          audience,
          location: location?.trim() || undefined,
          mode: ["quality", "balanced", "volume"].includes(mode) ? mode : "balanced",
        },
        process.env.OPENAI_MODEL || "gpt-5.6-luna"
      );

      if (!result.success || !result.strategy) {
        return res.status(500).json({
          error: result.error || "Não foi possível gerar a estratégia de importação.",
          code: result.code || "AI_UNAVAILABLE",
          requestId: req.requestId,
        });
      }

      res.json(result.strategy);
    } catch (err: any) {
      res.status(500).json({
        error: err.message || "Falha ao gerar estratégia com IA.",
        code: "AI_ERROR",
        requestId: req.requestId,
      });
    }
  });

  // --- IMPORT BATCHES (V2.1) ---
  app.get("/api/import-batches", requireAuth, (_req, res) => {
    const batches = store.getImportBatches();
    res.json(batches);
  });

  app.get("/api/import-batches/:id", requireAuth, (req, res) => {
    const batch = store.getImportBatchById(req.params.id);
    if (!batch) {
      return res.status(404).json({ error: "Lote de importação não encontrado.", code: "NOT_FOUND" });
    }
    res.json(batch);
  });

  app.post("/api/import-batches/start", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const createdBy = req.user?.email || "Operador";
      const batch = await store.startApifyImport(req.body, createdBy);
      res.status(201).json(batch);
    } catch (err: any) {
      res.status(err.statusCode || 400).json({
        error: err.message,
        code: err.code || "IMPORT_START_ERROR",
        requestId: req.requestId,
      });
    }
  });

  app.post("/api/import-batches/:id/refresh", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const batch = await store.checkAndUpdateImportBatch(req.params.id);
      res.json(batch);
    } catch (err: any) {
      res.status(400).json({ error: err.message, code: "IMPORT_REFRESH_ERROR", requestId: req.requestId });
    }
  });

  // --- ACCEPTANCE TEST RUNNER ROUTE ---
  // Safety: never expose or execute the acceptance runner in production.
  if (process.env.NODE_ENV !== "production") {
    const handleTestRun = async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const { runSuite } = await import("./server/testSuite");
        const results = await runSuite();
        const list = Array.isArray(results) ? results : [];
        const passed = list.filter((r) => r.status === "passed").length;
        const failed = list.filter((r) => r.status === "failed").length;
        res.json({
          total: list.length,
          passed,
          failed,
          allPassed: list.length > 0 && failed === 0,
          results: list,
        });
      } catch (err: any) {
        res.status(500).json({
          total: 0,
          passed: 0,
          failed: 1,
          allPassed: false,
          error: err?.message || "Falha ao executar testes.",
          results: [],
        });
      }
    };

    app.get("/api/tests/run", requireAuth, handleTestRun);
    app.post("/api/tests/run", requireAuth, handleTestRun);
  }

  // Destructive/demo database routes are never available in production.
  if (process.env.NODE_ENV !== "production") {
    app.post("/api/db/seed", requireAuth, (_req, res) => {
      res.status(410).json({ success: false, error: "Seed desabilitado nesta versão." });
    });

    app.post("/api/db/reset", requireAuth, (_req, res) => {
      res.status(410).json({ success: false, error: "Reset desabilitado nesta versão." });
    });
  }

  // Vite middleware for development vs Static files in production
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(Number(PORT), "0.0.0.0", () => {
    console.log(`CRM Prospecção V1 Production Server running on http://localhost:${PORT}`);
  });
}

startServer();
