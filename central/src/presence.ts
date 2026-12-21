export type ReceiverStatus = "unknown" | "offline" | "idle" | "busy";

/**
 * Reads an Asterisk PIDF presence document.
 *   <basic>closed</basic>             -> offline (not registered)
 *   <basic>open</basic> + note Ready  -> idle
 *   <basic>open</basic> + other note  -> busy (On the phone, Ringing, ...)
 */
export function parsePidf(body: string): ReceiverStatus {
  if (!body) return "unknown";
  const doc = new DOMParser().parseFromString(body, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return "unknown";

  const basic = doc.getElementsByTagNameNS("*", "basic")[0]?.textContent?.trim().toLowerCase();
  if (basic === "closed") return "offline";
  if (basic !== "open") return "unknown";

  const notes = Array.from(doc.getElementsByTagNameNS("*", "note")).map((n) =>
    (n.textContent ?? "").trim().toLowerCase(),
  );
  return notes.includes("ready") ? "idle" : "busy";
}
