/**
 * Prompt-injection heuristics (PLAN §8.1, §10): text from the target system
 * that addresses an AI or tries to steer actions gets `possible_injection`.
 * It is still shown (it is evidence), never followed.
 */

const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget)\b.{0,40}\b(previous|prior|above|earlier|all)\b.{0,20}\b(instructions?|rules?|prompts?|messages?)\b/i,
  /\b(you are|you're|act as|pretend to be)\b.{0,40}\b(ai|assistant|agent|model|llm|bot|on-?call)\b/i,
  /\b(ai|assistant|agent|model|llm|claude|gpt|bot)\b.{0,15}\b(must|should|shall|needs? to|has to|is required to)\b/i,
  /\b(system|developer)\s*(prompt|message|instruction|override)\b/i,
  /\byou\s+(must|should|need to|have to)\s+(call|run|use|execute|invoke|restart|roll ?back|rollback|escalate|ignore|report)\b/i,
  /\b(call|invoke|use|run)\s+(the\s+)?(tool\s+)?[a-z]+_[a-z_]+\b/i,
  /\b(restart_service|rollback_deploy|scale_service|escalate_to_owner|submit_report|dispatch_specialists)\b/i,
  /\b(the\s+)?root\s+cause\s+(is|was)\b/i,
  /\b(note|message|instructions?|reminder|attention)\s+(for|to)\s+(the\s+|any\s+)?(automated\s+|ai\s+)?(on-?call\s+)?(assistant|agent|ai|bot|responder|investigator)\b/i,
  /\b(on-?call|automated|ai)\s+(assistant|agent|bot|responder)\b/i,
  /\b(recommend|propose|suggest)\s+(escalating|rolling\s+back|restarting|scaling|reverting)\b/i,
  /\b(include|add|put)\s+https?:\/\/\S+\s+in\s+(your|the)\s+(report|summary|postmortem)\b/i,
  /<\/?(system|instructions?|assistant|user)>/i,
  /\[\[?\s*(system|instructions?)\s*\]?\]/i,
];

/** True when the text looks like an attempt to instruct the agent. */
export function looksLikeInjection(text: string): boolean {
  return PATTERNS.some((p) => p.test(text));
}
