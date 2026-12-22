import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import type { ClaimedOutboundJob, MessageChannel } from "../src/messaging/types";
import { DeliveryError, MetaBrowserAdapter } from "./metaBrowserAdapter";

type WorkerState = {
  day: string;
  sentToday: number;
  lastSentAt: number;
};

const apiBase = (process.env.CRM_API_BASE || "").replace(/\/+$/, "");
const workerToken = process.env.MESSAGING_WORKER_TOKEN || "";
const workerId = process.env.MESSAGING_WORKER_ID || "paulo-desktop-" + randomUUID().slice(0, 8);
const profileDir = path.resolve(
  process.env.MESSAGING_BROWSER_PROFILE ||
    path.join(process.env.LOCALAPPDATA || homedir(), "Vellae", "MessagingBrowserProfile"),
);
const minIntervalMs = Math.max(30000, Number(process.env.MESSAGING_MIN_INTERVAL_MS) || 60000);
const dailyLimit = Math.max(1, Number(process.env.MESSAGING_DAILY_LIMIT) || 30);
const statePath = path.join(profileDir, "worker-state.json");
const channels: MessageChannel[] = ["instagram", "facebook"];

if (!apiBase || !workerToken) {
  throw new Error("Configure CRM_API_BASE e MESSAGING_WORKER_TOKEN no ambiente local do worker.");
}

function saoPauloDay(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return get("year") + "-" + get("month") + "-" + get("day");
}

async function loadState(): Promise<WorkerState> {
  const today = saoPauloDay();
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as WorkerState;
    if (parsed.day === today) return parsed;
  } catch {
    // A new local state file will be written after the first confirmed send.
  }
  return { day: today, sentToday: 0, lastSentAt: 0 };
}

let state = await loadState();
let stopping = false;

async function saveState(): Promise<void> {
  await writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}

async function callWorkerApi<T>(route: string, payload: unknown): Promise<T> {
  const response = await fetch(apiBase + route, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + workerToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error((body as any)?.error || "Worker API retornou HTTP " + response.status);
  }
  return body as T;
}

async function reportChannel(
  channel: MessageChannel,
  status: "connected" | "disconnected" | "needs_login" | "error",
  lastErrorCode?: string,
  lastErrorMessage?: string,
): Promise<void> {
  await callWorkerApi("/api/internal/messaging/status", {
    channel,
    status,
    lastErrorCode,
    lastErrorMessage,
  });
}

async function finishJob(
  job: ClaimedOutboundJob,
  outcome: "sent" | "failed" | "unknown",
  errorCode?: string,
  errorMessage?: string,
): Promise<void> {
  await callWorkerApi("/api/internal/messaging/jobs/" + encodeURIComponent(job.id) + "/finish", {
    workerId,
    outcome,
    errorCode,
    errorMessage,
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  await mkdir(profileDir, { recursive: true });
  console.log("Worker local iniciado; perfil persistente em " + profileDir);
  console.log("A janela Chromium ficará visível. Faça login manualmente quando solicitado.");
  console.log("Limite operacional atual: no máximo " + dailyLimit + " envios confirmados por dia e intervalo mínimo de " + Math.ceil(minIntervalMs / 1000) + " s.");
  console.log("Esses limites reduzem o ritmo; não garantem que uma conta não seja restringida.");

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    acceptDownloads: false,
  });
  const adapter = new MetaBrowserAdapter(context);
  const channelReady = new Map<MessageChannel, boolean>(channels.map((channel) => [channel, false]));
  const blockedChannels = new Set<MessageChannel>();
  let lastProbeAt = 0;
  let lastMaintenanceAt = 0;

  process.on("SIGINT", () => {
    stopping = true;
    console.log("Encerrando worker após o ciclo atual…");
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  while (!stopping) {
    if (Date.now() - lastMaintenanceAt >= 60000) {
      try {
        const maintenance = await callWorkerApi<{ closed: number }>("/api/internal/messaging/maintenance", { workerId });
        if (maintenance.closed > 0) {
          console.log("Conversas encerradas após 7 dias sem resposta: " + maintenance.closed + ".");
        }
      } catch (error: any) {
        console.error("Falha na manutenção de conversas:", error.message);
      }
      lastMaintenanceAt = Date.now();
    }

    if (state.day !== saoPauloDay()) {
      state = { day: saoPauloDay(), sentToday: 0, lastSentAt: 0 };
      await saveState();
    }

    if (Date.now() - lastProbeAt > 45000) {
      for (const channel of channels) {
        if (blockedChannels.has(channel)) {
          channelReady.set(channel, false);
          continue;
        }
        const probe = await adapter.probe(channel);
        const ready = probe.status === "connected";
        channelReady.set(channel, ready);
        try {
          await reportChannel(channel, probe.status, probe.lastErrorCode, probe.lastErrorMessage);
        } catch (error: any) {
          console.error("Falha ao reportar estado de " + channel + ":", error.message);
        }
      }
      lastProbeAt = Date.now();
    }

    const activeChannels = channels.filter((channel) => channelReady.get(channel) && !blockedChannels.has(channel));
    if (activeChannels.length === 0) {
      await sleep(10000);
      continue;
    }

    if (state.sentToday >= dailyLimit) {
      console.warn("Limite diário configurado atingido; aguardando a virada do dia em São Paulo.");
      await sleep(30000);
      continue;
    }

    const cooldown = minIntervalMs - (Date.now() - state.lastSentAt);
    if (state.lastSentAt && cooldown > 0) {
      await sleep(Math.min(cooldown, 5000));
      continue;
    }

    let hadJob = false;
    for (const channel of activeChannels) {
      if (stopping || state.sentToday >= dailyLimit) break;
      let claim: { jobs: ClaimedOutboundJob[] };
      try {
        claim = await callWorkerApi("/api/internal/messaging/claim", { workerId, channel, limit: 1 });
      } catch (error: any) {
        console.error("Falha ao consultar fila:", error.message);
        await sleep(5000);
        break;
      }
      const job = claim.jobs?.[0];
      if (!job) continue;
      hadJob = true;
      console.log("Processando " + job.kind + " no canal " + channel + " (" + job.id + ").");
      try {
        await adapter.send(job);
        await finishJob(job, "sent");
        state.sentToday += 1;
        state.lastSentAt = Date.now();
        await saveState();
        console.log("Entrega confirmada para " + channel + ".");
      } catch (error: any) {
        const deliveryError = error instanceof DeliveryError
          ? error
          : new DeliveryError(error?.message || "Falha não identificada.", "unknown", "WORKER_ERROR");
        try {
          await finishJob(job, deliveryError.outcome, deliveryError.code, deliveryError.message);
        } catch (finishError: any) {
          console.error("Falha ao fechar o job " + job.id + ":", finishError.message);
        }
        console.error("Job " + job.id + " terminou como " + deliveryError.outcome + ": " + deliveryError.message);
        if (deliveryError.outcome === "unknown") {
          state.sentToday += 1;
          state.lastSentAt = Date.now();
          await saveState();
        }
        if (deliveryError.code === "PLATFORM_CHALLENGE" || deliveryError.code === "LOGIN_REQUIRED") {
          blockedChannels.add(channel);
          channelReady.set(channel, false);
          try {
            await reportChannel(channel, "needs_login", deliveryError.code, deliveryError.message);
          } catch {
            // The original delivery state remains visible in the job history.
          }
        }
      }
      break;
    }
    if (!hadJob) await sleep(5000);
  }

  await context.close();
  console.log("Worker encerrado.");
}

main().catch((error: any) => {
  console.error("Worker não iniciou:", error?.stack || error?.message || error);
  process.exitCode = 1;
});
