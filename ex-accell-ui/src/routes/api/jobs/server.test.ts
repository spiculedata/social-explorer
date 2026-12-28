import { describe, it, expect, vi, beforeEach } from 'vitest';

const store = vi.hoisted(() => ({
  createJobState: vi.fn(),
  saveJobState: vi.fn(),
  updateJobStatus: vi.fn(),
  addJobLog: vi.fn(),
  getAllJobStates: vi.fn(),
  getJobState: vi.fn(),
  deleteJobState: vi.fn()
}));
const invoke = vi.hoisted(() => vi.fn());

vi.mock('#lib/services/jobStateStore.ts', () => ({ jobStateStore: store }));
vi.mock('@dapr/dapr', () => ({
  DaprClient: class {
    invoker = { invoke };
  },
  CommunicationProtocolEnum: { HTTP: 'http' },
  HttpMethod: { POST: 'POST' }
}));

import { DELETE, GET, POST } from './+server';
import { sealForStore } from '#lib/server/secrets/secretBox.ts';

const post = (body: unknown) =>
  POST({ request: new Request('http://localhost/api/jobs', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }) } as never);
const get = (query = '') => GET({ url: new URL(`http://localhost/api/jobs${query}`) } as never);
const del = (query: string) => DELETE({ url: new URL(`http://localhost/api/jobs${query}`) } as never);

const valid = { name: 'crawl-1', dueTime: 'now', data: { platform: 'telegram', urls: ['@a'], youtubeApiKey: 'SECRET-KEY' } };
const dapr503 = () => Object.assign(new Error('Dapr sidecar at 10.0.0.5:3500 not responding'), { name: 'DaprConnectionError' });

beforeEach(() => {
  Object.values(store).forEach((fn) => fn.mockReset());
  invoke.mockReset();
  store.createJobState.mockReturnValue({ id: 'crawl-1-1', name: 'crawl-1', status: 'scheduled' });
  store.saveJobState.mockResolvedValue(undefined);
  store.addJobLog.mockResolvedValue(undefined);
  store.getAllJobStates.mockResolvedValue([{ id: 'j1', name: 'crawl-1' }]);
  store.deleteJobState.mockResolvedValue(undefined);
  invoke.mockResolvedValue({});
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => [] }));
});

describe('YouTube API key is never stored in clear or returned', () => {
  const youtubeJob = { name: 'yt-1', dueTime: 'now', data: { platform: 'youtube', urls: ['https://youtube.com/@a'], youtubeApiKey: 'yt-plain-key' } };

  it('passes the clear key to the crawler but stores and returns the job without it', async () => {
    const response = await post(youtubeJob);
    const body = await response.json();

    expect(invoke).toHaveBeenCalledWith('telegram-scraper', 'scheduleJob', 'POST', expect.objectContaining({ platform: 'youtube', youtubeApiKey: 'yt-plain-key' }));
    const storedData = store.createJobState.mock.calls[0][4];
    expect(storedData).not.toHaveProperty('youtubeApiKey');
    expect(JSON.stringify(body)).not.toContain('yt-plain-key');
    expect(JSON.stringify(body)).not.toContain('youtubeApiKeyEnc');
  });

  it('resolves the key server-side for a re-run from the source job', async () => {
    store.getJobState.mockResolvedValueOnce({ id: 'src-1', jobData: { youtubeApiKey: 'stored-legacy-key' } });

    const response = await post({ name: 'run-now-yt-1', dueTime: '1s', data: { platform: 'youtube', urls: ['https://youtube.com/@a'], sourceJobId: 'src-1' } });

    expect(invoke).toHaveBeenCalledWith('telegram-scraper', 'scheduleJob', 'POST', expect.objectContaining({ platform: 'youtube', youtubeApiKey: 'stored-legacy-key' }));
    expect(JSON.stringify(await response.json())).not.toContain('stored-legacy-key');
  });

  it('opens the sealed key from the source job for a re-run and seals it for the new job', async () => {
    store.getJobState.mockResolvedValueOnce({ id: 'src-1', jobData: { youtubeApiKeyEnc: sealForStore('stored-sealed-key', 'src-1') } });

    const response = await post({ name: 'run-now-yt-2', dueTime: '1s', data: { platform: 'youtube', urls: ['https://youtube.com/@a'], sourceJobId: 'src-1' } });

    expect(invoke).toHaveBeenCalledWith('telegram-scraper', 'scheduleJob', 'POST', expect.objectContaining({ youtubeApiKey: 'stored-sealed-key' }));
    const storedData = store.createJobState.mock.calls[0][4];
    expect(storedData.youtubeApiKeyEnc).toMatch(/^v1:/);
    expect(JSON.stringify(await response.json())).not.toContain('stored-sealed-key');
  });

  it('redacts the key fields from every job-state response, for any role', async () => {
    const stateWithKey = { id: 'j1', name: 'crawl-1', jobData: { youtubeApiKey: 'stated-key', maxPosts: 5 } };

    store.getAllJobStates.mockResolvedValue([stateWithKey]);
    const stateOnly = await (await get('?state=true')).json();
    expect(JSON.stringify(stateOnly)).not.toContain('stated-key');
    expect(stateOnly.data[0].jobData).toEqual({ maxPosts: 5 });

    store.getAllJobStates.mockResolvedValue([stateWithKey]);
    const combined = await (await get()).json();
    expect(JSON.stringify(combined)).not.toContain('stated-key');
    expect(combined.jobStates[0].jobData).toEqual({ maxPosts: 5 });

    store.getJobState.mockResolvedValue(stateWithKey);
    const single = await (await get('?state=true&name=j1')).json();
    expect(JSON.stringify(single)).not.toContain('stated-key');
  });
});

describe('POST /api/jobs', () => {
  it('schedules the job and returns the envelope with the legacy keys', async () => {
    const response = await post(valid);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ success: true, job: { scheduled: true }, jobId: expect.any(String), message: 'Job scheduled successfully' });
    expect(body.data).toMatchObject({ jobId: body.jobId, job: body.job });
    expect(invoke).toHaveBeenCalledWith('telegram-scraper', 'scheduleJob', 'POST', expect.objectContaining({ jobName: 'telegram-crawl' }));
  });

  it.each([['not json'], ['[1]'], [{ name: 'x' }], [{ ...valid, dueTime: 'soon' }], [{ ...valid, dueTime: '-5' }], [{ ...valid, name: 7 }]])(
    'refuses %j with a 400 failure envelope before scheduling',
    async (body) => {
      const response = await post(body);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ success: false, data: null, error: expect.any(String) });
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it('refuses a urlFile with a 400 before anything is stored or scheduled', async () => {
    const response = await post({ ...valid, data: { ...valid.data, urlFile: '/proc/self/environ' } });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, data: null, error: expect.stringContaining('urlFile') });
    expect(store.saveJobState).not.toHaveBeenCalled();
    expect(store.createJobState).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('reports Dapr being down as 503 with the start hint but no internal address', async () => {
    store.saveJobState.mockRejectedValue(dapr503());

    const response = await post(valid);

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('npm run dev:dapr');
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });

  it('marks the job failed and returns a generic 500 when scheduling fails', async () => {
    invoke.mockRejectedValue(new Error('scheduler exploded at /srv/app/crawler.ts:9'));

    const response = await post(valid);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, data: null, error: 'Failed to schedule the job' });
    expect(store.updateJobStatus).toHaveBeenCalledWith(expect.stringMatching(/^crawl-1-/), 'failed', expect.anything());
  });

  it('still schedules when only the state store save fails for a non-connection reason', async () => {
    store.saveJobState.mockRejectedValue(new Error('disk full'));

    const body = await (await post(valid)).json();

    expect(body).toMatchObject({ success: true, jobState: null, message: 'Job scheduled (state tracking unavailable)' });
  });
});

describe('POST /api/jobs dueTime', () => {
  it.each([['30s', 30_000], ['5m', 5 * 60_000], ['2h', 2 * 3_600_000], ['5', 5 * 60_000]])('reads %s as the right delay', async (dueTime, ms) => {
    const before = Date.now();

    await post({ ...valid, dueTime });

    const scheduledFor = new Date(store.createJobState.mock.calls[0][2]).getTime();
    expect(scheduledFor - before).toBeGreaterThanOrEqual(ms - 5);
    expect(scheduledFor - before).toBeLessThan(ms + 5000);
  });

  it('reports a failed call to the crawler as 503 when the sidecar is unreachable', async () => {
    invoke.mockRejectedValue(new Error('fetch failed'));

    const response = await post(valid);

    expect(response.status).toBe(503);
    expect((await response.json()).error).toContain('npm run dev:dapr');
  });
});

describe('GET /api/jobs', () => {
  it('state=true returns the job states in data', async () => {
    const body = await (await get('?state=true')).json();

    expect(body).toEqual({ success: true, data: [{ id: 'j1', name: 'crawl-1' }] });
  });

  it('state=true&name returns that job, or a 404 envelope when it does not exist', async () => {
    store.getJobState.mockResolvedValueOnce({ id: 'j1' });
    expect((await (await get('?state=true&name=j1')).json()).data).toEqual({ id: 'j1' });

    store.getJobState.mockResolvedValueOnce(null);
    const missing = await get('?state=true&name=nope');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ success: false, data: null, error: 'Job not found' });
  });

  it('combines Dapr and stored states with the legacy keys beside data', async () => {
    const body = await (await get()).json();

    expect(body).toMatchObject({ success: true, jobStates: [{ id: 'j1' }], combined: [{ id: 'j1' }], serviceStatus: { stateAvailable: true } });
    expect(body.data.jobStates).toEqual(body.jobStates);
  });

  it('strips YouTube keys out of the Dapr job payloads it returns', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [{ name: 'crawl-1', payload: { youtubeApiKey: 'dapr-key' }, data: { value: JSON.stringify({ youtubeApiKey: 'dapr-string-key' }) } }] }));

    const body = await (await get()).json();
    const text = JSON.stringify(body);

    expect(text).not.toContain('dapr-key');
    expect(text).not.toContain('dapr-string-key');
    expect(body.daprJobs[0].payload).toEqual({});
    expect(JSON.parse(body.daprJobs[0].data.value)).toEqual({});
  });

  it('is a 503 only when both Dapr and the state store are down, without internal text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    store.getAllJobStates.mockRejectedValue(dapr503());

    const response = await get();

    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain('10.0.0.5');
  });

  it('returns a generic 500 envelope on an unexpected failure', async () => {
    store.getAllJobStates.mockRejectedValue(new Error('relation "jobs" does not exist'));

    const response = await get('?state=true');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, data: null, error: 'Internal server error while retrieving job(s)' });
  });
});

describe('GET /api/jobs with one side down', () => {
  it('answers 200 with daprAvailable false when only Dapr is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));

    const body = await (await get()).json();

    expect(body).toMatchObject({ success: true, serviceStatus: { daprAvailable: false }, jobStates: [{ id: 'j1' }] });
  });

  it('answers 200 with the Dapr jobs when only the state store is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [{ name: 'crawl-1' }] }));
    store.getAllJobStates.mockRejectedValue(dapr503());

    const response = await get();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, daprJobs: [{ name: 'crawl-1' }], jobStates: [] });
  });

  it('flags the state store as unavailable when it fails for another reason but Dapr answers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [{ name: 'crawl-1' }] }));
    store.getAllJobStates.mockRejectedValue(new Error('Failed to read the job registry: 500'));

    const body = await (await get()).json();

    expect(body.serviceStatus).toMatchObject({ daprAvailable: true, stateAvailable: false });
  });

  it('answers a 500, not an empty list, when the state store fails and Dapr has nothing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    store.getAllJobStates.mockRejectedValue(new Error('Failed to read the job registry: 500'));

    const response = await get();

    expect(response.status).toBe(500);
    expect((await response.json()).success).toBe(false);
  });
});

describe('DELETE /api/jobs', () => {
  it('requires a name or jobId', async () => {
    const response = await del('');

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, data: null });
  });

  it('deletes by jobId and reports what was removed', async () => {
    const body = await (await del('?jobId=j1')).json();

    expect(store.deleteJobState).toHaveBeenCalledWith('j1');
    expect(body).toMatchObject({ success: true, deletedFromState: true, data: { deletedFromState: true } });
  });

  it('deletes by name: removes the Dapr job (a 404 counts) and finds the state id by name', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));

    const body = await (await del('?name=crawl%201')).json();

    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('/jobs/crawl%201');
    expect(body).toMatchObject({ success: true, deletedFromDapr: true, deletedFromState: false });

    store.getAllJobStates.mockResolvedValue([{ id: 'j9', name: 'crawl 1' }]);
    await del('?name=crawl%201');
    expect(store.deleteJobState).toHaveBeenCalledWith('j9');
  });

  it('is a 503 when the state store is unreachable, without internal text', async () => {
    store.deleteJobState.mockRejectedValue(dapr503());

    const response = await del('?jobId=j1');

    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain('10.0.0.5');
  });
});
