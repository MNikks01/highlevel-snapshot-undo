import { describe, expect, it } from 'vitest';
import { HttpHighLevelClient } from '../src/highlevel/http.js';

function client(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return responses.shift()!; }) as unknown as typeof globalThis.fetch;
  return { c: new HttpHighLevelClient({ baseUrl: 'https://hl.test', token: 'tok', version: '2021-07-28', rps: 1000, fetch, now: () => 1_000 }), calls };
}
const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers });

describe('HighLevel HTTP client', () => {
  it('lists custom fields with the documented headers and keeps only defining fields', async () => {
    const { c, calls } = client([json({ customFields: [{ id: 'f1', name: 'Budget', dataType: 'TEXT', placeholder: 'x', fieldKey: 'contact.budget', locationId: 'L' }] })]);
    expect(await c.listAssets('L', 'custom_field')).toEqual([{ type: 'custom_field', id: 'f1', name: 'Budget', data: { name: 'Budget', dataType: 'TEXT', placeholder: 'x' } }]);
    expect(calls[0]!.url).toBe('https://hl.test/locations/L/customFields');
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: 'Bearer tok', Version: '2021-07-28' });
  });

  it('reads workflows but refuses to write them', async () => {
    const { c } = client([json({ workflows: [{ id: 'w1', name: 'Nurture', status: 'published', version: 4, updatedAt: 'x' }] })]);
    expect((await c.listAssets('L', 'workflow'))[0]!.data).toEqual({ name: 'Nurture', status: 'published', version: 4 });
    expect(c.writable('workflow')).toBe(false);
    await expect(c.updateAsset('L', 'workflow', 'w1', {})).rejects.toMatchObject({ status: 501, retryable: false });
  });

  it('maps 404 on a location to an error, 404 on delete to success, and 429 to a deferral', async () => {
    const { c } = client([new Response('', { status: 404 }), new Response('', { status: 404 }), json({}, 429, { 'retry-after': '30' })]);
    await expect(c.listAssets('L', 'tag')).rejects.toMatchObject({ status: 404 });
    await expect(c.deleteAsset('L', 'tag', 't1')).resolves.toBeUndefined();
    await expect(c.listAssets('L', 'tag')).rejects.toMatchObject({ name: 'RateLimitedError', resetAt: 31_000 });
  });

  it('reads the created id from the envelope', async () => {
    const { c, calls } = client([json({ tag: { id: 't9', name: 'vip' } })]);
    expect(await c.createAsset('L', 'tag', { name: 'vip' })).toBe('t9');
    expect(calls[0]!.init.method).toBe('POST');
  });
});
