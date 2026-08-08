/** Supported visitor/assistant languages. */
export type AssistantLanguage = 'en' | 'zh';
export type AssistantLanguageMode = 'switch' | AssistantLanguage;

export type AssistantLanguageSettings = {
  mode: AssistantLanguageMode;
  defaultLanguage: AssistantLanguage;
};

export const DEFAULT_ASSISTANT_LANGUAGE: AssistantLanguageSettings = {
  mode: 'switch',
  defaultLanguage: 'en',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function language(value: unknown, fallback: AssistantLanguage): AssistantLanguage {
  return value === 'zh' || value === 'en' ? value : fallback;
}

/** Normalize language settings stored in the assistant params JSON. */
export function assistantLanguageFromParams(params: string | unknown): AssistantLanguageSettings {
  let parsed: unknown = params;
  if (typeof params === 'string') {
    try {
      parsed = JSON.parse(params || '{}');
    } catch {
      parsed = {};
    }
  }

  const configured = isRecord(parsed) && isRecord(parsed.language) ? parsed.language : {};
  const mode = configured.mode === 'en' || configured.mode === 'zh' || configured.mode === 'switch'
    ? configured.mode : DEFAULT_ASSISTANT_LANGUAGE.mode;
  return {
    mode,
    defaultLanguage: language(configured.defaultLanguage, DEFAULT_ASSISTANT_LANGUAGE.defaultLanguage),
  };
}

/** Resolve the language for one conversation turn. */
export function languageForConversation(
  settings: AssistantLanguageSettings,
  selected: unknown,
): AssistantLanguage {
  if (settings.mode === 'en' || settings.mode === 'zh') return settings.mode;
  return language(selected, settings.defaultLanguage);
}

/** Prompt instruction appended after the admin's system prompt. */
export function languageInstruction(value: AssistantLanguage): string {
  return value === 'zh'
    ? '用简体中文回答。除非用户明确要求翻译，否则不要用英文回答。'
    : 'Answer in English. Do not answer in Chinese unless the user explicitly asks for a translation.';
}
