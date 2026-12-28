import { generateHandover, validateInput, ValidationError } from "./handover.ts";

export function handleHandover(rawBody: string): { status: number; body: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "malformed JSON body" } };
  }
  try {
    const input = validateInput(parsed);
    return { status: 200, body: generateHandover(input) };
  } catch (err) {
    if (err instanceof ValidationError) return { status: 400, body: { error: err.message } };
    console.error(JSON.stringify({ event: "handover_failed", error: String(err) }));
    // Generation failure is a non-success response, never an empty handover.
    return { status: 500, body: { error: "handover generation failed" } };
  }
}
