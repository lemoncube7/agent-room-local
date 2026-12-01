// A supplied transport receives conversation history and returns an assistant reply.
// Read and write the history through the caller so it stays scoped to one agent.
function createApiAgent({ request, readHistory, saveHistory }) {
  return async function turn(agent, prompt, { signal } = {}) {
    const history = await readHistory(agent);
    const messages = [...history, { role: 'user', content: prompt }];
    signal?.throwIfAborted();
    const { reply, usage } = await request(messages, { signal });
    signal?.throwIfAborted();
    if (typeof reply !== 'string' || !reply.trim()) {
      throw new Error('API 응답에 표시할 텍스트가 없습니다.');
    }
    await saveHistory(agent, [...messages, { role: 'assistant', content: reply }]);
    return { reply, usage };
  };
}

module.exports = { createApiAgent };
