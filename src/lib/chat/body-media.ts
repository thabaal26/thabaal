/** Extracts an optional `[Media: https://...]` attachment tag from an outbound message body. */
export function parseOutboundBody(body: string | null): { text: string; mediaUrl: string | null } {
  if (!body) return { text: "", mediaUrl: null };
  const match = body.match(/\[Media:\s*(https?:\/\/[^\]\s]+)\]/i);
  if (!match) return { text: body, mediaUrl: null };
  const text = body.replace(match[0], "").trim();
  return { text, mediaUrl: match[1] };
}
