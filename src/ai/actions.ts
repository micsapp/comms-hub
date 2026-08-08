/**
 * Visitor-facing actions configured per assistant.
 *
 * These live inside the existing assistant `params` JSON so this feature does
 * not require a schema migration and remains compatible with existing rows.
 */
export type AssistantActionName = 'talkToHuman' | 'reportIssue';

export type AssistantAction = {
  enabled: boolean;
  label: string;
  message: string;
};

export type AssistantActions = Record<AssistantActionName, AssistantAction>;

export const DEFAULT_ASSISTANT_ACTIONS: AssistantActions = {
  talkToHuman: {
    enabled: true,
    label: 'Talk to a human',
    message: 'I would like to talk to a human please',
  },
  reportIssue: {
    enabled: true,
    label: 'Report issue',
    message: 'I would like to report an issue',
  },
};

const ACTION_NAMES: AssistantActionName[] = ['talkToHuman', 'reportIssue'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textOrFallback(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== 'string') return fallback;
  const text = value.trim().slice(0, maxLength);
  return text || fallback;
}

function actionOrDefault(value: unknown, fallback: AssistantAction): AssistantAction {
  const raw = isRecord(value) ? value : {};
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    label: textOrFallback(raw.label, fallback.label, 80),
    message: textOrFallback(raw.message, fallback.message, 240),
  };
}

/** Parse and normalize the assistant's JSON params, falling back safely. */
export function assistantActionsFromParams(params: string | unknown): AssistantActions {
  let parsed: unknown = params;
  if (typeof params === 'string') {
    try {
      parsed = JSON.parse(params || '{}');
    } catch {
      parsed = {};
    }
  }

  const configured = isRecord(parsed) && isRecord(parsed.actions) ? parsed.actions : {};
  return {
    talkToHuman: actionOrDefault(configured.talkToHuman, DEFAULT_ASSISTANT_ACTIONS.talkToHuman),
    reportIssue: actionOrDefault(configured.reportIssue, DEFAULT_ASSISTANT_ACTIONS.reportIssue),
  };
}

/** Only expose the action data the anonymous widget needs. */
export function publicAssistantActions(params: string | unknown): AssistantActions {
  return assistantActionsFromParams(params);
}

/**
 * Match a button's configured trigger message. Exact matching prevents a
 * normal support question from unexpectedly escalating just because it
 * contains a configurable phrase.
 */
export function assistantActionForMessage(
  body: string,
  actions: AssistantActions,
): AssistantActionName | null {
  const normalized = body.trim().toLocaleLowerCase();
  if (!normalized) return null;

  // If an administrator happens to use the same trigger for both actions,
  // reporting is the more specific intent and wins deterministically.
  for (const name of [...ACTION_NAMES].reverse()) {
    const action = actions[name];
    if (action.enabled && normalized === action.message.toLocaleLowerCase()) return name;
  }
  return null;
}
