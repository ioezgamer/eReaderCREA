// Mismo formato que Messages API. El servicio recibe los bloques sin procesar.
export function fakeTutor(plan, calls = []) {
  return {
    messages: {
      async create(params) {
        calls.push(params);
        return {
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(plan) }],
          usage: { input_tokens: 100, output_tokens: 100 },
        };
      },
    },
  };
}
