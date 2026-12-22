/**
 * Today's date for a system prompt. It is a date, not a time, so the prompt
 * stays the same for the whole day and the provider's prompt cache still hits.
 */
export function currentDateBlock(): string {
  return `<current_date>Today is ${new Date().toISOString().slice(0, 10)} (UTC).</current_date>`;
}

/**
 * The time of one user turn. Put it after the conversation history, never in a
 * system prompt, where a new value each turn would miss the prompt cache.
 *
 * It has seconds, because the datetime inputs of the platform procedures
 * refuse a time without them, and a model copies the format that it sees.
 */
export function currentTimeBlock(): string {
  return `<current_time>${new Date().toISOString().slice(0, 19)}Z</current_time>`;
}
