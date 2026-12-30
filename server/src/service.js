// La lógica del servicio, sin HTTP: se puede probar con un cliente de Claude y un almacén falsos.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { TASKS, mockResult } from "./tasks.js";

// Precios por millón de tokens (entrada, salida). Se pueden sustituir con la variable PRICES (JSON).
const DEFAULT_PRICES = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5-6": [2, 10],
  "claude-opus-5-5": [4, 20],
};

export function loadConfig(env = process.env) {
  const fast = env.MODEL_FAST?.trim() || "claude-haiku-5-5";
  const monthlyBudgetUsd = Number(env.MONTHLY_BUDGET_USD || 200);
  if (!Number.isFinite(monthlyBudgetUsd) || monthlyBudgetUsd < 0) {
    throw new Error("MONTHLY_BUDGET_USD debe ser un número finito no negativo");
  }
  return {
    aventurasServiceToken: env.CREA_AVENTURAS_SERVICE_TOKEN || "",
    // Llave de la app CREA Aventuras para tablets sin CREA Home (va dentro del APK: bajo privilegio).
    aventurasAppToken: env.CREA_AVENTURAS_APP_TOKEN || "",
    enabled: env.AI_ENABLED !== "false",
    mock: env.MOCK_AI === "1",
    authMode: env.AUTH_MODE === "mock" ? "mock" : "google",
    allowedDomains: (env.ALLOWED_DOMAINS || "creanicaragua.org").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    allowedAudiences: (env.ALLOWED_AUDIENCES || "").split(",").map((s) => s.trim()).filter(Boolean),
    models: { fast, teacher: env.MODEL_TEACHER?.trim() || fast },
    monthlyBudgetUsd,
    userDailyLimit: Number(env.USER_DAILY_LIMIT || 300),
    // CREA Aventuras entra con un token de servicio y una sola identidad para todas las tablets, así que
    // no puede compartir el límite de una persona: tiene su propio tope diario para todo el servicio.
    aventurasDailyLimit: Number(env.AVENTURAS_DAILY_LIMIT || 5000),
    // Tope diario de todas las tablets que entran con la llave de la app (ademas de 30 por tablet).
    aventurasAppDailyLimit: Number(env.AVENTURAS_APP_DAILY_LIMIT || 1500),
    // Activación por código (ADR-058): secreto para firmar los tokens de instalación (mínimo 32 caracteres; sin
    // él la activación queda apagada), duración del token y topes. El secreto NO va en ningún APK.
    aventurasTokenSecret: env.AVENTURAS_TOKEN_SECRET || "",
    aventurasTokenDays: Number(env.AVENTURAS_TOKEN_DAYS || 90),
    // Consultas del tutor por día de TODAS las tablets de un mismo código (además de 30 por tablet).
    aventurasCodeDailyLimit: Number(env.AVENTURAS_CODE_DAILY_LIMIT || 600),
    // Intentos de activar por hora: por tablet, por red y en total.
    aventurasActivateDeviceHourly: Number(env.AVENTURAS_ACTIVATE_DEVICE_HOURLY || 10),
    aventurasActivateIpHourly: Number(env.AVENTURAS_ACTIVATE_IP_HOURLY || 30),
    aventurasActivateHourly: Number(env.AVENTURAS_ACTIVATE_HOURLY || 600),
    // Reportes de contenido del tutor: por tablet y día, y tope diario de todo el servicio.
    aventurasReportDeviceLimit: Number(env.AVENTURAS_REPORT_DEVICE_LIMIT || 5),
    aventurasReportDailyLimit: Number(env.AVENTURAS_REPORT_DAILY_LIMIT || 200),
    suspendHours: Number(env.SUSPEND_HOURS || 6),
    prices: { ...DEFAULT_PRICES, ...(env.PRICES ? JSON.parse(env.PRICES) : {}) },
  };
}

class ServiceError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const dayKey = (now) => now.toISOString().slice(0, 10);
const monthKey = (now) => now.toISOString().slice(0, 7);

function priceFor(config, model) {
  const price = config.prices[model];
  if (!Array.isArray(price) || price.length !== 2 || !price.every(n => Number.isFinite(n) && n > 0)) {
    // Una tarifa ausente o inválida no debe abaratar la petición ni apagar las otras tareas.
    throw new ServiceError(503, "unavailable", "Tarifa de IA no configurada", { reason: "misconfigured" });
  }
  return price;
}

function costMicros(model, [priceIn, priceOut], usage) {
  // output_tokens ya incluye el razonamiento. Las escrituras de 1 h son parte del total de caché.
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  const reads = usage?.cache_read_input_tokens ?? 0;
  const longWrites = usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const writes = usage?.cache_creation_input_tokens ?? (longWrites + (usage?.cache_creation?.ephemeral_5m_input_tokens ?? 0));
  if (![input, output, reads, writes, longWrites].every(n => Number.isSafeInteger(n) && n >= 0) || longWrites > writes) {
    throw new ServiceError(502, "upstream", "Consumo no válido del servicio de IA");
  }
  const readFactor = ["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-opus-5-5"].includes(model) ? 0.05 : 0.1;
  const tier = model === "claude-haiku-5-5" && input + reads + writes > 100_000 ? 5 : 1;
  const billableInput = input + reads * readFactor + (writes - longWrites) * 1.25 + longWrites * 2;
  return Math.round((billableInput * priceIn + output * priceOut) * tier);
}

function badOutput() {
  return new ServiceError(502, "bad_output", "Respuesta no válida del modelo");
}

function readResult(response, structured) {
  if (response.stop_reason === "refusal") throw new ServiceError(422, "refused", "No se pudo procesar este contenido");
  // Incluye max_tokens y schema_enforcement_failed, aun si el JSON parece completo.
  if (response.stop_reason !== "end_turn" || !Array.isArray(response.content)) throw badOutput();
  const blocks = response.content.filter(block => block?.type === "text");
  if (!blocks.length || blocks.some(block => typeof block.text !== "string")) throw badOutput();
  if (structured) {
    // En Sonnet 5.6 los bloques anteriores pueden contener borradores incompletos.
    try {
      return JSON.parse(blocks.at(-1).text);
    } catch {
      throw badOutput();
    }
  }
  const text = blocks.map(block => block.text).join("").trim();
  if (!text) throw badOutput();
  return text;
}

export function createService({ config, store, claude, now = () => new Date() }) {
  // Una clave sin workspace propio exige indicar en qué workspace se factura cada petición.
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID;
  const client = claude ?? (config.mock ? null : new Anthropic(workspaceId ? { defaultHeaders: { "anthropic-workspace-id": workspaceId } } : {}));

  /** Si el servicio está apagado, sin créditos o sin presupuesto, dice por qué; si no, null. */
  async function unavailableReason() {
    if (!config.enabled) return "disabled";
    const control = await store.get("control");
    if (control?.enabled === false) return "disabled";
    if (control?.suspendedUntil && control.suspendedUntil > now().getTime()) return "suspended";
    const spend = await store.get(`spend/${monthKey(now())}`);
    if (((spend?.micros ?? 0) / 1_000_000) >= config.monthlyBudgetUsd) return "budget";
    return null;
  }

  async function status(user, deviceId) {
    const reason = await unavailableReason();
    const used = await store.get(`use/${dayKey(now())}/${deviceId}`);
    const remaining = {};
    for (const [name, task] of Object.entries(TASKS)) {
      remaining[name] = Math.max(0, task.limit.perDevice - (used?.[name] ?? 0));
    }
    return { available: reason === null, reason, tasks: Object.keys(TASKS), remaining };
  }

  /**
   * [dailyLimit] sustituye al límite diario por persona (USER_DAILY_LIMIT); lo usa CREA Aventuras, que
   * entra con una identidad de servicio compartida por todas sus tablets.
   */
  async function ask(user, deviceId, taskName, rawInput, { dailyLimit = config.userDailyLimit } = {}) {
    const task = TASKS[taskName];
    if (!task) throw new ServiceError(400, "unknown_task", "Tarea desconocida");
    const parsed = task.input.safeParse(rawInput);
    if (!parsed.success) throw new ServiceError(400, "invalid_input", "Datos no válidos");
    const input = parsed.data;

    const reason = await unavailableReason();
    if (reason) throw new ServiceError(503, "unavailable", "Funciones de IA no disponibles", { reason });

    // Límites: por dispositivo y tarea, y por persona en total, cada día.
    const day = dayKey(now());
    const deviceUse = await store.get(`use/${day}/${deviceId}`);
    if ((deviceUse?.[taskName] ?? 0) >= task.limit.perDevice) {
      throw new ServiceError(429, "daily_limit", "Límite diario alcanzado para esta función");
    }
    const userUse = await store.get(`user/${day}/${user.email}`);
    if ((userUse?.total ?? 0) >= dailyLimit) {
      throw new ServiceError(429, "daily_limit", "Límite diario alcanzado");
    }

    const model = task.model === "teacher" ? config.models.teacher : config.models.fast;
    let result;
    if (config.mock) {
      result = mockResult(taskName, input);
    } else {
      const price = priceFor(config, model);
      const response = await callClaude(task, model, input);
      // El proveedor puede facturar incluso una negativa o JSON truncado. Contar una sola vez.
      const micros = costMicros(model, price, response.usage);
      await store.increment(`spend/${day.slice(0, 7)}`, { micros, calls: 1 });
      result = readResult(response, !!task.output);
    }

    if (task.output) {
      const validated = task.output.safeParse(result);
      if (!validated.success) throw badOutput();
      result = validated.data;
    }
    if (task.validate && !task.validate(result, input)) throw badOutput();

    // Solo las respuestas útiles consumen cuota por tarea y persona.
    await store.increment(`use/${day}/${deviceId}`, { [taskName]: 1 });
    await store.increment(`user/${day}/${user.email}`, { total: 1 });
    return { result, model: config.mock ? "mock" : model };
  }

  async function callClaude(task, model, input) {
    const params = {
      model,
      max_tokens: task.maxTokens,
      system: task.system,
      messages: [{ role: "user", content: task.user(input) }],
      output_config: { effort: "low" },
    };
    // Sonnet 5.6 usa razonamiento adaptativo y rechaza thinking.disabled.
    if (model.startsWith("claude-haiku-5")) params.thinking = { type: "disabled" };
    if (task.output) params.output_config.format = zodOutputFormat(task.output);
    try {
      // messages.parse intentaría interpretar cada bloque antes de devolver stop_reason y usage.
      return await client.messages.create(params);
    } catch (error) {
      throw await translateApiError(error);
    }
  }

  async function translateApiError(error) {
    const status = error?.status;
    const text = String(error?.message ?? "");
    const outOfCredits = status === 402 || /credit balance|billing|insufficient/i.test(text);
    if (outOfCredits) {
      // Sin créditos: se apagan las funciones un rato para no seguir insistiendo; la app seguirá sin IA.
      await store.set("control", {
        ...(await store.get("control")),
        suspendedUntil: now().getTime() + config.suspendHours * 3_600_000,
      });
      return new ServiceError(503, "unavailable", "Funciones de IA no disponibles", { reason: "suspended" });
    }
    if (status === 429) return new ServiceError(429, "busy", "Servicio ocupado, intenta en un momento");
    if (status === 401 || status === 403) {
      console.error("La clave de Anthropic fue rechazada:", text);
      return new ServiceError(503, "unavailable", "Funciones de IA no disponibles", { reason: "misconfigured" });
    }
    console.error("Error de la API de Claude:", status, text);
    return new ServiceError(502, "upstream", "Error del servicio de IA");
  }

  return { status, ask, ServiceError };
}
