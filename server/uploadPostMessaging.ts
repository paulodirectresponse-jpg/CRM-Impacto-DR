import type { MessageChannel } from "../src/messaging/types";

export interface UploadPostParticipantIdentity {
  username?: string;
  name?: string;
}

export async function resolveUploadPostParticipant(input: {
  channel: MessageChannel;
  participantId: string;
}): Promise<UploadPostParticipantIdentity | null> {
  const apiKey = process.env.UPLOAD_POST_API_KEY?.trim();
  const profileUsername = process.env.UPLOAD_POST_PROFILE_USERNAME?.trim();
  if (!apiKey || !profileUsername) return null;

  const params = new URLSearchParams({
    platform: input.channel,
    user: profileUsername,
    participant_id: input.participantId,
    limit: "1",
    messages_limit: "1",
  });
  if (input.channel === "facebook" && process.env.UPLOAD_POST_FACEBOOK_PAGE_ID?.trim()) {
    params.set("page_id", process.env.UPLOAD_POST_FACEBOOK_PAGE_ID.trim());
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const response = await fetch("https://api.upload-post.com/api/uploadposts/dms/conversations?" + params.toString(), {
      headers: { Authorization: "Apikey " + apiKey },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error("Upload-Post conversation lookup returned HTTP " + response.status);
    }

    const payload = await response.json() as {
      conversations?: Array<{
        participants?: { data?: Array<{ id?: string; username?: string; name?: string; is_me?: boolean }> };
      }>;
    };
    const participants = payload.conversations?.[0]?.participants?.data || [];
    const participant = participants.find((item) => String(item.id || "") === input.participantId && item.is_me !== true);
    if (!participant) return null;

    return {
      username: typeof participant.username === "string" ? participant.username : undefined,
      name: typeof participant.name === "string" ? participant.name : undefined,
    };
  } finally {
    clearTimeout(timeout);
  }
}
