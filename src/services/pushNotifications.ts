import { deleteToken, getMessaging, getToken, isSupported, onMessage } from "firebase/messaging";
import { app } from "../lib/firebase";

export async function subscribeToWebPush(vapidKey: string): Promise<string> {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Este navegador não oferece suporte a service workers.");
  }
  if (!await isSupported()) {
    throw new Error("Este navegador não oferece suporte a Firebase Web Push.");
  }
  const registration = await navigator.serviceWorker.register("/firebase-messaging-sw.js", { scope: "/" });
  const token = await getToken(getMessaging(app), {
    vapidKey,
    serviceWorkerRegistration: registration,
  });
  if (!token) throw new Error("O Firebase não retornou um token para este navegador.");
  return token;
}

export async function getCurrentWebPushToken(vapidKey: string): Promise<string | null> {
  if (!await isSupported() || !("serviceWorker" in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  if (!registration) return null;
  const token = await getToken(getMessaging(app), {
    vapidKey,
    serviceWorkerRegistration: registration,
  });
  return token || null;
}

export async function deleteCurrentWebPushToken(): Promise<void> {
  if (await isSupported()) await deleteToken(getMessaging(app));
}

export async function listenForForegroundPush(): Promise<() => void> {
  if (!await isSupported()) return () => undefined;
  return onMessage(getMessaging(app), (payload) => {
    if (!("Notification" in window) || window.Notification.permission !== "granted") return;
    const data = payload.data || {};
    void navigator.serviceWorker.ready.then((registration) => registration.showNotification(
      data.title || "Nova resposta no CRM",
      {
        body: data.body || "Uma nova mensagem chegou. Abra a Inbox para responder.",
        tag: data.tag || "crm-inbox-inbound",
        renotify: false,
        data: { url: data.url || "/?tab=inbox" },
      },
    )).catch((error) => console.warn("[Push] Não foi possível exibir notificação:", error));
  });
}
