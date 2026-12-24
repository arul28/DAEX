/**
 * Runtime-neutral Google Live Interactions (`gemini-live-1`) and Gemini TTS
 * preview protocol helpers shared by Desktop Main (`daexVoiceMainService.ts`)
 * and the Cloudflare Account Directory Worker (`apps/account-directory/src/daexVoice.ts`).
 *
 * Pure Web APIs only (`Uint8Array`, `DataView`, `atob`, `btoa`) — no Node
 * `Buffer` or Worker-specific imports so both runtimes share one contract.
 */

import { DEFAULT_GEMINI_VOICE_NAME, isGeminiVoiceName, VOICE_CALL_LIMIT_MS } from "./codexVoice";

export const DAEX_VOICE_DEFAULT_MODEL = "gemini-live-1";
export const DAEX_VOICE_DEFAULT_TTS_MODEL = "gemini-2.5-flash-preview-tts";
/** `Fola` is a Live Interactions voice not yet exposed on `gemini-2.5-flash-preview-tts`. */
export const DAEX_VOICE_TTS_FALLBACK_VOICE = "Aoede";
/** The call limit, plus time to connect and to hang up. */
export const DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS = VOICE_CALL_LIMIT_MS / 1_000 + 90;
export const DAEX_VOICE_MAX_SYSTEM_INSTRUCTION_CHARS = 32_000;
export const DAEX_VOICE_MAX_TOOLS = 24;
export const DAEX_VOICE_MAX_OFFER_SDP_CHARS = 64_000;

export const SAFE_VOICE_INTERACTION_ID = /^[A-Za-z0-9._-]{4,128}$/;
export const SAFE_VOICE_AUTH_TOKEN_SUFFIX = /^[0-9a-f]{32,128}$/i;

export function sanitizeGeminiVoiceName(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_GEMINI_VOICE_NAME;
  const trimmed = raw.trim();
  return isGeminiVoiceName(trimmed) ? trimmed : DEFAULT_GEMINI_VOICE_NAME;
}

export function stripVoiceAuthTokenPrefix(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return trimmed.startsWith("auth_tokens/") ? trimmed.slice("auth_tokens/".length) : trimmed;
}

export function sanitizeVoiceTools(rawTools: unknown): unknown[] {
  const tools: unknown[] = [];
  if (!Array.isArray(rawTools)) return tools;
  for (const rawTool of rawTools.slice(0, DAEX_VOICE_MAX_TOOLS)) {
    if (!rawTool || typeof rawTool !== "object" || Array.isArray(rawTool)) continue;
    const entry = rawTool as Record<string, unknown>;
    if (entry.type === "google_search") {
      tools.push({ type: "google_search" });
    } else if (
      entry.type === "function"
      && typeof entry.name === "string"
      && /^[a-z][a-z0-9_]{0,63}$/.test(entry.name)
    ) {
      tools.push({
        type: "function",
        name: entry.name,
        ...(typeof entry.description === "string" ? { description: entry.description.slice(0, 1_000) } : {}),
        ...(entry.parameters && typeof entry.parameters === "object" && !Array.isArray(entry.parameters)
          ? { parameters: entry.parameters }
          : {}),
      });
    }
  }
  return tools;
}

/** What people type as the voice language, and the code Google documents for it. */
const SPEECH_LANGUAGE_NAMES: Record<string, string> = {
  afrikaans: "af", albanian: "sq", amharic: "am", arabic: "ar", armenian: "hy", azerbaijani: "az",
  basque: "eu", belarusian: "be", bengali: "bn", bosnian: "bs", bulgarian: "bg", burmese: "my", catalan: "ca",
  chinese: "zh-Hans", mandarin: "zh-Hans", "simplified chinese": "zh-Hans", "traditional chinese": "zh-Hant",
  zh: "zh-Hans", "zh-tw": "zh-Hant", "zh-hk": "zh-Hant",
  croatian: "hr", czech: "cs", danish: "da", dutch: "nl",
  english: "en", "american english": "en-US", "british english": "en-GB",
  "australian english": "en-AU", "indian english": "en-IN",
  estonian: "et", filipino: "fil", tagalog: "fil", finnish: "fi", french: "fr", galician: "gl", georgian: "ka",
  german: "de", greek: "el", gujarati: "gu", hebrew: "he", hindi: "hi", hungarian: "hu", icelandic: "is",
  indonesian: "id", irish: "ga", italian: "it", japanese: "ja", kannada: "kn", kazakh: "kk", khmer: "km",
  korean: "ko", latvian: "lv", lithuanian: "lt", macedonian: "mk", malay: "ms", malayalam: "ml", marathi: "mr",
  mongolian: "mn", nepali: "ne", norwegian: "no", persian: "fa", farsi: "fa", polish: "pl",
  portuguese: "pt-BR", "brazilian portuguese": "pt-BR", "european portuguese": "pt-PT", pt: "pt-BR",
  punjabi: "pa", romanian: "ro", russian: "ru", serbian: "sr", sinhala: "si", slovak: "sk", slovenian: "sl",
  somali: "so", spanish: "es", swahili: "sw", swedish: "sv", tamil: "ta", telugu: "te", thai: "th", turkish: "tr",
  ukrainian: "uk", urdu: "ur", uzbek: "uz", vietnamese: "vi", welsh: "cy", zulu: "zu",
  deutsch: "de", español: "es", français: "fr", italiano: "it", português: "pt-BR", 中文: "zh-Hans", 日本語: "ja", 한국어: "ko",
};
const SPEECH_LANGUAGE_CODES = new Map<string, string>([
  ...Object.values(SPEECH_LANGUAGE_NAMES).map((code): [string, string] => [code.toLowerCase(), code]),
  ...Object.entries(SPEECH_LANGUAGE_NAMES),
]);

/**
 * The language setting is free text. Null when it names no code Google
 * documents: the system instruction carries the person's own words.
 */
function speechLanguageCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase().replaceAll("_", "-");
  // "fr-ca" and "french (canada)" have no code of their own, so the language alone goes.
  return SPEECH_LANGUAGE_CODES.get(text) ?? SPEECH_LANGUAGE_CODES.get(text.split(/ ?[-(,]/)[0]!) ?? null;
}

export function buildGeminiLiveInteractionBody(args: {
  systemInstruction?: unknown;
  tools?: unknown;
  voice?: unknown;
  language?: unknown;
  model?: string;
}): Record<string, unknown> {
  const systemInstruction = typeof args.systemInstruction === "string"
    ? args.systemInstruction.trim().slice(0, DAEX_VOICE_MAX_SYSTEM_INSTRUCTION_CHARS)
    : "";
  const voice = sanitizeGeminiVoiceName(args.voice);
  const language = speechLanguageCode(args.language);
  const tools = sanitizeVoiceTools(args.tools);

  const speechConfig: Record<string, unknown> = { voice };
  if (language) speechConfig.language = language;

  return {
    model: args.model?.trim() || DAEX_VOICE_DEFAULT_MODEL,
    store: false,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    generation_config: {
      thinking_level: "minimal",
      speech_config: [speechConfig],
      audio_config: {
        start_of_speech_sensitivity: "high",
        end_of_speech_sensitivity: "high",
        silence_duration_ms: 400,
        prefix_padding_ms: 150,
      },
    },
  };
}

export function previewTtsVoiceFor(voice: string): string {
  const safe = sanitizeGeminiVoiceName(voice);
  return safe === "Fola" ? DAEX_VOICE_TTS_FALLBACK_VOICE : safe;
}

export function buildGeminiTtsSampleBody(voice: string): Record<string, unknown> {
  return {
    contents: [{ parts: [{ text: "Say naturally: Hey, ready whenever you are." }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: previewTtsVoiceFor(voice) },
        },
      },
    },
  };
}

/** Encodes raw 16-bit mono PCM bytes into a playable WAV container. Returns null on malformed base64. */
export function pcm16ToWavBase64(pcmBase64: string, sampleRate = 24_000): string | null {
  let binary: string;
  try {
    binary = atob(pcmBase64);
  } catch {
    return null;
  }
  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 8_000 && sampleRate <= 96_000
    ? Math.floor(sampleRate)
    : 24_000;
  const pcmLen = binary.length;
  const wav = new Uint8Array(44 + pcmLen);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) wav[offset + i] = str.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcmLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, pcmLen, true);
  for (let i = 0; i < pcmLen; i += 1) wav[44 + i] = binary.charCodeAt(i);
  let out = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < wav.length; i += chunkSize) {
    out += String.fromCharCode(...wav.subarray(i, i + chunkSize));
  }
  return btoa(out);
}

/** Extracts playable base64 audio from a Gemini TTS `generateContent` JSON payload. */
export function decodeGeminiTtsAudioResponse(
  payload: unknown,
): { audioBase64: string; mimeType: string } | null {
  const candidates = (payload as {
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: unknown; data?: unknown } }> } }>;
  } | null)?.candidates;
  const inline = candidates?.[0]?.content?.parts?.[0]?.inlineData;
  const rawData = typeof inline?.data === "string" ? inline.data.trim() : "";
  const rawMime = typeof inline?.mimeType === "string" ? inline.mimeType.trim() : "";
  if (!rawData) return null;
  if (/pcm|audio\/l16/i.test(rawMime)) {
    const rateMatch = /rate=(\d+)/i.exec(rawMime);
    const rate = rateMatch ? Number(rateMatch[1]) || 24_000 : 24_000;
    const wav = pcm16ToWavBase64(rawData, rate);
    if (!wav) return null;
    return { audioBase64: wav, mimeType: "audio/wav" };
  }
  return { audioBase64: rawData, mimeType: rawMime || "audio/wav" };
}
