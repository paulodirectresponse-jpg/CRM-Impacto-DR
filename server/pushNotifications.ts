import { createHash } from "node:crypto";
import { getMessaging } from "firebase-admin/messaging";
import { adminDb, app } from "./firebaseAdmin";

const pushDevices = adminDb.collection("notificationSubscriptions");

function deviceDocumentId(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function registerPushDevice(input: {
  token: string;
  userId: string;
  userEmail: string;
  userAgent?: string;
}): Promise<void> {
  const ref = pushDevices.doc(deviceDocumentId(input.token));
  const existing = await ref.get();
  const now = new Date().toISOString();
  await ref.set({
    token: input.token,
    userId: input.userId,
    userEmail: input.userEmail,
    platform: "web",
    userAgent: input.userAgent || null,
    createdAt: existing.exists ? existing.data()?.createdAt || now : now,
    updatedAt: now,
  }, { merge: true });
}

export async function unregisterPushDevice(token: string, userId: string): Promise<boolean> {
  const ref = pushDevices.doc(deviceDocumentId(token));
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.userId !== userId) return false;
  await ref.delete();
  return true;
}

export async function sendInboundMessagePush(): Promise<{ sent: number; failed: number }> {
  const snapshot = await pushDevices.get();
  const devices = snapshot.docs
    .map((doc) => ({ id: doc.id, token: String(doc.data().token || "") }))
    .filter((device) => device.token);
  if (devices.length === 0) return { sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;
  const staleCodes = new Set([
    "messaging/registration-token-not-registered",
    "messaging/invalid-registration-token",
  ]);
  for (let offset = 0; offset < devices.length; offset += 500) {
    const batch = devices.slice(offset, offset + 500);
    const response = await getMessaging(app).sendEachForMulticast({
      tokens: batch.map((device) => device.token),
      data: {
        title: "Nova resposta no CRM",
        body: "Uma nova mensagem chegou. Abra a Inbox para responder.",
        url: "/?tab=inbox",
        tag: "crm-inbox-inbound",
      },
      webpush: {
        headers: { Urgency: "high" },
      },
    });
    sent += response.successCount;
    failed += response.failureCount;

    const staleRemovals: Promise<unknown>[] = [];
    response.responses.forEach((result, index) => {
      if (result.error && staleCodes.has(result.error.code)) {
        staleRemovals.push(pushDevices.doc(batch[index].id).delete());
      }
    });
    if (staleRemovals.length) await Promise.all(staleRemovals);
  }
  return { sent, failed };
}
