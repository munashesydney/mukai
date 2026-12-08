import { expect, it, vi } from 'vitest';
import { compatibleUsageFetch } from './compatibleUsageFetch';

it('retries only unsupported optional usage and remembers the endpoint capability', async () => {
  let unsupported = false;
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const input = JSON.parse(String(init?.body));
    return input.stream_options
      ? Response.json({ error: 'Unknown field stream_options' }, { status: 400 })
      : Response.json({ accepted: true });
  });
  const transport = compatibleUsageFetch(
    fetcher,
    () => unsupported,
    () => {
      unsupported = true;
    },
  );
  const init = {
    body: JSON.stringify({
      stream: true,
      stream_options: { include_usage: true },
      messages: ['preserved'],
    }),
  };
  expect((await transport('https://fixture.invalid', init)).status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
    stream: true,
    messages: ['preserved'],
  });
  expect((await transport('https://fixture.invalid', init)).status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it.each([400, 401, 413, 429, 500])(
  'preserves unrelated %i errors without repeating inference',
  async (status) => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ error: 'Unrelated rejection' }, { status }),
    );
    const mark = vi.fn();
    const transport = compatibleUsageFetch(fetcher, () => false, mark);
    const response = await transport('https://fixture.invalid', {
      body: JSON.stringify({ stream_options: { include_usage: true } }),
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: 'Unrelated rejection' });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(mark).not.toHaveBeenCalled();
  },
);
