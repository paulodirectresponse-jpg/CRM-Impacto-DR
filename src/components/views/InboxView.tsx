import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Clock3,
  Facebook,
  Instagram,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Wifi,
} from "lucide-react";
import type { Lead } from "../../types";
import type {
  ChannelConnectionStatus,
  Conversation,
  ConversationMessage,
  InboxAiReplySuggestion,
  MessageChannel,
  UnmatchedInboundMessage,
} from "../../messaging/types";
import { api } from "../../services/api";

type InboxRow = Conversation & { lead?: Lead | null };
type InboxFilter = "all" | "unread" | MessageChannel;

function leadTitle(row: InboxRow): string {
  const lead = row.lead;
  return (
    lead?.companyName ||
    lead?.customerData?.company ||
    lead?.temporaryLabel ||
    lead?.profileData?.fullName ||
    lead?.instagramUsernameNormalized ||
    "Lead sem nome"
  );
}

function displayDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(date);
}

function connectionLabel(status?: ChannelConnectionStatus): string {
  if (!status) return "Aguardando worker";
  if (status.status === "connected") return "Worker conectado";
  if (status.status === "needs_login") return "Login necessário";
  if (status.status === "error") return "Com erro";
  return "Worker desconectado";
}

function aiCategoryLabel(category: InboxAiReplySuggestion["category"]): string {
  const labels: Record<InboxAiReplySuggestion["category"], string> = {
    interest: "interesse",
    preview_request: "pedido de prévia",
    price: "preço",
    objection: "objeção",
    meeting: "reunião",
    not_interested: "sem interesse",
    complaint: "reclamação",
    other: "outro",
  };
  return labels[category];
}

function messageStatusLabel(status: ConversationMessage["status"]): string {
  if (status === "sent") return "Enviada";
  if (status === "received") return "Recebida";
  if (status === "failed") return "Falhou";
  if (status === "unknown") return "Verificar envio";
  if (status === "cancelled") return "Cancelada";
  return "Na fila";
}

export const InboxView: React.FC = () => {
  const [conversations, setConversations] = useState<InboxRow[]>([]);
  const [connections, setConnections] = useState<ChannelConnectionStatus[]>([]);
  const [unmatchedMessages, setUnmatchedMessages] = useState<UnmatchedInboundMessage[]>([]);
  const [linkableLeads, setLinkableLeads] = useState<Lead[]>([]);
  const [linkLeadByMessage, setLinkLeadByMessage] = useState<Record<string, string>>({});
  const [linkingMessageId, setLinkingMessageId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState("");
  const [scheduleFollowups, setScheduleFollowups] = useState(false);
  const [followUp24Draft, setFollowUp24Draft] = useState("");
  const [followUp48Draft, setFollowUp48Draft] = useState("");
  const [loadingInbox, setLoadingInbox] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [suggestingAi, setSuggestingAi] = useState(false);
  const [aiSuggestion, setAiSuggestion] = useState<InboxAiReplySuggestion | null>(null);
  const [aiSuggestionMessageId, setAiSuggestionMessageId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const selected = conversations.find((item) => item.id === selectedId) || null;

  const refreshInbox = useCallback(async () => {
    try {
      const [rows, statuses, unmatched] = await Promise.all([
        api.getInbox(),
        api.getMessagingStatus(),
        api.getUnmatchedInboundMessages(),
      ]);
      setConversations(rows);
      setConnections(statuses);
      setUnmatchedMessages(unmatched);
      setSelectedId((current) => current && rows.some((item) => item.id === current) ? current : rows[0]?.id || null);
      setError("");
    } catch (err: any) {
      setError(err?.message || "Não foi possível carregar a caixa de entrada.");
    } finally {
      setLoadingInbox(false);
    }
  }, []);

  useEffect(() => {
    void refreshInbox();
    const interval = window.setInterval(() => void refreshInbox(), 20000);
    return () => window.clearInterval(interval);
  }, [refreshInbox]);

  useEffect(() => {
    setAiSuggestion(null);
    setAiSuggestionMessageId(null);
    if (!selectedId) {
      setMessages([]);
      return;
    }
    let active = true;
    let firstLoad = true;
    const refreshMessages = async () => {
      if (firstLoad) setLoadingMessages(true);
      try {
        const items = await api.getConversationMessages(selectedId);
        if (active) {
          setMessages(items);
          void api.markConversationRead(selectedId).catch(() => undefined);
          setConversations((current) => current.map((item) => item.id === selectedId ? { ...item, unreadCount: 0 } : item));
        }
      } catch (err: any) {
        if (active) setError(err?.message || "Não foi possível carregar as mensagens.");
      } finally {
        if (active && firstLoad) setLoadingMessages(false);
        firstLoad = false;
      }
    };
    void refreshMessages();
    const interval = window.setInterval(() => void refreshMessages(), 10000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [selectedId]);

  useEffect(() => {
    if (!aiSuggestion || !aiSuggestionMessageId || messages.length === 0) return;
    if (messages[messages.length - 1]?.id === aiSuggestionMessageId) return;
    setDraft((current) => current === aiSuggestion.replyText ? "" : current);
    setAiSuggestion(null);
    setAiSuggestionMessageId(null);
  }, [messages, aiSuggestion, aiSuggestionMessageId]);

  useEffect(() => {
    if (unmatchedMessages.length === 0 || linkableLeads.length > 0) return;
    let active = true;
    api.getLeads({ isArchived: false })
      .then((leads) => { if (active) setLinkableLeads(leads); })
      .catch((err: any) => { if (active) setError(err?.message || "Não foi possível carregar os leads para vincular."); });
    return () => { active = false; };
  }, [unmatchedMessages.length, linkableLeads.length]);

  const visibleConversations = useMemo(() => {
    const term = search.trim().toLocaleLowerCase("pt-BR");
    return conversations.filter((item) => {
      if (filter === "unread" && !item.unreadCount) return false;
      if ((filter === "instagram" || filter === "facebook") && item.channel !== filter) return false;
      if (!term) return true;
      return [leadTitle(item), item.lead?.instagramUsernameNormalized || "", item.channel]
        .some((value) => value.toLocaleLowerCase("pt-BR").includes(term));
    });
  }, [conversations, filter, search]);

  const connectionFor = (channel: MessageChannel) => connections.find((item) => item.channel === channel);
  const unreadTotal = conversations.reduce((sum, item) => sum + (item.unreadCount || 0), 0);

  const linkInboundMessage = async (messageId: string) => {
    const leadId = linkLeadByMessage[messageId];
    if (!leadId || linkingMessageId) return;
    setLinkingMessageId(messageId);
    setError("");
    try {
      await api.linkUnmatchedInboundMessage(messageId, leadId);
      setUnmatchedMessages((current) => current.filter((item) => item.id !== messageId));
      setLinkLeadByMessage((current) => {
        const next = { ...current };
        delete next[messageId];
        return next;
      });
      void refreshInbox();
    } catch (err: any) {
      setError(err?.message || "Não foi possível vincular a mensagem ao lead.");
    } finally {
      setLinkingMessageId(null);
    }
  };

  const generateAiSuggestion = async () => {
    if (!selected || suggestingAi || messages[messages.length - 1]?.direction !== "inbound") return;
    setSuggestingAi(true);
    setError("");
    setAiSuggestion(null);
    try {
      const suggestion = await api.suggestInboxReply(selected.id);
      setAiSuggestion(suggestion);
      setAiSuggestionMessageId(messages[messages.length - 1]?.id || null);
      if (suggestion.action === "draft" || suggestion.action === "auto_reply") setDraft(suggestion.replyText);
    } catch (err: any) {
      setError(err?.message || "Não foi possível gerar a sugestão da IA.");
    } finally {
      setSuggestingAi(false);
    }
  };

  const sendReply = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!selected || !text || sending) return;
    const isInitial = messages.length === 0;
    if (isInitial && scheduleFollowups && (!followUp24Draft.trim() || !followUp48Draft.trim())) {
      setError("Preencha os dois textos de follow-up ou desative o agendamento.");
      return;
    }
    setSending(true);
    setError("");
    try {
      const key = typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : String(Date.now()) + "-" + Math.random().toString(36).slice(2);
      await api.queueMessage(selected.id, {
        text,
        kind: isInitial ? "initial" : "reply",
        actor: "paulo",
        idempotencyKey: key,
        followUps: isInitial && scheduleFollowups ? [
          { kind: "follow_up_24h", text: followUp24Draft.trim() },
          { kind: "follow_up_48h", text: followUp48Draft.trim() },
        ] : undefined,
      });
      setDraft("");
      setAiSuggestion(null);
      setAiSuggestionMessageId(null);
      setFollowUp24Draft("");
      setFollowUp48Draft("");
      setScheduleFollowups(false);
      const updated = await api.getConversationMessages(selected.id);
      setMessages(updated);
      void refreshInbox();
    } catch (err: any) {
      setError(err?.message || "Não foi possível colocar a resposta na fila.");
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-indigo-600">
            <MessageSquare className="h-5 w-5" />
            <span className="text-xs font-bold uppercase tracking-[0.18em]">Relacionamento</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold text-slate-900">Caixa de entrada</h1>
          <p className="mt-1 text-sm text-slate-500">Conversas do Instagram e Facebook ligadas ao lead no CRM.</p>
        </div>
        <button
          type="button"
          onClick={() => void refreshInbox()}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700 shadow-sm hover:bg-slate-50"
        >
          <RefreshCw className="h-4 w-4" /> Atualizar
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {(["instagram", "facebook"] as MessageChannel[]).map((channel) => {
          const status = connectionFor(channel);
          const isConnected = status?.status === "connected";
          return (
            <div key={channel} className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
              <div className="flex items-center gap-3">
                <div className={channel === "instagram" ? "rounded-lg bg-fuchsia-50 p-2 text-fuchsia-600" : "rounded-lg bg-blue-50 p-2 text-blue-600"}>
                  {channel === "instagram" ? <Instagram className="h-4 w-4" /> : <Facebook className="h-4 w-4" />}
                </div>
                <div>
                  <div className="text-sm font-semibold text-slate-800">{channel === "instagram" ? "Instagram" : "Facebook"}</div>
                  <div className="text-xs text-slate-500">{connectionLabel(status)}</div>
                </div>
              </div>
              <span className={isConnected ? "inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700" : "inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-700"}>
                {isConnected ? <Wifi className="h-3 w-3" /> : <Clock3 className="h-3 w-3" />}
                {isConnected ? "Ativo" : "Pendente"}
              </span>
            </div>
          );
        })}
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-800">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      {unmatchedMessages.length > 0 && (
        <section className="rounded-2xl border border-amber-200 bg-amber-50/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-amber-950">Mensagens sem lead vinculado</h2>
              <p className="mt-1 text-xs text-amber-900/75">Vincule o primeiro contato recebido. As próximas mensagens desse perfil serão reconhecidas automaticamente.</p>
            </div>
            <span className="rounded-full bg-amber-100 px-2.5 py-1 text-xs font-bold text-amber-800">{unmatchedMessages.length}</span>
          </div>
          <div className="mt-3 grid gap-2">
            {unmatchedMessages.map((item) => (
              <div key={item.id} className="grid gap-3 rounded-xl border border-amber-200 bg-white p-3 md:grid-cols-[minmax(0,1fr)_minmax(220px,0.8fr)_auto] md:items-center">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    {item.channel === "instagram" ? <Instagram className="h-3.5 w-3.5 text-fuchsia-600" /> : <Facebook className="h-3.5 w-3.5 text-blue-600" />}
                    {item.channel === "instagram" ? "Instagram" : "Facebook"}
                    <span>·</span>
                    {item.senderUsername ? "@" + item.senderUsername : item.senderName || "Remetente não identificado"}
                    <span>·</span>
                    {new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(new Date(item.createdAt))}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-800">{item.text}</p>
                </div>
                <select
                  value={linkLeadByMessage[item.id] || ""}
                  onChange={(event) => setLinkLeadByMessage((current) => ({ ...current, [item.id]: event.target.value }))}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-400"
                  aria-label="Selecione o lead desta mensagem"
                >
                  <option value="">Selecione o lead</option>
                  {linkableLeads.map((lead) => (
                    <option key={lead.id} value={lead.id}>
                      {lead.companyName || lead.customerData?.company || lead.temporaryLabel || lead.profileData?.fullName || lead.instagramUsernameNormalized || lead.id}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void linkInboundMessage(item.id)}
                  disabled={!linkLeadByMessage[item.id] || linkingMessageId === item.id}
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {linkingMessageId === item.id ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
                  Vincular lead
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="grid min-h-[560px] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm xl:grid-cols-[350px_minmax(0,1fr)]">
        <aside className="flex min-h-[300px] flex-col border-b border-slate-200 xl:border-b-0 xl:border-r">
          <div className="border-b border-slate-100 p-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-slate-900">Conversas</h2>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">{unreadTotal} não lidas</span>
            </div>
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Buscar empresa ou perfil"
              className="mt-3 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-indigo-400 focus:bg-white"
            />
            <div className="mt-3 flex gap-1 overflow-x-auto">
              {([
                ["all", "Todas"],
                ["unread", "Não lidas"],
                ["instagram", "Instagram"],
                ["facebook", "Facebook"],
              ] as [InboxFilter, string][]).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setFilter(value)}
                  className={filter === value ? "rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white" : "rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-200"}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto">
            {loadingInbox && conversations.length === 0 ? (
              <div className="flex items-center justify-center gap-2 p-8 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin" /> Carregando conversas…</div>
            ) : visibleConversations.length === 0 ? (
              <div className="p-8 text-center">
                <MessageSquare className="mx-auto h-8 w-8 text-slate-300" />
                <p className="mt-3 text-sm font-semibold text-slate-700">Nenhuma conversa por aqui</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">Quando uma mensagem for recebida ou iniciada pelo CRM, o histórico aparecerá nesta lista.</p>
              </div>
            ) : visibleConversations.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedId(item.id)}
                className={selectedId === item.id ? "block w-full border-b border-slate-100 bg-indigo-50/70 px-4 py-3 text-left" : "block w-full border-b border-slate-100 px-4 py-3 text-left hover:bg-slate-50"}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {item.channel === "instagram" ? <Instagram className="h-4 w-4 shrink-0 text-fuchsia-600" /> : <Facebook className="h-4 w-4 shrink-0 text-blue-600" />}
                    <span className="truncate text-sm font-semibold text-slate-800">{leadTitle(item)}</span>
                  </div>
                  <span className="shrink-0 text-[11px] text-slate-400">{displayDate(item.lastMessageAt || item.updatedAt)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 pl-6">
                  <span className="truncate text-xs text-slate-500">{item.lastMessagePreview || (item.status === "needs_human" ? "Precisa da sua atenção" : item.status === "waiting_reply" ? "Aguardando resposta" : "Conversa ativa")}</span>
                  {item.unreadCount > 0 && <span className="rounded-full bg-indigo-600 px-2 py-0.5 text-[10px] font-bold text-white">{item.unreadCount}</span>}
                </div>
              </button>
            ))}
          </div>
        </aside>

        <div className="flex min-h-[520px] flex-col bg-slate-50/70">
          {!selected ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <div className="rounded-2xl bg-white p-4 text-slate-300 shadow-sm"><MessageSquare className="h-8 w-8" /></div>
              <h3 className="mt-4 font-semibold text-slate-700">Abra uma conversa</h3>
              <p className="mt-1 max-w-sm text-sm text-slate-500">As respostas recebidas ficam vinculadas ao lead e podem ser acompanhadas aqui.</p>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4">
                <div className="min-w-0">
                  <h2 className="truncate font-bold text-slate-900">{leadTitle(selected)}</h2>
                  <p className="mt-0.5 text-xs text-slate-500">{selected.channel === "instagram" ? "Instagram" : "Facebook"} · {selected.lead?.instagramUsernameNormalized ? "@" + selected.lead.instagramUsernameNormalized : "Lead vinculado ao CRM"}</p>
                  {selected.status === "needs_human" && selected.aiHandoffReason && (
                    <p className="mt-1 max-w-2xl text-xs leading-relaxed text-amber-700">{selected.aiHandoffReason}</p>
                  )}
                </div>
                <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600">{selected.status === "needs_human" ? "Atenção necessária" : selected.status === "waiting_reply" ? "Aguardando resposta" : selected.status === "paused" ? "Pausada" : "Ativa"}</span>
              </div>

              <div className="flex-1 space-y-3 overflow-y-auto p-4 sm:p-6">
                {loadingMessages ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin" /> Carregando histórico…</div>
                ) : messages.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">Ainda não há mensagens registradas nesta conversa.</div>
                ) : messages.map((message) => (
                  <div key={message.id} className={message.direction === "outbound" ? "flex justify-end" : "flex justify-start"}>
                    <div className={message.direction === "outbound" ? "max-w-[85%] rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-3 text-white shadow-sm sm:max-w-[72%]" : "max-w-[85%] rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-4 py-3 text-slate-800 shadow-sm sm:max-w-[72%]"}>
                      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{message.text}</p>
                      <div className={message.direction === "outbound" ? "mt-2 flex items-center justify-end gap-1.5 text-[10px] text-indigo-100" : "mt-2 flex items-center justify-end gap-1.5 text-[10px] text-slate-400"}>
                        <span>{displayDate(message.createdAt)}</span>
                        {message.direction === "outbound" && <><span>·</span><span>{messageStatusLabel(message.status)}</span>{message.status === "sent" && <Check className="h-3 w-3" />}</>}
                      </div>
                      {message.status === "failed" && message.errorMessage && <p className="mt-2 text-xs text-rose-200">{message.errorMessage}</p>}
                    </div>
                  </div>
                ))}
              </div>

              <form onSubmit={sendReply} className="border-t border-slate-200 bg-white p-3 sm:p-4">
                {aiSuggestion && (
                  <div className={aiSuggestion.action === "draft" || aiSuggestion.action === "auto_reply" ? "mb-3 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2.5 text-xs text-indigo-950" : "mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-950"}>
                    <div className="font-bold">
                      {aiSuggestion.action === "draft" || aiSuggestion.action === "auto_reply"
                        ? "Sugestão de resposta · revise antes de enviar"
                        : aiSuggestion.action === "no_reply"
                          ? "A IA recomenda não responder"
                          : "A IA recomenda sua análise"}
                      <span className="ml-1 font-medium opacity-70">({aiCategoryLabel(aiSuggestion.category)})</span>
                    </div>
                    <p className="mt-1 leading-relaxed">{aiSuggestion.reason}</p>
                  </div>
                )}
                {messages.length === 0 && (
                  <div className="mb-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
                      <input
                        type="checkbox"
                        checked={scheduleFollowups}
                        onChange={(event) => setScheduleFollowups(event.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      Agendar os dois follow-ups depois do envio inicial
                    </label>
                    {scheduleFollowups && (
                      <div className="mt-3 grid gap-3 md:grid-cols-2">
                        <label className="block text-xs font-semibold text-slate-700">
                          Primeiro follow-up · +24h
                          <textarea
                            value={followUp24Draft}
                            onChange={(event) => setFollowUp24Draft(event.target.value)}
                            rows={3}
                            placeholder="Texto personalizado para enviar após 24 horas"
                            className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-normal outline-none focus:border-indigo-400"
                          />
                        </label>
                        <label className="block text-xs font-semibold text-slate-700">
                          Segundo follow-up · +48h depois (+72h do início)
                          <textarea
                            value={followUp48Draft}
                            onChange={(event) => setFollowUp48Draft(event.target.value)}
                            rows={3}
                            placeholder="Texto personalizado para enviar 48 horas após o primeiro"
                            className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-normal outline-none focus:border-indigo-400"
                          />
                        </label>
                        <p className="text-[11px] leading-relaxed text-slate-500 md:col-span-2">
                          Os horários contam a partir da confirmação do primeiro envio. Se o lead responder, os dois follow-ups pendentes são cancelados.
                        </p>
                      </div>
                    )}
                  </div>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                    rows={2}
                    placeholder="Escreva uma resposta…"
                    className="min-h-[48px] flex-1 resize-y rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-indigo-400 focus:bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => void generateAiSuggestion()}
                    disabled={suggestingAi || messages[messages.length - 1]?.direction !== "inbound" || selected.status === "paused" || selected.status === "closed"}
                    className="inline-flex h-11 items-center gap-2 rounded-xl border border-indigo-200 bg-white px-3 text-xs font-bold text-indigo-700 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {suggestingAi ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                    <span>{suggestingAi ? "Analisando…" : "IA"}</span>
                  </button>
                  <button
                    type="submit"
                    disabled={!draft.trim() || sending || selected.status === "paused" || selected.status === "closed"}
                    className="inline-flex h-11 items-center gap-2 rounded-xl bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {sending ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                    <span className="hidden sm:inline">{sending ? "Na fila…" : "Enviar"}</span>
                  </button>
                </div>
                <p className="mt-2 text-[11px] text-slate-500">A resposta entra na fila de envio. O worker precisa estar conectado para entregá-la ao canal.</p>
              </form>
            </>
          )}
        </div>
      </div>
    </section>
  );
};
