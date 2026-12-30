import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { createService, loadConfig } from "../src/service.js";
import { MemoryStore } from "../src/store.js";

const sonnet = "claude-sonnet-5-6";
const haiku = "claude-haiku-5-5";
const user = { email: "docente@example.invalid" };
const chapter = { text: "Una semilla brotó tras la primera lluvia del verano." };
const guide = {
  questions: [{ type: "literal", question: "¿Qué brotó?", answer_hint: "Buscá al inicio." }],
  activities: ["Dibujá la planta."],
  vocabulary: [{ word: "brotar", meaning: "Empezar a crecer." }],
};
const usage = { input_tokens: 1000, output_tokens: 200, output_tokens_details: { thinking_tokens: 50 } };
const block = text => ({ type: "text", text });
const complete = { stop_reason: "end_turn", content: [block(JSON.stringify(guide))], usage };

// Se ejercita el SDK instalado, incluida la serialización, sin transporte de red ni credenciales reales.
function setup(reply = complete, env = {}) {
  const requests = [];
  const claude = new Anthropic({
    apiKey: "clave-ficticia",
    baseURL: "https://claude.invalid",
    maxRetries: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const response = typeof reply === "function" ? reply(body) : reply;
      return Response.json({ type: "message", role: "assistant", model: body.model, ...response });
    },
  });
  const config = loadConfig({ MODEL_TEACHER: sonnet, ...env });
  const store = new MemoryStore();
  const service = createService({ config, store, claude, now: () => new Date("2026-12-22T13:00:00Z") });
  const ask = (task = "teacher_questions", input = chapter) => service.ask(user, "tablet", task, input);
  const spend = () => store.get("spend/2026-12");
  return { requests, service, store, ask, spend };
}

test("Sonnet 5.6 usa el último bloque de texto y cobra la salida inclusiva una vez", async () => {
  const s = setup({ ...complete, content: [
    { type: "thinking", thinking: "borrador" }, block('{"questions":['),
    ...complete.content, { type: "redacted_thinking", data: "oculto" },
  ] });
  assert.deepEqual(await s.ask(), { result: guide, model: sonnet });
  assert.equal(s.requests.length, 1);
  const [body] = s.requests;
  assert.equal(body.model, sonnet);
  assert.equal(body.max_tokens, 1800);
  assert.equal(body.output_config.effort, "low");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.deepEqual(body.output_config.format.schema.required.sort(), ["activities", "questions", "vocabulary"]);
  assert.deepEqual(body.messages.map(m => m.role), ["user"]);
  for (const key of ["thinking", "temperature", "top_p", "top_k", "tool_choice", "output_format"]) {
    assert.ok(!(key in body), key);
  }
  assert.deepEqual(await s.spend(), { micros: 4000, calls: 1 });
  assert.equal((await s.service.status(user, "tablet")).remaining.teacher_questions, 14);
});

test("sin MODEL_TEACHER la guía sigue en Haiku, y Sonnet 5.5 conserva la tarifa", async () => {
  for (const [model, micros] of [[haiku, 200], ["claude-sonnet-5-5", 4000]]) {
    const s = setup(complete, { MODEL_TEACHER: model === haiku ? undefined : model });
    assert.equal((await s.ask()).model, model);
    assert.equal(s.requests[0].model, model);
    assert.equal((await s.spend()).micros, micros);
  }
});

test("explicación, resumen y ficha siguen en Haiku aunque la petición intente elegir Sonnet", async () => {
  const info = { title: "Brote", author: null, summary: "Una planta crece.", categories: ["Cuento"], level: "general", confidence: "low" };
  const s = setup(body => ({ ...complete, content: body.output_config.format
    ? [block(JSON.stringify(info))] : [block("Una "), block("planta.")] }));
  assert.equal((await s.ask("explain", { ...chapter, mode: "define", model: sonnet })).result, "Una planta.");
  assert.equal((await s.ask("chapter_summary")).result, "Una planta.");
  assert.deepEqual((await s.ask("book_info", { fileName: "brote.epub" })).result, info);
  for (const body of s.requests) {
    assert.equal(body.model, haiku);
    assert.deepEqual(body.thinking, { type: "disabled" });
  }
  assert.deepEqual(await s.spend(), { micros: 600, calls: 3 });
});

for (const [name, change] of [
  ["schema_enforcement_failed", { stop_reason: "schema_enforcement_failed" }],
  ["max_tokens con JSON completo", { stop_reason: "max_tokens" }],
  ["sin motivo de cierre", { stop_reason: null }],
  ["sin texto", { content: [{ type: "thinking", thinking: "prueba" }] }],
  ["último bloque inválido tras un borrador válido", { content: [...complete.content, block("{")] }],
  ["JSON sin actividades", { content: [block(JSON.stringify({ ...guide, activities: undefined }))] }],
  ["respuesta con campos extra", { content: [block(JSON.stringify({ ...guide, debug: true }))] }],
  ["vocabulario vacío", { content: [block(JSON.stringify({ ...guide, vocabulary: [] }))] }],
  ["pregunta en blanco", { content: [block(JSON.stringify({ ...guide, questions: [{ ...guide.questions[0], question: " " }] }))] }],
  ["refusal", { stop_reason: "refusal", content: [block("No disponible")] }],
]) {
  test(`Se contabiliza el consumo sin agotar cuota diaria ni repetir la petición: ${name}`, async () => {
    const s = setup({ ...complete, ...change }, { MONTHLY_BUDGET_USD: "0.004" });
    await assert.rejects(s.ask(), name === "refusal" ? { code: "refused", status: 422 } : { code: "bad_output", status: 502 });
    assert.deepEqual(await s.spend(), { micros: 4000, calls: 1 });
    assert.equal(await s.store.get("user/2026-12-22/" + user.email), null);
    const status = await s.service.status(user, "tablet");
    assert.equal(status.remaining.teacher_questions, 15);
    assert.equal(status.reason, "budget");
    await assert.rejects(s.ask("chapter_summary"), { status: 503, extra: { reason: "budget" } });
    assert.equal(s.requests.length, 1);
  });
}

test("las lecturas y escrituras de caché se contabilizan sin duplicar el desglose", async () => {
  const s = setup({ ...complete, usage: { ...usage, cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 } } });
  await s.ask();
  assert.equal((await s.spend()).micros, 4000 + 100 + 500 + 400);
});

test("PRICES prevalece, y una tarifa desconocida o inválida bloquea solo la tarea afectada", async () => {
  const s = setup(complete, { PRICES: JSON.stringify({ [sonnet]: [3, 12] }) });
  await s.ask();
  assert.equal((await s.spend()).micros, 5400);
  for (const env of [{ MODEL_TEACHER: "sin-tarifa" }, { PRICES: JSON.stringify({ [sonnet]: [-1, 10] }) }]) {
    const bad = setup({ ...complete, content: [block("Resumen.")] }, env);
    await assert.rejects(bad.ask(), { status: 503, extra: { reason: "misconfigured" } });
    assert.equal(bad.requests.length, 0);
    assert.equal((await bad.ask("chapter_summary")).model, haiku);
  }
  assert.throws(() => loadConfig({ MONTHLY_BUDGET_USD: "NaN" }), /MONTHLY_BUDGET_USD/);
});

test("el modo ficticio valida la guía sin enviar peticiones ni registrar gasto", async () => {
  const s = setup(complete, { MOCK_AI: "1" });
  assert.equal((await s.ask()).model, "mock");
  assert.equal(s.requests.length, 0);
  assert.equal(await s.spend(), null);
});

test("se mantienen las 15 guías diarias por dispositivo y el tope por persona", async () => {
  const s = setup(complete, { USER_DAILY_LIMIT: "16" });
  for (let i = 0; i < 15; i++) await s.ask();
  await assert.rejects(s.ask(), { code: "daily_limit" });
  await s.service.ask(user, "otra", "teacher_questions", chapter);
  await assert.rejects(s.service.ask(user, "otra", "teacher_questions", chapter), { code: "daily_limit" });
  assert.equal(s.requests.length, 16);
  assert.deepEqual(await s.spend(), { micros: 64000, calls: 16 });
});
