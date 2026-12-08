/** Ask for standard streaming usage without breaking endpoints that reject the optional field. */
export function compatibleUsageFetch(
  fetcher: typeof fetch,
  unsupported: () => boolean,
  markUnsupported: () => void,
): typeof fetch {
  return async (input, init) => {
    const withoutUsage = () => {
      if (typeof init?.body !== 'string' || !init.body.includes('"stream_options"')) return;
      const body = JSON.parse(init.body);
      if (!body.stream_options?.include_usage) return;
      delete body.stream_options;
      return { ...init, body: JSON.stringify(body) };
    };
    if (unsupported()) return fetcher(input, withoutUsage() ?? init);
    const response = await fetcher(input, init);
    if (![400, 422].includes(response.status) || typeof init?.body !== 'string') return response;
    // Never consume the original error response or read an unbounded error body.
    const reader = response.clone().body?.getReader();
    if (!reader) return response;
    let text = '';
    try {
      while (text.length < 8192) {
        const part = await reader.read();
        if (part.done) break;
        text += new TextDecoder().decode(part.value.subarray(0, 8192 - text.length));
      }
    } finally {
      void reader.cancel();
    }
    if (
      !/stream_options|include_usage/i.test(text) ||
      !/unsupported|not supported|unknown|unrecognized|unexpected|extra inputs|not permitted/i.test(
        text,
      )
    )
      return response;
    const retry = withoutUsage();
    if (!retry) return response;
    markUnsupported();
    void response.body?.cancel();
    return fetcher(input, retry);
  };
}
