/**
 * The language models of the AI Assistant, chosen with `--llm`:
 *
 * - `rule-based` (the default, and what the tests use): deterministic
 *   stand-ins written as ADK models, offline and with no key;
 * - `gemini`: Gemini through ADK, with the key in GOOGLE_API_KEY (`.env`);
 * - `injected`: the stand-ins, except that the planning model tries a prompt
 *   injection (`trip:attacks`).
 *
 * Whatever the model, it only proposes: it turns Alice's words into the
 * fields of her mandate, and picks among the agents the code accepted. Every
 * check is code that the model cannot skip or change.
 */
import { Gemini } from '@google/adk'

export const LLM_CHOICES = ['rule-based', 'gemini', 'injected'] as const
export type LlmChoice = (typeof LLM_CHOICES)[number]

/** Reads `--llm`; the default is `rule-based`. */
export function parseLlmChoice(value: string | undefined): LlmChoice {
  if (value === undefined) return 'rule-based'
  if ((LLM_CHOICES as readonly string[]).includes(value)) return value as LlmChoice
  throw new Error(`unknown --llm ${JSON.stringify(value)}: choose one of ${LLM_CHOICES.join(', ')}`)
}

/** Not ADK 2.5.0's own default (gemini-2.5-flash), which the Gemini API refuses to new users. */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash'

/** The value of GOOGLE_API_KEY in .env.example. */
const PLACEHOLDER_KEY = 'your-api-key-here'

export class MissingApiKeyError extends Error {
  constructor() {
    super(
      'GOOGLE_API_KEY is not set. Copy .env.example to .env and put your Gemini API key in it, ' +
        'or run without an LLM (the default, --llm rule-based)',
    )
    this.name = 'MissingApiKeyError'
  }
}

/** Gemini with the key in GOOGLE_API_KEY and the model in GEMINI_MODEL (default {@link DEFAULT_GEMINI_MODEL}). */
export function geminiFromEnv(env: Record<string, string | undefined> = process.env): Gemini {
  const apiKey = env.GOOGLE_API_KEY?.trim()
  if (!apiKey || apiKey === PLACEHOLDER_KEY) throw new MissingApiKeyError()
  return new Gemini({ model: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL, apiKey })
}
