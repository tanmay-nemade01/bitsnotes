/**
 * Chatbot model configuration.
 *
 * The admin-selected OpenRouter model is persisted in `app_settings` under the
 * `chatbot_model` key. When unset, the default is OpenRouter's Free Models
 * Router (`openrouter/free`): every request is routed to a free model that
 * fits it, with fallbacks only to other free models — never a paid one.
 * Paid models are used ONLY when an admin explicitly selects one in the
 * backstage settings panel.
 *
 * Operational note: free endpoints are rate-limited per OpenRouter account
 * (20 req/min, 50 req/day by default; a one-time $10 credit purchase lifts
 * the daily cap to 1,000 without changing the $0 inference pricing).
 */

import type { AuthDb } from './auth/db';

export const CHATBOT_MODEL_SETTING_KEY = 'chatbot_model';
const MODEL_CACHE_TTL_MS = 60_000;

/**
 * Free Models Router — OpenRouter picks a fitting free model per request
 * and never falls back to a paid one. Kept as a single-entry list on
 * purpose: adding paid slugs here would silently bill fallbacks.
 */
export const DEFAULT_CHATBOT_MODELS = ['openrouter/free'];

export interface ChatbotModelConfig {
  /** Selected model, or null when the deployment is using the defaults. */
  model: string | null;
  /** Ordered fallback list passed to OpenRouter. */
  models: string[];
  isDefault: boolean;
}

let modelCache = new WeakMap<AuthDb, { config: ChatbotModelConfig; fetchedAt: number }>();

/** Clear the per-isolate chatbot model cache (used on updates and in tests). */
export function clearChatbotModelCache(db?: AuthDb): void {
  if (db) {
    modelCache.delete(db);
  } else {
    modelCache = new WeakMap();
  }
}

/** Validate an OpenRouter-style model id. */
export function isValidModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^[A-Za-z0-9~][A-Za-z0-9._:~/-]{2,200}$/.test(value.trim());
}

/** Resolve the active chatbot model configuration (60s in-memory cache per DB). */
export async function getChatbotModel(db: AuthDb): Promise<ChatbotModelConfig> {
  const cached = modelCache.get(db);
  if (cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
    return {
      model: cached.config.model,
      models: [...cached.config.models],
      isDefault: cached.config.isDefault,
    };
  }

  try {
    const row = await db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .bind(CHATBOT_MODEL_SETTING_KEY)
      .first<{ value: string }>();

    const value = row?.value?.trim();
    const config: ChatbotModelConfig =
      value && isValidModelId(value)
        ? { model: value, models: [value], isDefault: false }
        : { model: null, models: [...DEFAULT_CHATBOT_MODELS], isDefault: true };

    modelCache.set(db, { config, fetchedAt: Date.now() });
    return { model: config.model, models: [...config.models], isDefault: config.isDefault };
  } catch (err) {
    // The app_settings table may not be migrated yet — fall back to defaults.
    console.error('[chatbotSettings] Could not read model setting:', err);
  }

  return { model: null, models: [...DEFAULT_CHATBOT_MODELS], isDefault: true };
}

/** Persist the admin-selected model. */
export async function setChatbotModel(
  db: AuthDb,
  model: string,
  updatedBy: string | null
): Promise<void> {
  const value = model.trim();
  await db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`
    )
    .bind(CHATBOT_MODEL_SETTING_KEY, value, Date.now(), updatedBy)
    .run();
  clearChatbotModelCache(db);
}

/** Remove the override so the default model list is used again. */
export async function clearChatbotModel(db: AuthDb): Promise<void> {
  await db.prepare('DELETE FROM app_settings WHERE key = ?').bind(CHATBOT_MODEL_SETTING_KEY).run();
  clearChatbotModelCache(db);
}
