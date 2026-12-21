import type { BrowserContext, Page } from "playwright";
import type { ClaimedOutboundJob, MessageChannel } from "../src/messaging/types";

export type ChannelProbe = {
  channel: MessageChannel;
  status: "connected" | "needs_login" | "error";
  lastErrorCode?: string;
  lastErrorMessage?: string;
};

export class DeliveryError extends Error {
  constructor(
    message: string,
    public readonly outcome: "failed" | "unknown",
    public readonly code: string,
  ) {
    super(message);
    this.name = "DeliveryError";
  }
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function usernameFromInstagramUrl(value?: string): string | null {
  if (!value) return null;
  try {
    const parts = new URL(value).pathname.split("/").filter(Boolean);
    if (!parts.length || ["direct", "explore", "accounts", "reel", "p"].includes(parts[0].toLowerCase())) return null;
    return parts[0].replace(/^@/, "");
  } catch {
    return null;
  }
}

async function bodyText(page: Page): Promise<string> {
  try {
    return await page.locator("body").innerText({ timeout: 3000 });
  } catch {
    return "";
  }
}

function detectChallenge(pageUrl: string, visibleText: string): boolean {
  return /challenge|checkpoint|captcha|security.?check/i.test(pageUrl) ||
    /confirm (your|it's your) identity|verify (your )?account|security check|unusual activity|suspicious activity|try again later|we restrict certain activity|we detected automated/i.test(visibleText);
}

function detectLogin(channel: MessageChannel, pageUrl: string): boolean {
  if (channel === "instagram") {
    return /instagram\.com\/accounts\/login/i.test(pageUrl);
  }
  return /facebook\.com\/(login|checkpoint)/i.test(pageUrl);
}

async function inspect(page: Page, channel: MessageChannel): Promise<ChannelProbe> {
  const url = page.url();
  const text = await bodyText(page);
  if (detectChallenge(url, text)) {
    return {
      channel,
      status: "needs_login",
      lastErrorCode: "PLATFORM_CHALLENGE",
      lastErrorMessage: "A verificação ou restrição do Meta exige atenção manual. O worker pausou este canal.",
    };
  }
  if (detectLogin(channel, url)) {
    return {
      channel,
      status: "needs_login",
      lastErrorCode: "LOGIN_REQUIRED",
      lastErrorMessage: "Entre manualmente na conta neste navegador para habilitar o canal.",
    };
  }
  return { channel, status: "connected" };
}

async function findComposer(page: Page) {
  const candidates = [
    page.locator('[contenteditable="true"][role="textbox"]'),
    page.locator('[contenteditable="true"]'),
    page.locator("textarea"),
  ];
  for (const candidate of candidates) {
    if (await candidate.count()) {
      const last = candidate.last();
      if (await last.isVisible().catch(() => false)) return last;
    }
  }
  return null;
}

async function sendAndConfirm(page: Page, text: string): Promise<void> {
  const composer = await findComposer(page);
  if (!composer) throw new DeliveryError("Não encontrei o campo de mensagem.", "failed", "COMPOSER_NOT_FOUND");
  await composer.fill(text);
  const sendButton = page.getByRole("button", { name: /^(send|enviar|send message|enviar mensagem)$/i }).last();
  let submitStarted = false;
  try {
    if (await sendButton.count()) {
      submitStarted = true;
      await sendButton.click({ timeout: 5000 });
    } else {
      submitStarted = true;
      await composer.press("Enter");
    }
    await page.waitForTimeout(1800);
    const after = await findComposer(page);
    const remaining = after
      ? await after.evaluate((element) => {
          const node = element as HTMLInputElement | HTMLTextAreaElement;
          return "value" in node ? node.value : node.textContent || "";
        })
      : "";
    const transcript = await bodyText(page);
    if (!remaining.trim() && transcript.includes(text.slice(0, Math.min(24, text.length)))) return;
    throw new DeliveryError(
      "A interface não confirmou a entrega. O job foi marcado para revisão e não será reenviado automaticamente.",
      "unknown",
      "DELIVERY_UNCONFIRMED",
    );
  } catch (error: any) {
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError(
      submitStarted
        ? "O clique de envio ocorreu, mas a confirmação se perdeu. Verifique a conversa antes de qualquer reenvio."
        : error?.message || "Falha antes do envio.",
      submitStarted ? "unknown" : "failed",
      submitStarted ? "DELIVERY_UNCONFIRMED" : "UI_SEND_FAILED",
    );
  }
}

export class MetaBrowserAdapter {
  private readonly channelPages = new Map<MessageChannel, Page>();

  constructor(private readonly context: BrowserContext) {}

  private async getPage(channel: MessageChannel): Promise<Page> {
    const cached = this.channelPages.get(channel);
    if (cached && !cached.isClosed()) return cached;
    const domain = channel === "instagram" ? "instagram.com" : "facebook.com";
    const existing = this.context.pages().find((page) => page.url().includes(domain));
    const page = existing || await this.context.newPage();
    this.channelPages.set(channel, page);
    return page;
  }

  async probe(channel: MessageChannel): Promise<ChannelProbe> {
    const page = await this.getPage(channel);
    const url = channel === "instagram"
      ? "https://www.instagram.com/direct/inbox/"
      : "https://www.facebook.com/messages/";
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(900);
      return await inspect(page, channel);
    } catch (error: any) {
      return {
        channel,
        status: "error",
        lastErrorCode: "CHANNEL_UNREACHABLE",
        lastErrorMessage: error?.message || "Não foi possível abrir o canal.",
      };
    }
  }

  async send(job: ClaimedOutboundJob): Promise<void> {
    if (!job.recipient) throw new DeliveryError("O lead vinculado não existe.", "failed", "LEAD_NOT_FOUND");
    if (job.channel === "instagram") {
      await this.sendInstagram(job);
      return;
    }
    await this.sendFacebook(job);
  }

  private async sendInstagram(job: ClaimedOutboundJob): Promise<void> {
    const username = usernameFromInstagramUrl(job.recipient?.instagramUrl);
    if (!username) throw new DeliveryError("O lead não possui um perfil Instagram válido.", "failed", "RECIPIENT_NOT_FOUND");
    const page = await this.getPage("instagram");
    let submissionStarted = false;
    try {
      await page.goto("https://www.instagram.com/direct/new/", { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(1200);
      const state = await inspect(page, "instagram");
      if (state.status !== "connected") {
        throw new DeliveryError(state.lastErrorMessage || "Instagram desconectado.", "failed", state.lastErrorCode || "CHANNEL_NOT_READY");
      }
      const search = page.getByRole("textbox").first();
      if (!(await search.count())) throw new DeliveryError("Não encontrei a busca de destinatários do Instagram.", "failed", "RECIPIENT_SEARCH_NOT_FOUND");
      await search.fill(username);
      await page.waitForTimeout(1400);
      const result = page.getByText(new RegExp(escapeForRegex(username), "i")).first();
      if (!(await result.count())) throw new DeliveryError("O Instagram não mostrou esse destinatário na busca.", "failed", "RECIPIENT_NOT_FOUND");
      await result.click({ timeout: 8000 });
      await page.waitForTimeout(500);
      const next = page.getByRole("button", { name: /^(next|avançar|seguinte)$/i }).first();
      if (await next.count()) await next.click();
      await page.waitForTimeout(1000);
      const composer = await findComposer(page);
      if (!composer) throw new DeliveryError("Não encontrei o campo de mensagem do Instagram.", "failed", "COMPOSER_NOT_FOUND");
      submissionStarted = true;
      await sendAndConfirm(page, job.text);
    } catch (error: any) {
      if (error instanceof DeliveryError) throw error;
      throw new DeliveryError(
        submissionStarted
          ? "O envio do Instagram pode ter ocorrido; confira a conversa antes de repetir."
          : error?.message || "Falha ao preparar o envio pelo Instagram.",
        submissionStarted ? "unknown" : "failed",
        submissionStarted ? "DELIVERY_UNCONFIRMED" : "INSTAGRAM_UI_FAILED",
      );
    }
  }

  private async sendFacebook(job: ClaimedOutboundJob): Promise<void> {
    const target = job.recipient?.facebookUrl;
    if (!target) throw new DeliveryError("O lead não possui um perfil Facebook válido.", "failed", "RECIPIENT_NOT_FOUND");
    const page = await this.getPage("facebook");
    let submissionStarted = false;
    try {
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(1200);
      const state = await inspect(page, "facebook");
      if (state.status !== "connected") {
        throw new DeliveryError(state.lastErrorMessage || "Facebook desconectado.", "failed", state.lastErrorCode || "CHANNEL_NOT_READY");
      }
      const messageButton = page.getByRole("button", { name: /message|mensagem/i }).first();
      const messageLink = page.getByRole("link", { name: /message|mensagem/i }).first();
      if (await messageButton.count()) {
        await messageButton.click({ timeout: 8000 });
      } else if (await messageLink.count()) {
        await messageLink.click({ timeout: 8000 });
      } else {
        throw new DeliveryError("A página não oferece um botão de mensagem detectável.", "failed", "MESSAGE_ACTION_NOT_FOUND");
      }
      await page.waitForTimeout(1200);
      const allPages = this.context.pages();
      const activePage = allPages[allPages.length - 1] || page;
      this.channelPages.set("facebook", activePage);
      if (activePage !== page) {
        await activePage.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => undefined);
      }
      const stateAfterOpen = await inspect(activePage, "facebook");
      if (stateAfterOpen.status !== "connected") {
        throw new DeliveryError(stateAfterOpen.lastErrorMessage || "Facebook desconectado.", "failed", stateAfterOpen.lastErrorCode || "CHANNEL_NOT_READY");
      }
      const composer = await findComposer(activePage);
      if (!composer) throw new DeliveryError("Não encontrei o campo de mensagem do Facebook.", "failed", "COMPOSER_NOT_FOUND");
      submissionStarted = true;
      await sendAndConfirm(activePage, job.text);
    } catch (error: any) {
      if (error instanceof DeliveryError) throw error;
      throw new DeliveryError(
        submissionStarted
          ? "O envio pelo Facebook pode ter ocorrido; confira a conversa antes de repetir."
          : error?.message || "Falha ao preparar o envio pelo Facebook.",
        submissionStarted ? "unknown" : "failed",
        submissionStarted ? "DELIVERY_UNCONFIRMED" : "FACEBOOK_UI_FAILED",
      );
    }
  }
}
